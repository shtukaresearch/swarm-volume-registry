/**
 * An in-memory VolumeRegistry + PostageStamp behind a viem `custom` transport.
 *
 * Enough of the JSON-RPC surface to drive a whole keeper cycle — multicall
 * reads, sign, send, receipt — so the wiring is exercised end to end
 * without anvil. Contract *semantics* are covered by the Foundry suite; what
 * these fixtures prove is that the keeper enumerates and sends the right
 * things, and reads back the right outcome for each volume.
 *
 * The trigger path mirrors `_triggerOne`'s check order (DESIGN §8) closely
 * enough to emit the event the real contract would: retire edges first, then
 * auth, then the deficit — and *no* event when the volume needs nothing. An id
 * that is unknown or no longer Active answers `TopupSkipped(NotFound|NotActive)`.
 * As in ADR-0007, the batch reverts as a whole when any of its volumes does:
 * one with a `revert` reason reverts it with that reason, and a `starve`d one
 * takes it past the transaction gas cap, so it cannot be estimated.
 */
import {
  createWalletClient,
  custom,
  decodeFunctionData,
  publicActions,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  keccak256,
  RpcRequestError,
  multicall3Abi,
  numberToHex,
  parseTransaction,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { registryAbi } from "../src/keeper/abi.js";

/**
 * PostageStamp lives only here. The keeper carries no PostageStamp ABI — the
 * contract decides what a volume needs — so the mock serves this surface purely
 * so that `postageReads` stays a live assertion: re-introduce a client-side
 * read and the cycle tests fail rather than quietly passing.
 */
const postageAbi = [
  {
    type: "function",
    name: "batches",
    stateMutability: "view",
    inputs: [{ type: "bytes32", name: "id" }],
    outputs: [
      { type: "address", name: "owner" },
      { type: "uint8", name: "depth" },
      { type: "uint8", name: "bucketDepth" },
      { type: "bool", name: "immutableFlag" },
      { type: "uint256", name: "normalisedBalance" },
      { type: "uint256", name: "lastUpdatedBlockNumber" },
    ],
  },
  {
    type: "function",
    name: "currentTotalOutPayment",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "lastPrice",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint64" }],
  },
] as const;

/** Solidity's `require(…, reason)` revert. */
const solidityError = [
  { type: "error", name: "Error", inputs: [{ type: "string", name: "message" }] },
] as const;

/**
 * A revert, as a node reports it: JSON-RPC code 3 with the revert data. viem
 * does not retry that code, as it would a plain Error.
 */
class Revert extends RpcRequestError {
  declare data: Hex;
  constructor(data: Hex) {
    super({ body: {}, url: "mock", error: { code: 3, message: "execution reverted", data } });
  }
}

/** What geth answers when no gas limit up to the cap lets the call succeed. */
class GasCapExceeded extends RpcRequestError {
  constructor() {
    super({
      body: {},
      url: "mock",
      error: { code: -32000, message: "gas required exceeds allowance (16777216)" },
    });
  }
}

const MULTICALL3 = sepolia.contracts.multicall3.address;
export const REGISTRY = "0x1111111111111111111111111111111111111111" as const;
export const POSTAGE = "0x2222222222222222222222222222222222222222" as const;
const SIGNER = "0x3333333333333333333333333333333333333333" as const;

/** anvil account #1 — a well-known throwaway key, test fixtures only. */
const TEST_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;

/** VolumeRetired reason codes, as the contract numbers them. */
const RETIRE = {
  ownerDeleted: 1,
  volumeExpired: 2,
  batchDied: 3,
  depthChanged: 4,
  batchOwnerMismatch: 5,
} as const;

/** TopupSkipped reason codes. */
const SKIP = { noAuth: 1, paymentFailed: 2, notFound: 3, notActive: 4 } as const;

/** What the mock's `eth_estimateGas` charges a batch: a base, plus each volume. */
export const MOCK_GAS = { base: 50_000n, topUp: 1_000_000n, other: 30_000n } as const;

export interface MockVolume {
  volumeId: Hex;
  /** Default: the volume id. */
  batchId?: Hex;
  owner?: Address;
  chunkSigner?: Address;
  ttlExpiry?: bigint;
  depth?: number;
  status?: number;
  accountActive?: boolean;
  /** Omit to model a batch that does not exist on PostageStamp. */
  batch?: { owner?: Address; depth?: number; normalisedBalance: bigint };
  /** Model a payer whose `transferFrom` fails: BZZ balance or allowance gone. */
  payerBroke?: boolean;
  /**
   * Model a volume whose top-up takes its batch past the transaction gas cap:
   * the node answers the estimate with an error and no revert data.
   */
  starve?: boolean;
  /** Model `_triggerOne` reverting with this `require` reason, e.g. Postage paused. */
  revert?: string;
}

export interface MockChainOptions {
  volumes?: MockVolume[];
  lastPrice?: bigint;
  outPayment?: bigint;
  /** The registry's immutable. */
  graceBlocks?: bigint;
  blockNumber?: bigint;
  timestamp?: bigint;
  balance?: bigint;
  /** Fail every RPC request with this message. */
  failWith?: string;
  /**
   * Mark sent transactions as reverted. A string is the `require` reason a
   * replay of the call reverts with, and `""` a revert with no data; `true`
   * models one whose replay succeeds.
   */
  revertTx?: boolean | string;
  /**
   * An `eth_call` whose gas limit is below this reverts with no data, as one
   * that runs out of gas inside PostageStamp does.
   */
  callNeedsGas?: bigint;
  /** Reject these sends (1-based, counting every attempt), as a node would. */
  rejectSends?: number[];
  /** Never return a receipt, to model a stuck transaction. */
  dropReceipts?: boolean;
  /** What eth_chainId answers. Default Sepolia — set it to model a wrong network. */
  chainId?: number;
}

/**
 * A real node answers an unknown method with JSON-RPC `-32601`, which viem
 * recognises as "not supported", caches, and does not retry. Throwing a plain
 * Error instead makes viem re-probe optional methods (`eth_fillTransaction`)
 * with backoff on every transaction.
 */
export class MethodNotFound extends Error {
  readonly code = -32601;
  constructor(method: string) {
    super(`the method ${method} does not exist/is not available`);
  }
}

const volumeTuple = (v: MockVolume) => ({
  volumeId: v.volumeId,
  batchId: v.batchId ?? v.volumeId,
  owner: v.owner ?? SIGNER,
  payer: v.owner ?? SIGNER,
  chunkSigner: v.chunkSigner ?? SIGNER,
  createdAt: 0n,
  ttlExpiry: v.ttlExpiry ?? 0n,
  depth: v.depth ?? 20,
  status: v.status ?? 1,
  accountActive: v.accountActive ?? true,
});

/** The single event `_triggerOne` emits for a volume, or none. */
type Emission =
  | { event: "Toppedup"; amount: bigint; newBalance: bigint }
  | { event: "VolumeRetired"; reason: number }
  | { event: "TopupSkipped"; reason: number }
  | undefined;

export function mockChain(options: MockChainOptions = {}) {
  const volumes = options.volumes ?? [];
  const lastPrice = options.lastPrice ?? 44445n;
  const outPayment = options.outPayment ?? 1_000_000n;
  const graceBlocks = options.graceBlocks ?? 17_280n;
  const blockNumber = options.blockNumber ?? 8_000_000n;
  const timestamp = options.timestamp ?? 1_700_000_000n;

  const triggerCalls: Hex[] = [];
  const batches: Hex[][] = [];
  const sentGas: bigint[] = [];
  const sentNonces: number[] = [];
  let estimates = 0;
  const estimateBlocks: string[] = [];
  const calls: string[] = [];
  const receipts = new Map<Hex, { volumeIds: readonly Hex[] }>();
  let multicallCount = 0;
  let sendAttempts = 0;
  let postageReads = 0;
  let replays = 0;

  const find = (id: Hex) =>
    volumes.find((v) => v.volumeId.toLowerCase() === id.toLowerCase());

  const isActive = (v: MockVolume | undefined) => !!v && (v.status ?? 1) === 1;

  /**
   * `_triggerOne`'s decision, in the same order the contract makes it.
   * `out` is PostageStamp's total outpayment where it runs.
   */
  function outcomeFor(id: Hex, out = outPayment): Emission {
    const v = find(id);
    if (!v) return { event: "TopupSkipped", reason: SKIP.notFound };
    if (!isActive(v)) return { event: "TopupSkipped", reason: SKIP.notActive };
    const batch = v.batch;
    const depth = v.depth ?? 20;
    const chunkSigner = v.chunkSigner ?? SIGNER;

    if (!batch || batch.normalisedBalance <= out) {
      return { event: "VolumeRetired", reason: RETIRE.batchDied };
    }
    if ((batch.owner ?? chunkSigner) !== chunkSigner) {
      return { event: "VolumeRetired", reason: RETIRE.batchOwnerMismatch };
    }
    if ((batch.depth ?? depth) !== depth) {
      return { event: "VolumeRetired", reason: RETIRE.depthChanged };
    }
    const ttl = v.ttlExpiry ?? 0n;
    if (ttl !== 0n && timestamp >= ttl) {
      return { event: "VolumeRetired", reason: RETIRE.volumeExpired };
    }
    if (!(v.accountActive ?? true)) {
      return { event: "TopupSkipped", reason: SKIP.noAuth };
    }

    const remaining = batch.normalisedBalance - out;
    const target = lastPrice * graceBlocks;
    if (remaining >= target) return undefined; // I5: zero deficit is silent
    if (v.payerBroke) {
      return { event: "TopupSkipped", reason: SKIP.paymentFailed };
    }

    const deficit = target - remaining;
    return {
      event: "Toppedup",
      amount: deficit << BigInt(depth),
      newBalance: batch.normalisedBalance + deficit,
    };
  }

  function callRegistry(data: Hex): Hex {
    const { functionName, args } = decodeFunctionData({ abi: registryAbi, data });
    switch (functionName) {
      case "getActiveVolumeCount":
        return encodeFunctionResult({
          abi: registryAbi,
          functionName,
          result: BigInt(volumes.length),
        });
      case "getActiveVolumes": {
        const [offset, limit] = args as readonly [bigint, bigint];
        const page = volumes
          .slice(Number(offset), Number(offset) + Number(limit))
          .map(volumeTuple);
        return encodeFunctionResult({ abi: registryAbi, functionName, result: page });
      }
      case "getVolume": {
        const [id] = args as readonly [Hex];
        const found = find(id);
        const view = found
          ? volumeTuple(found)
          : {
              volumeId: id,
              batchId: zeroHash,
              owner: zeroAddress,
              payer: zeroAddress,
              chunkSigner: zeroAddress,
              createdAt: 0n,
              ttlExpiry: 0n,
              depth: 0,
              status: 0,
              accountActive: false,
            };
        return encodeFunctionResult({ abi: registryAbi, functionName, result: view });
      }
      case "trigger": {
        replays += 1;
        const reason =
          typeof options.revertTx === "string"
            ? options.revertTx === ""
              ? "0x"
              : encodeErrorResult({ abi: solidityError, errorName: "Error", args: [options.revertTx] })
            : revertFor((args as readonly [readonly Hex[]])[0]);
        if (reason !== undefined) throw new Revert(reason);
        return "0x";
      }
      default:
        throw new Error(`mock registry: unhandled ${functionName}`);
    }
  }

  /** The revert data `trigger` would end with for these ids, or undefined when it succeeds. */
  function revertFor(ids: readonly Hex[]): Hex | undefined {
    for (const id of ids) {
      const v = find(id);
      if (v?.revert && isActive(v)) {
        return encodeErrorResult({ abi: solidityError, errorName: "Error", args: [v.revert] });
      }
    }
    return undefined;
  }

  /**
   * `eth_estimateGas` for `trigger(bytes32[])`, which is the only thing
   * estimated. As on geth and reth, `pending` runs on an empty block after
   * the latest, which drains every batch by one more block's price.
   */
  function estimateGas(tx: { to: Address; data: Hex }, block: unknown): Hex {
    if (tx.to.toLowerCase() !== REGISTRY.toLowerCase()) {
      throw new Error(`mock chain: no estimate for ${tx.to}`);
    }
    const { functionName, args } = decodeFunctionData({ abi: registryAbi, data: tx.data });
    if (functionName !== "trigger") throw new Error(`mock registry: no estimate for ${functionName}`);
    estimates += 1;
    estimateBlocks.push(String(block ?? "latest"));
    const out = block === "pending" ? outPayment + lastPrice : outPayment;
    const ids = (args as readonly [readonly Hex[]])[0];
    const reason = revertFor(ids);
    if (reason !== undefined) throw new Revert(reason);
    if (ids.some((id) => find(id)?.starve)) throw new GasCapExceeded();
    const gas = ids.reduce<bigint>(
      (sum, id) => sum + (outcomeFor(id, out)?.event === "Toppedup" ? MOCK_GAS.topUp : MOCK_GAS.other),
      MOCK_GAS.base,
    );
    return numberToHex(gas);
  }

  function callPostage(data: Hex): Hex {
    postageReads += 1;
    const { functionName, args } = decodeFunctionData({ abi: postageAbi, data });
    switch (functionName) {
      case "lastPrice":
        return encodeFunctionResult({ abi: postageAbi, functionName, result: lastPrice });
      case "currentTotalOutPayment":
        return encodeFunctionResult({ abi: postageAbi, functionName, result: outPayment });
      case "batches": {
        const [id] = args as readonly [Hex];
        const found = volumes.find(
          (v) => (v.batchId ?? v.volumeId).toLowerCase() === id.toLowerCase(),
        );
        const batch = found?.batch;
        return encodeFunctionResult({
          abi: postageAbi,
          functionName,
          result: batch
            ? [
                batch.owner ?? found?.chunkSigner ?? SIGNER,
                batch.depth ?? found?.depth ?? 20,
                16,
                false,
                batch.normalisedBalance,
                0n,
              ]
            : [zeroAddress, 0, 0, false, 0n, 0n],
        });
      }
      default:
        throw new Error(`mock postage: unhandled ${functionName}`);
    }
  }

  function dispatch(to: Address, data: Hex): Hex {
    const target = to.toLowerCase();
    if (target === REGISTRY.toLowerCase()) return callRegistry(data);
    if (target === POSTAGE.toLowerCase()) return callPostage(data);
    throw new Error(`mock chain: no contract at ${to}`);
  }

  function handleCall(tx: { to: Address; data: Hex }): Hex {
    if (tx.to.toLowerCase() !== MULTICALL3.toLowerCase()) return dispatch(tx.to, tx.data);

    multicallCount += 1;
    const { args } = decodeFunctionData({ abi: multicall3Abi, data: tx.data });
    const batch = (args as readonly [readonly { target: Address; callData: Hex }[]])[0];
    const results = batch.map((call) => {
      try {
        return { success: true, returnData: dispatch(call.target, call.callData) };
      } catch (err) {
        return { success: false, returnData: err instanceof Revert ? err.data : ("0x" as Hex) };
      }
    });
    return encodeFunctionResult({
      abi: multicall3Abi,
      functionName: "aggregate3",
      result: results,
    });
  }

  /** Whatever the contract would have emitted for each volume, in order. */
  function receiptLogs(volumeIds: readonly Hex[]) {
    return volumeIds.flatMap((volumeId) => {
      const emission = outcomeFor(volumeId);
      return emission ? [{ volumeId, emission }] : [];
    }).map(({ volumeId, emission }, i) => eventLog(volumeId, emission!, i));
  }

  function eventLog(volumeId: Hex, emission: NonNullable<Emission>, logIndex: number) {
    const data =
      emission.event === "Toppedup"
        ? encodeAbiParameters(
            [{ type: "uint256" }, { type: "uint256" }],
            [emission.amount, emission.newBalance],
          )
        : encodeAbiParameters([{ type: "uint8" }], [emission.reason]);

    return {
      address: REGISTRY,
      topics: encodeEventTopics({
        abi: registryAbi,
        eventName: emission.event,
        args: { volumeId },
      }),
      data,
      blockNumber: numberToHex(blockNumber),
      blockHash: keccak256(toHex("block")),
      transactionHash: keccak256(toHex("tx")),
      transactionIndex: "0x0",
      logIndex: numberToHex(logIndex),
      removed: false,
    };
  }

  /**
   * The JSON-RPC surface itself. Behind a `custom` transport for the cycle
   * tests; test/worker.test.ts serves it over a stubbed `fetch` instead, so the
   * Worker's own `http` transports are what get exercised.
   */
  async function request({ method, params }: { method: string; params?: unknown }) {
    calls.push(method);
    if (options.failWith) throw new Error(options.failWith);
    const args = (params ?? []) as unknown[];

    switch (method) {
      case "eth_chainId":
        return numberToHex(options.chainId ?? sepolia.id);
      case "eth_blockNumber":
        return numberToHex(blockNumber);
      case "eth_getBlockByNumber":
      case "eth_getBlockByHash":
        return {
          number: numberToHex(blockNumber),
          timestamp: numberToHex(timestamp),
          hash: keccak256(toHex("block")),
          parentHash: keccak256(toHex("parent")),
          baseFeePerGas: numberToHex(1_000_000_000n),
          gasLimit: numberToHex(30_000_000n),
          gasUsed: "0x0",
          transactions: [],
        };
      case "eth_call": {
        const tx = args[0] as { to: Address; data: Hex; gas?: Hex };
        if (options.callNeedsGas !== undefined && tx.gas && BigInt(tx.gas) < options.callNeedsGas) {
          throw new Revert("0x");
        }
        return handleCall(tx);
      }
      case "eth_estimateGas":
        return estimateGas(args[0] as { to: Address; data: Hex }, args[1]);
      case "eth_getBalance":
        return numberToHex(options.balance ?? 10n ** 18n);
      case "eth_getTransactionCount":
        return numberToHex(BigInt(batches.length));
      case "eth_gasPrice":
        return numberToHex(1_500_000_000n);
      case "eth_maxPriorityFeePerGas":
        return numberToHex(1_000_000n);
      case "eth_sendRawTransaction": {
        sendAttempts += 1;
        if (options.rejectSends?.includes(sendAttempts)) {
          throw new Error("replacement transaction underpriced");
        }
        const { data, gas, nonce } = parseTransaction(args[0] as Hex);
        sentGas.push(gas ?? 0n);
        sentNonces.push(nonce ?? 0);
        const { args: callArgs } = decodeFunctionData({
          abi: registryAbi,
          data: data as Hex,
        });
        const volumeIds = (callArgs as readonly [readonly Hex[]])[0];
        triggerCalls.push(...volumeIds);
        batches.push([...volumeIds]);
        const hash = keccak256(toHex(`tx-${batches.length}`));
        receipts.set(hash, { volumeIds });
        return hash;
      }
      case "eth_getTransactionReceipt": {
        const hash = args[0] as Hex;
        const sent = receipts.get(hash);
        if (!sent || options.dropReceipts) return null;
        const reverted =
          (options.revertTx !== undefined && options.revertTx !== false) ||
          revertFor(sent.volumeIds) !== undefined;
        return {
          transactionHash: hash,
          transactionIndex: "0x0",
          blockNumber: numberToHex(blockNumber),
          blockHash: keccak256(toHex("block")),
          from: SIGNER,
          to: REGISTRY,
          cumulativeGasUsed: numberToHex(400_000n),
          gasUsed: numberToHex(400_000n),
          effectiveGasPrice: numberToHex(1_500_000_000n),
          contractAddress: null,
          status: reverted ? "0x0" : "0x1",
          type: "0x2",
          logs: reverted ? [] : receiptLogs(sent.volumeIds),
          logsBloom: `0x${"0".repeat(512)}`,
        };
      }
      default:
        throw new MethodNotFound(method);
    }
  }

  const transport = custom({ request });

  const client = createWalletClient({
    account: privateKeyToAccount(TEST_KEY),
    chain: sepolia,
    transport,
    // The mock answers instantly; viem's 4s default would dominate every
    // receipt wait.
    pollingInterval: 10,
  }).extend(publicActions);

  return {
    client,
    request,
    /** Every volume id sent, in order, across all transactions. */
    triggerCalls,
    /** The volume ids carried by each transaction sent, in order. */
    batches,
    /** Gas limit carried by each transaction actually sent. */
    sentGas,
    /** Nonce carried by each transaction actually sent. */
    sentNonces,
    calls,
    get multicallCount() {
      return multicallCount;
    },
    /** How many times `trigger(bytes32[])` was estimated with eth_estimateGas. */
    get estimates() {
      return estimates;
    },
    /** The block tag each estimate ran at. */
    estimateBlocks,
    /** How many PostageStamp reads were made. */
    get postageReads() {
      return postageReads;
    },
    /** How many times `trigger(bytes32[])` was replayed with eth_call. */
    get replays() {
      return replays;
    },
  };
}

/** Deterministic 32-byte volume id. */
export const volumeId = (n: number): Hex =>
  `0x${n.toString(16).padStart(64, "0")}` as Hex;
