import { describe, expect, test } from "vitest";
import { collectActiveVolumes } from "../src/keeper/actions/collectActiveVolumes.js";
import { getActiveVolumeCount } from "../src/keeper/actions/getActiveVolumeCount.js";
import { rotateVolumes, runKeeperCycle } from "../src/keeper/actions/runKeeperCycle.js";
import {
  GAS_HEADROOM_PERCENT,
  TX_GAS_LIMIT_CAP,
  estimateTriggerGas,
  trigger,
} from "../src/keeper/actions/trigger.js";
import { MOCK_GAS, REGISTRY, mockChain, volumeId, type MockVolume } from "./mock-chain.js";

const GRACE = 17_280n;
const PRICE = 44_445n;
const OUT = 1_000_000n;
const TARGET = GRACE * PRICE;

/** The mock's block, and so the order a cycle against it triggers in. */
const BLOCK = 8_000_000n;
const inCycleOrder = (ns: number[]) => rotateVolumes(ns.map(volumeId), BLOCK);

// The mock serves real PostageStamp state for these fixtures. The keeper never
// reads it — that is the point of `funded` and `due` looking different here and
// producing identical transactions below.
const funded = (n: number): MockVolume => ({
  volumeId: volumeId(n),
  batch: { normalisedBalance: OUT + TARGET * 2n },
});

const due = (n: number): MockVolume => ({
  volumeId: volumeId(n),
  batch: { normalisedBalance: OUT + TARGET / 2n },
});

/** Topped up in the latest block: nothing due there, a top-up one block on. */
const atTarget = (n: number): MockVolume => ({
  volumeId: volumeId(n),
  batch: { normalisedBalance: OUT + TARGET },
});

/** The limit an estimate is sent with. */
const withHeadroom = (estimate: bigint) =>
  estimate + (estimate * GAS_HEADROOM_PERCENT + 99n) / 100n;

describe("read actions", () => {
  test("getActiveVolumeCount counts the index", async () => {
    const { client } = mockChain({ volumes: [funded(1), funded(2)] });
    expect(await getActiveVolumeCount(client, { registry: REGISTRY })).toBe(2n);
  });

  test("collectActiveVolumes pages 150 volumes through multicall", async () => {
    const volumes = Array.from({ length: 150 }, (_, i) => funded(i + 1));
    const chain = mockChain({ volumes });
    const { client } = chain;

    const collected = await collectActiveVolumes(client, { registry: REGISTRY });
    expect(collected).toHaveLength(150);
    expect(chain.multicallCount).toBeGreaterThan(0);
  });

  test("collectActiveVolumes on an empty registry does no page reads", async () => {
    const { client } = mockChain({ volumes: [] });
    expect(await collectActiveVolumes(client, { registry: REGISTRY })).toEqual([]);
  });
});

describe("trigger", () => {
  test("sends every id it was given, in one transaction", async () => {
    const chain = mockChain({ volumes: [due(1), due(2)] });
    const hash = await trigger(chain.client, {
      registry: REGISTRY,
      volumeIds: [volumeId(1), volumeId(2)],
    });

    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(chain.batches).toEqual([[volumeId(1), volumeId(2)]]);
  });

  // A top-up's cost depends on PostageStamp state, which can change before
  // inclusion. Running out of gas reverts the batch.
  test("sends its pending estimate plus headroom", async () => {
    const chain = mockChain({ volumes: [due(1), funded(2)] });
    await trigger(chain.client, { registry: REGISTRY, volumeIds: [volumeId(1), volumeId(2)] });

    const estimate = MOCK_GAS.base + MOCK_GAS.topUp + MOCK_GAS.other;
    expect(chain.sentGas).toEqual([withHeadroom(estimate)]);
    expect(chain.estimates).toBe(1);
  });

  // The incident in docs/KEEPERS.md: estimated at target, a top-up by inclusion.
  test("a volume at target in the latest block is estimated as a top-up", async () => {
    const chain = mockChain({ volumes: [atTarget(1)] });
    const gas = await estimateTriggerGas(chain.client, { registry: REGISTRY, volumeIds: [volumeId(1)] });

    expect(chain.estimateBlocks).toEqual(["pending"]);
    expect(gas).toBe(withHeadroom(MOCK_GAS.base + MOCK_GAS.topUp));
  });

  test("never asks for more than the transaction cap", async () => {
    const volumes = Array.from({ length: 16 }, (_, i) => due(i + 1));
    const chain = mockChain({ volumes });
    const gas = await estimateTriggerGas(chain.client, {
      registry: REGISTRY,
      volumeIds: volumes.map((v) => v.volumeId),
    });

    expect(gas).toBe(TX_GAS_LIMIT_CAP);
  });

  test("an explicit gas limit replaces the estimate", async () => {
    const chain = mockChain({ volumes: [due(1)] });
    await trigger(chain.client, { registry: REGISTRY, volumeIds: [volumeId(1)], gas: 5_000_000n });
    expect(chain.sentGas).toEqual([5_000_000n]);
    expect(chain.calls).not.toContain("eth_estimateGas");
  });

  test("a batch whose estimate reverts is not sent", async () => {
    const chain = mockChain({ volumes: [{ ...due(1), revert: "Pausable: paused" }] });
    await expect(
      trigger(chain.client, { registry: REGISTRY, volumeIds: [volumeId(1)] }),
    ).rejects.toThrow(/Pausable: paused/);
    expect(chain.batches).toHaveLength(0);
  });

  // EIP-7825: a node rejects a gas limit above 2^24 outright.
  test("refuses a gas limit above the transaction cap", async () => {
    const chain = mockChain({ volumes: [due(1)] });
    await expect(
      trigger(chain.client, { registry: REGISTRY, volumeIds: [volumeId(1)], gas: 2n ** 24n + 1n }),
    ).rejects.toThrow(/transaction cap/);
    expect(chain.batches).toHaveLength(0);
  });

  test("refuses an empty batch", async () => {
    const chain = mockChain({ volumes: [] });
    await expect(
      trigger(chain.client, { registry: REGISTRY, volumeIds: [] }),
    ).rejects.toThrow(/at least one volume/);
  });
});

describe("rotateVolumes", () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8].map(volumeId);

  test("is a rotation of its input, the same for the same block", () => {
    const rotated = rotateVolumes(ids, BLOCK);
    const start = ids.indexOf(rotated[0]!);
    expect(rotated).toEqual([...ids.slice(start), ...ids.slice(0, start)]);
    expect(rotateVolumes(ids, BLOCK)).toEqual(rotated);
  });

  // A cron's step between runs can share a factor with the volume count: with
  // 10 volumes and 50 blocks a run, rotating by the raw block number would
  // start every run at the same place.
  test("does not follow a constant block step", () => {
    const tenIds = Array.from({ length: 10 }, (_, i) => volumeId(i + 1));
    const starts = new Set(
      Array.from({ length: 12 }, (_, run) => rotateVolumes(tenIds, BLOCK + BigInt(run * 50))[0]),
    );
    expect(starts.size).toBeGreaterThan(1);
  });

  test("leaves empty and single-volume lists alone", () => {
    expect(rotateVolumes([], BLOCK)).toEqual([]);
    expect(rotateVolumes([volumeId(1)], BLOCK)).toEqual([volumeId(1)]);
  });
});

describe("runKeeperCycle", () => {
  test("an empty registry sends nothing", async () => {
    const chain = mockChain({ volumes: [] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(true);
    expect(result.skipped).toBe("no active volumes");
    expect(chain.triggerCalls).toHaveLength(0);
  });

  // No client-side filtering: the contract decides what each id needs, and a
  // fully-funded volume is a no-op on chain.
  test("a fully-funded registry still triggers every volume, in one tx", async () => {
    const chain = mockChain({ volumes: [funded(1), funded(2)] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(true);
    expect(result.volumeCount).toBe(2);
    expect(chain.batches).toEqual([inCycleOrder([1, 2])]);
  });

  test("every active volume is triggered, due or not", async () => {
    const chain = mockChain({ volumes: [funded(1), due(2), funded(3)] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(true);
    expect(result.volumeCount).toBe(3);
    expect(chain.triggerCalls).toEqual(inCycleOrder([1, 2, 3]));
    expect(result.volumes.map((v) => v.status)).toEqual([
      "success",
      "success",
      "success",
    ]);
  });

  // Nothing on the cycle path forms a second opinion about what a volume
  // needs: the batch is estimated against the registry itself, never checked
  // against PostageStamp state.
  test("reads no PostageStamp state — the contract does that itself", async () => {
    const chain = mockChain({ volumes: [funded(1), due(2)] });
    await runKeeperCycle(chain.client, { registry: REGISTRY });
    expect(chain.postageReads).toBe(0);
  });

  test("estimates each batch, and sends it with that limit", async () => {
    const chain = mockChain({ volumes: [funded(1), due(2)] });
    await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(chain.estimates).toBe(1);
    expect(chain.sentGas).toEqual([withHeadroom(MOCK_GAS.base + MOCK_GAS.topUp + MOCK_GAS.other)]);
  });

  // Eight top-ups at the mock's 1M each are 8.45M with headroom: three fit
  // under 4M, then three of the remaining five, then the last two.
  test("shrinks a batch whose limit is above maxBatchGas", async () => {
    const chain = mockChain({ volumes: Array.from({ length: 8 }, (_, i) => due(i + 1)) });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(true);
    expect(chain.batches.map((b) => b.length)).toEqual([3, 3, 2]);
    expect(chain.estimates).toBe(5);
    for (const gas of chain.sentGas) expect(gas).toBeLessThanOrEqual(4_000_000n);
    expect(chain.triggerCalls).toEqual(inCycleOrder([1, 2, 3, 4, 5, 6, 7, 8]));
  });

  test("sends a single volume above maxBatchGas", async () => {
    const chain = mockChain({ volumes: [due(1)] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, maxBatchGas: 500_000n });

    expect(result.ok).toBe(true);
    expect(chain.sentGas).toEqual([withHeadroom(MOCK_GAS.base + MOCK_GAS.topUp)]);
  });

  test("splits the attempted volumes into transactions of batchSize", async () => {
    const chain = mockChain({ volumes: Array.from({ length: 5 }, (_, i) => due(i + 1)) });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 2 });

    expect(result.ok).toBe(true);
    expect(chain.batches.map((b) => b.length)).toEqual([2, 2, 1]);
    expect(chain.triggerCalls).toEqual(inCycleOrder([1, 2, 3, 4, 5]));
  });

  test("by default, 8 volumes a transaction", async () => {
    const chain = mockChain({ volumes: Array.from({ length: 10 }, (_, i) => funded(i + 1)) });
    await runKeeperCycle(chain.client, { registry: REGISTRY, maxVolumesPerCycle: 10 });

    expect(chain.batches.map((b) => b.length)).toEqual([8, 2]);
  });

  test("a batchSize below 1 is a failed cycle, not a stuck loop", async () => {
    const chain = mockChain({ volumes: [due(1)] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 0 });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/batchSize must be a positive integer/);
    expect(chain.batches).toHaveLength(0);
  });
});

// A batch receipt carries every volume's event, each attributed to its own
// volume. A volume without one needed nothing: one that reverts takes the
// whole batch with it (ADR-0007).
describe("per-volume outcomes", () => {
  test("a funded volume needing nothing reports noop, not silence", async () => {
    const chain = mockChain({ volumes: [funded(1)] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(true);
    expect(result.noop).toEqual([volumeId(1)]);
    expect(result.volumes[0]).toMatchObject({
      volumeId: volumeId(1),
      status: "success",
      outcome: "noop",
    });
    expect(result.warnings).toEqual([]);
  });

  test("a topped-up volume carries its amount", async () => {
    const chain = mockChain({ volumes: [due(1)] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    const expected = (TARGET - TARGET / 2n) << 20n;
    expect(result.toppedUp).toEqual([{ volumeId: volumeId(1), amount: expected }]);
    expect(result.volumes[0]).toMatchObject({
      outcome: "toppedUp",
      amount: expected,
    });
  });

  test("a revoked payer reads back as NoAuth and warns", async () => {
    const chain = mockChain({ volumes: [{ ...due(1), accountActive: false }] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    // Not a failure: only the user or payer can fix this, never the keeper.
    expect(result.ok).toBe(true);
    expect(result.topupSkipped).toEqual([
      { volumeId: volumeId(1), reason: "NoAuth" },
    ]);
    // Named volume and transaction, so the alert can point at both.
    expect(result.warnings).toEqual([
      {
        volumeId: volumeId(1),
        hash: result.volumes[0]!.hash!,
        message: "not funded: NoAuth",
      },
    ]);
  });

  test("a payer out of BZZ reads back as PaymentFailed", async () => {
    const chain = mockChain({ volumes: [{ ...due(1), payerBroke: true }] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(true);
    expect(result.topupSkipped).toEqual([
      { volumeId: volumeId(1), reason: "PaymentFailed" },
    ]);
  });

  test("a volume with no batch is triggered so the contract can retire it", async () => {
    const chain = mockChain({ volumes: [{ volumeId: volumeId(1) }] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(chain.triggerCalls).toEqual([volumeId(1)]);
    expect(result.retired).toEqual([{ volumeId: volumeId(1), reason: "BatchDied" }]);
    expect(result.warnings).toEqual([
      {
        volumeId: volumeId(1),
        hash: result.volumes[0]!.hash!,
        message: "retired: BatchDied",
      },
    ]);
  });

  test("an expired volume retires with its own reason", async () => {
    const chain = mockChain({
      volumes: [{ ...due(1), ttlExpiry: 1_600_000_000n }],
      timestamp: 1_700_000_000n,
    });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.retired).toEqual([
      { volumeId: volumeId(1), reason: "VolumeExpired" },
    ]);
  });

  test("outcomes are attributed per volume across a mixed registry", async () => {
    const chain = mockChain({
      volumes: [
        funded(1),
        due(2),
        { ...due(3), accountActive: false },
        { volumeId: volumeId(4) },
      ],
    });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    const outcomes = Object.fromEntries(result.volumes.map((v) => [v.volumeId, v.outcome]));
    expect(outcomes).toEqual({
      [volumeId(1)]: "noop",
      [volumeId(2)]: "toppedUp",
      [volumeId(3)]: "topupSkipped",
      [volumeId(4)]: "retired",
    });
    expect(result.noop).toEqual([volumeId(1)]);
    expect(result.toppedUp.map((t) => t.volumeId)).toEqual([volumeId(2)]);
    expect(result.topupSkipped.map((t) => t.volumeId)).toEqual([volumeId(3)]);
    expect(result.retired.map((r) => r.volumeId)).toEqual([volumeId(4)]);
    // One transaction, so every volume shares its hash.
    expect(new Set(result.volumes.map((v) => v.hash)).size).toBe(1);
  });

  // ADR-0007: a batch reverts only on a paused PostageStamp, out of gas, or a
  // bug. Leaving a volume out fixes none of them, so none is singled out.
  test("a batch whose estimate reverts is not sent, and fails with the reason", async () => {
    const chain = mockChain({
      volumes: [due(1), { ...due(2), revert: "Pausable: paused" }, funded(3)],
    });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(false);
    expect(chain.batches).toEqual([]);
    expect(result.failed).toEqual(inCycleOrder([1, 2, 3]));
    for (const v of result.volumes) {
      expect(v).toEqual({
        volumeId: v.volumeId,
        status: "failed",
        error: "Not sent, as it would revert: PostageStamp is paused, so no batch can be topped up until it is unpaused.",
      });
    }
  });

  test("a batch beyond the transaction gas cap is not sent", async () => {
    const chain = mockChain({ volumes: [{ ...due(1), starve: true }, due(2)] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(false);
    expect(chain.batches).toEqual([]);
    expect(result.failed.sort()).toEqual([volumeId(1), volumeId(2)]);
    for (const v of result.volumes) {
      expect(v.error).toMatch(/^Not sent: the batch needs more gas than one transaction may carry/);
    }
  });

  test("a batch that fails its estimate does not stop the ones after it", async () => {
    const chain = mockChain({
      volumes: [due(1), { ...due(2), revert: "Pausable: paused" }, due(3)],
    });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 1 });

    expect(result.failed).toEqual([volumeId(2)]);
    expect(chain.triggerCalls).toEqual(inCycleOrder([1, 3]));
  });

  // The race a keeper hits when a volume retires between the pinned block and
  // the batch: the contract answers `TopupSkipped(NotActive)`.
  test("a volume retired before the batch reached it is a warning, not a failure", async () => {
    // The mock's active index still lists it; the contract sees it Retired.
    const chain = mockChain({ volumes: [due(1), { ...due(2), status: 2 }] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(true);
    expect(result.topupSkipped).toEqual([{ volumeId: volumeId(2), reason: "NotActive" }]);
    expect(result.warnings.map((w) => w.message)).toEqual([
      "retired before this batch reached it",
    ]);
  });
});

describe("bounds and failures", () => {
  test("hitting maxVolumesPerCycle defers the rest and says so", async () => {
    const volumes = Array.from({ length: 5 }, (_, i) => due(i + 1));
    const chain = mockChain({ volumes });
    const result = await runKeeperCycle(chain.client, {
      registry: REGISTRY,
      maxVolumesPerCycle: 2,
    });

    expect(chain.triggerCalls).toEqual(inCycleOrder([1, 2, 3, 4, 5]).slice(0, 2));
    expect(result.volumeCount).toBe(5);
    expect(result.warnings.map((w) => w.message).join(" ")).toContain(
      "3 volume(s) deferred",
    );
  });

  // The incident this guards against: 8 volumes, room for 2 a run, and the same
  // 2 triggered every run while the other 6 ran down to death.
  test("what one cycle defers, later cycles reach", async () => {
    const volumes = Array.from({ length: 8 }, (_, i) => due(i + 1));
    const reached = new Set<string>();
    // Ten-minute cron at 12 s blocks: runs about 50 blocks apart.
    for (let run = 0; run < 12; run++) {
      const chain = mockChain({ volumes, blockNumber: BLOCK + BigInt(run * 50) });
      await runKeeperCycle(chain.client, { registry: REGISTRY, maxVolumesPerCycle: 2 });
      for (const id of chain.triggerCalls) reached.add(id);
    }
    expect(reached.size).toBe(8);
  });

  test("a reverted transaction fails every volume in it, without throwing", async () => {
    const chain = mockChain({ volumes: [due(1), due(2)], revertTx: true });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(false);
    expect(result.volumes.map((v) => v.status)).toEqual(["reverted", "reverted"]);
    expect(result.volumes[0]?.hash).toBeDefined();
    expect(result.failed).toEqual(inCycleOrder([1, 2]));
  });

  // A reverted receipt has no logs; the reason comes from replaying the call.
  test("a reverted transaction is replayed once for its reason", async () => {
    const chain = mockChain({ volumes: [due(1), due(2)], revertTx: "Pausable: paused" });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(chain.replays).toBe(1);
    const paused = "Reverted: PostageStamp is paused, so no batch can be topped up until it is unpaused.";
    expect(result.volumes.map((v) => v.error)).toEqual([paused, paused]);
  });

  test("a revert without data that a replay without the limit clears is out of gas", async () => {
    const chain = mockChain({ volumes: [due(1)], revertTx: true, callNeedsGas: 10n ** 9n });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.volumes[0]?.error).toMatch(
      `Ran out of gas: the batch needed more than its ${chain.sentGas[0]!.toLocaleString("en-US")} gas limit.`,
    );
  });

  test("a revert without data that no limit clears says it is not out of gas", async () => {
    const chain = mockChain({ volumes: [due(1)], revertTx: "" });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.volumes[0]?.error).toBe(
      "Reverted with no reason. Not out of gas: it reverts even without a gas limit.",
    );
  });

  test("a revert the replay does not reproduce says so", async () => {
    const chain = mockChain({ volumes: [due(1)], revertTx: true });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.volumes[0]?.error).toBe(
      `Reverted, but a replay at block ${BLOCK} succeeds, so the cause has passed. Its volumes are retried next cycle.`,
    );
  });

  // KEEPERS.md: process every configured volume even if an earlier one fails,
  // then report the run as failed and name the volumes affected.
  test("one failing batch does not stop the ones after it", async () => {
    const chain = mockChain({ volumes: [due(1), due(2), due(3)], rejectSends: [1] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 1 });

    const [first, ...rest] = inCycleOrder([1, 2, 3]);
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual([first]);
    expect(result.volumes[0]?.error).toContain("underpriced");
    expect(result.volumes.slice(1).map((v) => v.status)).toEqual(["success", "success"]);
    expect(chain.triggerCalls).toEqual(rest);
  });

  test("a dead RPC produces an error result, not a throw", async () => {
    const chain = mockChain({ volumes: [due(1)], failWith: "socket hang up" });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("socket hang up");
  });

  test("a stuck transaction warns and keeps its hash for follow-up, on every volume in it", async () => {
    const chain = mockChain({ volumes: [due(1), due(2)], dropReceipts: true });
    const result = await runKeeperCycle(chain.client, {
      registry: REGISTRY,
      receiptTimeout: 300,
    });

    expect(result.ok).toBe(true);
    expect(result.failed).toEqual([]);
    expect(result.volumes.map((v) => v.status)).toEqual(["pending", "pending"]);
    expect(result.volumes[0]?.hash).toBeDefined();
    expect(result.volumes[1]?.hash).toBe(result.volumes[0]?.hash);
    expect(result.warnings).toEqual([
      {
        hash: result.volumes[0]?.hash,
        message: "not confirmed within 0.3 s; its 2 volumes will be re-checked next cycle",
      },
    ]);
  });

  test("dryRun estimates and sends nothing", async () => {
    const chain = mockChain({ volumes: [due(1)] });
    const result = await runKeeperCycle(chain.client, {
      registry: REGISTRY,
      dryRun: true,
    });

    expect(result.ok).toBe(true);
    expect(result.volumeCount).toBe(1);
    expect(result.volumes[0]?.status).toBe("simulated");
    expect(chain.estimates).toBe(1);
    expect(chain.triggerCalls).toHaveLength(0);
    expect(chain.calls).not.toContain("eth_sendRawTransaction");
  });

  test("dryRun reports a batch that would revert", async () => {
    const chain = mockChain({ volumes: [due(1), { ...due(2), revert: "Pausable: paused" }] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, dryRun: true });

    expect(result.ok).toBe(false);
    expect(result.failed.sort()).toEqual([volumeId(1), volumeId(2)]);
    expect(chain.calls).not.toContain("eth_sendRawTransaction");
  });
});

// Every RPC request is a subrequest, and Workers Free allows 50 an invocation.
describe("RPC budget", () => {
  const count = (calls: string[], method: string) => calls.filter((c) => c === method).length;

  test("nonce and fees are read once a cycle, not once a batch", async () => {
    const volumes = Array.from({ length: 5 }, (_, i) => due(i + 1));
    const chain = mockChain({ volumes });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 2 });

    expect(result.ok).toBe(true);
    expect(chain.batches).toHaveLength(3);
    expect(count(chain.calls, "eth_getTransactionCount")).toBe(1);
    expect(count(chain.calls, "eth_maxPriorityFeePerGas")).toBe(1);
    expect(count(chain.calls, "eth_getBlockByNumber")).toBe(1);
    // Nothing left to fill, so viem never asks the node to fill it.
    expect(count(chain.calls, "eth_fillTransaction")).toBe(0);
  });

  // The estimate is also the simulation: nothing else is asked per batch.
  test("each batch costs one estimate, and no multicall", async () => {
    const volumes = Array.from({ length: 5 }, (_, i) => funded(i + 1));
    const chain = mockChain({ volumes });
    await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 2 });

    expect(count(chain.calls, "eth_estimateGas")).toBe(3);
    // Enumeration only.
    expect(chain.multicallCount).toBe(1);
  });

  test("consecutive sends carry consecutive nonces", async () => {
    const chain = mockChain({ volumes: [due(1), due(2), due(3)] });
    await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 1 });

    expect(chain.sentNonces).toEqual([0, 1, 2]);
  });

  test("a failed send makes the next one read nonce and fees again", async () => {
    const chain = mockChain({ volumes: [due(1), due(2), due(3)], rejectSends: [2] });
    const result = await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 1 });

    expect(result.failed).toHaveLength(1);
    expect(chain.batches).toHaveLength(2);
    expect(count(chain.calls, "eth_getTransactionCount")).toBe(2);
  });

  // A batch that fails its estimate is never sent, so it spends no nonce and
  // leaves the cycle's nonce and fees as they were.
  test("a batch that fails its estimate does not reset nonce and fees", async () => {
    const chain = mockChain({
      volumes: [due(1), { ...due(2), revert: "Pausable: paused" }, due(3)],
    });
    await runKeeperCycle(chain.client, { registry: REGISTRY, batchSize: 1 });

    expect(chain.sentNonces).toEqual([0, 1]);
    expect(count(chain.calls, "eth_getTransactionCount")).toBe(1);
  });
});

describe("selected mode", () => {
  test("leaves other people's due volumes alone", async () => {
    const chain = mockChain({ volumes: [due(1), due(2)] });
    const result = await runKeeperCycle(chain.client, {
      registry: REGISTRY,
      mode: { type: "selected", volumeIds: [volumeId(1)] },
    });

    expect(result.mode).toBe("selected");
    expect(chain.triggerCalls).toEqual([volumeId(1)]);
  });

  // A named id that has disappeared is a warning, not a failure — and catching
  // it in the status read costs nothing, where sending it would get no answer:
  // the batch swallows its `VolumeNotActive`.
  test("flags ids that are not Active volumes, and warns", async () => {
    const chain = mockChain({ volumes: [due(1)] });
    const result = await runKeeperCycle(chain.client, {
      registry: REGISTRY,
      mode: { type: "selected", volumeIds: [volumeId(1), volumeId(99)] },
    });

    expect(result.ok).toBe(true);
    expect(result.notActive).toEqual([volumeId(99)]);
    // No transaction was spent on it, so there is no hash to name.
    expect(result.warnings).toEqual([
      { volumeId: volumeId(99), message: "requested volume is not Active" },
    ]);
    expect(chain.triggerCalls).toEqual([volumeId(1)]);
  });
});
