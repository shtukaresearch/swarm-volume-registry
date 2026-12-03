import type { Account, Address, Chain, Client, Hex, Transport } from "viem";
import {
  hexToBigInt,
  keccak256,
  numberToHex,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import {
  estimateMaxPriorityFeePerGas,
  getBlock,
  getBlockNumber,
  getTransactionCount,
  multicall,
  simulateContract,
  waitForTransactionReceipt,
} from "viem/actions";
import { getAction } from "viem/utils";
import { VOLUME_STATUS, registryAbi, triggerAbi } from "../abi.js";
import {
  isBare,
  notSent,
  revertOf,
  reverted,
  sendFailed,
  unconfirmed,
} from "../errors.js";
import { decodeCycleEvents, summarizeVolume } from "../events.js";
import type {
  KeeperIssue,
  KeeperMode,
  VolumeOutcome,
  VolumeResult,
  VolumeSummary,
  VolumeView,
} from "../types.js";
import { collectActiveVolumes } from "./collectActiveVolumes.js";
import { BATCH_SIZE, MAX_BATCH_GAS, estimateTriggerGas, trigger } from "./trigger.js";

export type RunKeeperCycleParameters = {
  registry: Address;
  /** Default `{ type: 'all' }`. */
  mode?: KeeperMode;
  /** Volumes per page in `all` mode. Default 100. */
  pageSize?: number;
  /** Volumes attempted per cycle. Default 50; the rest defers to the next. */
  maxVolumesPerCycle?: number;
  /** Most volumes per transaction. Default {@link BATCH_SIZE}. */
  batchSize?: number;
  /** Gas limit a batch is shrunk to fit. Default {@link MAX_BATCH_GAS}. */
  maxBatchGas?: bigint;
  /** Default 1. */
  confirmations?: number;
  /** Per-transaction receipt wait, in ms. Default 60_000. */
  receiptTimeout?: number;
  /** Soft deadline in ms; no *new* transaction starts past it. Default 120_000. */
  cycleTimeout?: number;
  /** Simulate everything, send nothing. */
  dryRun?: boolean;
};

export type RunKeeperCycleReturnType = {
  /** False if any volume's transaction did not confirm. The cycle still ran on. */
  ok: boolean;
  mode: KeeperMode["type"];
  /** The block the volume list was read at. */
  blockNumber?: bigint;
  /** Active volumes found. `warnings` says so if not all of them were attempted. */
  volumeCount: number;
  /** Set when the cycle deliberately did no work. */
  skipped?: string;
  /** One entry per volume attempted, in order. */
  volumes: VolumeResult[];
  /** Decoded from receipts — what actually happened on chain. */
  toppedUp: Array<{ volumeId: Hex; amount: bigint }>;
  retired: VolumeOutcome[];
  /** Volumes the contract declined to fund, with its own reason. */
  topupSkipped: VolumeOutcome[];
  /** Volumes that needed nothing. The healthy majority. */
  noop: Hex[];
  /**
   * Volumes whose transaction reverted, was never mined, or never confirmed,
   * and volumes in a batch whose gas estimate reverts.
   */
  failed: Hex[];
  /** `selected` mode: requested ids that are not Active volumes. */
  notActive: Hex[];
  /**
   * Worth an operator's attention but not a failure (docs/KEEPERS.md): deferred
   * work, retirements, `TopupSkipped`, named ids that are gone. Each names its
   * volume and transaction when it has one, so an alert can too.
   */
  warnings: KeeperIssue[];
  error?: string;
  durationMs: number;
};

const message = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** What every transaction in a cycle shares, read once — see {@link runKeeperCycle}. */
type Sending = { nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };


/**
 * `ids`, rotated to start at a position derived from `blockNumber`.
 *
 * A cycle that hits `cycleTimeout` or `maxVolumesPerCycle` defers the tail of
 * its list. Without rotation that is the same tail every cycle: those volumes
 * are never triggered and die while the head is topped up every time. Starting
 * each cycle at a different place moves the deferred set around, with nothing
 * remembered between cycles.
 *
 * The start comes from a hash of the block, not the block itself: runs on a
 * fixed cron are a near-constant number of blocks apart, and a step that shares
 * a factor with the volume count would revisit the same few starts forever.
 *
 * This spreads a shortfall; it does not remove one. The cycle limits still have
 * to cover every Active volume well within `graceBlocks`.
 */
export function rotateVolumes<T>(ids: readonly T[], blockNumber: bigint): T[] {
  if (ids.length < 2) return [...ids];
  const hash = keccak256(numberToHex(blockNumber, { size: 32 }));
  const start = Number(hexToBigInt(hash) % BigInt(ids.length));
  return [...ids.slice(start), ...ids.slice(0, start)];
}

/**
 * One full keeper cycle: read the registry's active volumes and trigger them,
 * several to a transaction.
 *
 * **Batched**, through `trigger(bytes32[])`: one transaction, nonce and receipt
 * wait per batch rather than per volume, so a cycle reaches several times as
 * many volumes in the same time.
 *
 * **Estimated before it is sent.** Each batch's gas limit comes from
 * {@link estimateTriggerGas}, which is also its simulation. Per ADR-0007 the
 * estimate reverts only on out of gas, a paused PostageStamp or a fault, and
 * leaving a volume out fixes none of them. So a batch whose estimate reverts
 * is not sent, and every volume in it is `failed` with the decoded reason.
 * A batch whose limit is above `maxBatchGas` sends fewer volumes instead.
 *
 * In a mined batch, every volume emits `Toppedup`, `TopupSkipped` or
 * `VolumeRetired`, or nothing when it needed nothing, which is a `noop`. A
 * volume that retired since enumeration answers `TopupSkipped(NotActive)`.
 *
 * **No client-side filtering.** Every Active volume is triggered and the
 * contract decides what each one needs. `_triggerOne` tops up only a real
 * deficit, retires a dead batch, and answers `TopupSkipped` when the payer
 * can't or won't pay. A volume that needs nothing costs about 30k gas.
 *
 * **Batches are sent sequentially**, and every one is attempted even after an
 * earlier one fails; `ok` then reports the run as failed and `failed` names the
 * volumes. Sequential is what keeps nonces safe without the keeper managing
 * them, and it is what bounds a cycle: `cycleTimeout` stops new transactions
 * rather than truncating one in flight, and anything left over is warned about
 * and picked up next cycle. Each cycle starts somewhere different in the list
 * ({@link rotateVolumes}), so what one cycle defers, a later one reaches.
 *
 * **Nonce and fees are read once per cycle**, not once per transaction: every
 * RPC request is a subrequest, and a platform's per-invocation cap on those
 * bounds a cycle as surely as `cycleTimeout` does. The nonce is counted up
 * locally, which is safe for the same reason sequential sending is: nothing
 * else spends from this wallet mid-cycle. Any failure discards both, and the
 * next send reads them fresh.
 *
 * **Never throws.** Every failure is folded into the returned result, because
 * one batch failing must not stop the rest from being attempted, and a run
 * that fails part-way still owes a report of what it did. Check `ok` — the
 * Worker turns a failed cycle into a failed invocation.
 *
 * Stateless and self-healing: nothing is remembered between cycles. If a
 * transaction does not mine, the result reports it (with its hash) and the next
 * cycle re-reads the chain. `trigger` is idempotent, so a late-mining
 * transaction tops up zero — which also makes it safe to run two keepers
 * concurrently for redundancy.
 *
 * The client must be able to both read and write — a wallet client extended
 * with `publicActions`.
 *
 * @example
 * const result = await runKeeperCycle(client, { registry: '0x…' })
 */
export async function runKeeperCycle<
  chain extends Chain | undefined,
  account extends Account | undefined,
>(
  client: Client<Transport, chain, account>,
  parameters: RunKeeperCycleParameters,
): Promise<RunKeeperCycleReturnType> {
  const {
    registry,
    mode = { type: "all" },
    maxVolumesPerCycle = 50,
    batchSize = BATCH_SIZE,
    maxBatchGas = MAX_BATCH_GAS,
    confirmations = 1,
    receiptTimeout = 60_000,
    cycleTimeout = 120_000,
    dryRun = false,
  } = parameters;

  const startedAt = Date.now();
  let sending: Sending | undefined;
  const result: RunKeeperCycleReturnType = {
    ok: true,
    mode: mode.type,
    volumeCount: 0,
    volumes: [],
    toppedUp: [],
    retired: [],
    topupSkipped: [],
    noop: [],
    failed: [],
    notActive: [],
    warnings: [],
    durationMs: 0,
  };

  try {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
      throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
    }
    if (maxBatchGas < 1n) {
      throw new Error(`maxBatchGas must be positive, got ${maxBatchGas}`);
    }

    // Pin the enumeration to one block: the active index is a swap-and-pop
    // array, so indices shift as volumes retire and paging it across two block
    // heights can silently skip a volume.
    const blockNumber = await getAction(
      client,
      getBlockNumber,
      "getBlockNumber",
    )({});
    result.blockNumber = blockNumber;

    const volumes = await collectViews(blockNumber);
    result.volumeCount = volumes.length;
    if (volumes.length === 0) {
      result.skipped = "no active volumes";
      return result;
    }

    const attempting = rotateVolumes(volumes, blockNumber).slice(0, maxVolumesPerCycle);
    if (attempting.length < volumes.length) {
      result.warnings.push({
        message: `maxVolumesPerCycle (${maxVolumesPerCycle}) reached: ${
          volumes.length - attempting.length
        } volume(s) deferred to the next cycle`,
      });
    }

    const deadline = startedAt + cycleTimeout;
    let done = 0;
    while (done < attempting.length) {
      if (done > 0 && Date.now() > deadline) {
        result.warnings.push({
          message: `cycle deadline reached after ${done} volume(s); ${
            attempting.length - done
          } deferred to the next cycle`,
        });
        break;
      }

      const batch = await sendBatch(attempting.slice(done));
      done += batch.length;
      for (const volume of batch) {
        result.volumes.push(volume);
        if (volume.status === "failed" || volume.status === "reverted") {
          result.ok = false;
          result.failed.push(volume.volumeId);
        }
      }
    }
  } catch (err) {
    result.ok = false;
    result.error = message(err);
  } finally {
    // Runs before either return hands `result` back, and mutates the same
    // object both of them reference.
    result.durationMs = Date.now() - startedAt;
  }

  return result;

  async function collectViews(blockNumber: bigint): Promise<VolumeView[]> {
    if (mode.type === "all") {
      return collectActiveVolumes(client, {
        registry,
        pageSize: parameters.pageSize,
        blockNumber,
      });
    }

    // Selected mode checks status first, so an id that is not Active is
    // reported as such and never sent.
    const views = await getAction(
      client,
      multicall,
      "multicall",
    )({
      allowFailure: false,
      blockNumber,
      contracts: mode.volumeIds.map((volumeId) => ({
        address: registry,
        abi: registryAbi,
        functionName: "getVolume" as const,
        args: [volumeId] as const,
      })),
    });

    const active: VolumeView[] = [];
    views.forEach((view, i) => {
      if (view.status === VOLUME_STATUS.active) {
        active.push(view);
        return;
      }
      const volumeId = mode.volumeIds[i]!;
      result.notActive.push(volumeId);
      result.warnings.push({ volumeId, message: "requested volume is not Active" });
    });
    return active;
  }

  /**
   * The fee cap is fixed for the whole cycle, so it carries twice the current
   * base fee: enough for about six consecutive full blocks of increases. Only
   * the base fee actually due, plus the tip, is paid.
   */
  async function readSending(): Promise<Sending> {
    const address = client.account!.address;
    const [nonce, block, maxPriorityFeePerGas] = await Promise.all([
      getAction(client, getTransactionCount, "getTransactionCount")({
        address,
        blockTag: "pending",
      }),
      getAction(client, getBlock, "getBlock")({}),
      getAction(
        client,
        estimateMaxPriorityFeePerGas,
        "estimateMaxPriorityFeePerGas",
      )({ chain: client.chain }),
    ]);
    const baseFee = block.baseFeePerGas ?? 0n;
    return { nonce, maxFeePerGas: baseFee * 2n + maxPriorityFeePerGas, maxPriorityFeePerGas };
  }

  /**
   * Trigger the head of `pending`, as many as one transaction takes, and read
   * back each volume's outcome.
   *
   * A batch whose limit is above `maxBatchGas` is cut to the share of it that
   * fits, in proportion to its gas and by at least one volume, and estimated
   * again. A single volume is sent whatever its limit.
   */
  async function sendBatch(pending: VolumeView[]): Promise<VolumeResult[]> {
    let batch = pending.slice(0, batchSize);
    let volumeIds = batch.map((v) => v.volumeId);

    let gas: bigint;
    try {
      gas = await estimateTriggerGas(client, { registry, volumeIds });
      while (gas > maxBatchGas && batch.length > 1) {
        const fits = Number((BigInt(batch.length) * maxBatchGas) / gas);
        batch = batch.slice(0, Math.max(1, Math.min(batch.length - 1, fits)));
        volumeIds = batch.map((v) => v.volumeId);
        gas = await estimateTriggerGas(client, { registry, volumeIds });
      }
    } catch (err) {
      const error = notSent(err);
      return volumeIds.map((volumeId) => ({ volumeId, status: "failed" as const, error }));
    }

    if (dryRun) {
      return volumeIds.map((volumeId) => ({ volumeId, status: "simulated" as const }));
    }

    let hash: Hex | undefined;
    try {
      sending ??= await readSending();
      hash = await trigger(client, {
        registry,
        volumeIds,
        gas,
        nonce: sending.nonce,
        maxFeePerGas: sending.maxFeePerGas,
        maxPriorityFeePerGas: sending.maxPriorityFeePerGas,
      });
      sending.nonce++;

      const receipt = await getAction(
        client,
        waitForTransactionReceipt,
        "waitForTransactionReceipt",
      )({ hash, confirmations, timeout: receiptTimeout });

      // gasUsed is the whole transaction's, shared by every volume in it.
      const mined = {
        hash,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
      };
      if (receipt.status !== "success") {
        const error = await whyReverted(volumeIds, gas, receipt.blockNumber);
        return batch.map((v) => ({
          volumeId: v.volumeId,
          ...mined,
          status: "reverted" as const,
          error,
        }));
      }

      const decoded = decodeCycleEvents(receipt.logs, registry);
      return batch.map((v) => {
        const summary = summarizeVolume(decoded, v.volumeId);
        record(v.volumeId, hash!, summary);
        return { volumeId: v.volumeId, ...mined, status: "success" as const, ...summary };
      });
    } catch (err) {
      // Whether a failed send used its nonce is unknowable from here, and a
      // stuck transaction may mean the fees went stale: read them again.
      sending = undefined;
      // A sent-but-unconfirmed transaction still reports its hash so it can be
      // followed up; the next cycle re-decides from chain state regardless.
      // Sepolia routinely takes a few blocks, so a slow receipt only warns.
      if (hash && err instanceof WaitForTransactionReceiptTimeoutError) {
        result.warnings.push({
          ...(batch.length === 1 ? { volumeId: batch[0]!.volumeId } : {}),
          hash,
          message: `not confirmed within ${receiptTimeout / 1000} s; ${
            batch.length === 1 ? "the volume" : `its ${batch.length} volumes`
          } will be re-checked next cycle`,
        });
        return batch.map((v) => ({ volumeId: v.volumeId, status: "pending" as const, hash }));
      }
      return batch.map((v) => ({
        volumeId: v.volumeId,
        status: "failed" as const,
        ...(hash ? { hash } : {}),
        error: hash ? unconfirmed(err) : sendFailed(err),
      }));
    }
  }

  /**
   * Why a mined batch reverted. A reverted receipt carries no logs and no
   * revert data, so the call is replayed with the same gas limit on the state
   * at the end of its block. That block is a few seconds old, well within
   * what a non-archive node keeps. It is not the exact state the transaction
   * ran on, so a replay that succeeds is reported as such.
   *
   * Out of gas inside PostageStamp reaches the registry as a revert with no
   * data, the same as any bare revert. So a replay that reverts without data
   * runs again without the limit, and succeeding there means out of gas.
   */
  async function whyReverted(volumeIds: Hex[], gas: bigint, blockNumber: bigint): Promise<string> {
    const replay = (limit?: bigint) =>
      getAction(
        client,
        simulateContract,
        "simulateContract",
      )({
        address: registry,
        abi: triggerAbi,
        functionName: "trigger",
        args: [volumeIds],
        account: client.account,
        gas: limit,
        blockNumber,
      } as never);

    try {
      await replay(gas);
      return reverted.notReproduced(blockNumber);
    } catch (err) {
      const revert = revertOf(err);
      if (!revert) return reverted.unexplained(err);
      if (!isBare(revert)) return reverted.because(revert);
      try {
        await replay();
        return reverted.outOfGas(gas);
      } catch (again) {
        const revert = revertOf(again);
        if (!revert) return reverted.unexplained(again);
        return isBare(revert) ? reverted.bare() : reverted.because(revert);
      }
    }
  }

  /** File a volume's outcome under the result's lists, and warn where it warrants. */
  function record(volumeId: Hex, hash: Hex, summary: VolumeSummary): void {
    switch (summary.outcome) {
      case "toppedUp":
        result.toppedUp.push({ volumeId, amount: summary.amount });
        break;
      case "retired":
        result.retired.push({ volumeId, reason: summary.reason });
        result.warnings.push({ volumeId, hash, message: `retired: ${summary.reason}` });
        break;
      case "topupSkipped":
        result.topupSkipped.push({ volumeId, reason: summary.reason });
        result.warnings.push({
          volumeId,
          hash,
          message: SKIP_WARNINGS[summary.reason] ?? `not funded: ${summary.reason}`,
        });
        break;
      case "noop":
        result.noop.push(volumeId);
        break;
    }
  }
}

/**
 * `TopupSkipped` reasons that are not a payer declining to pay, worded as what
 * happened. `NotActive` is an ordinary race with retirement; `NotFound` means
 * the keeper sent an id the registry never had.
 */
const SKIP_WARNINGS: Record<string, string> = {
  NotActive: "retired before this batch reached it",
  NotFound: "not a volume in this registry",
};

