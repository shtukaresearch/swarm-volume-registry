# ADR-0008: A runway view

Status: Accepted

## Context

Every client that shows or acts on a volume's health needs the same number: how many blocks the batch behind it has left. Keepers use it to schedule triggers, wallet UIs to warn before a volume lapses, and monitoring to alert. Today each one derives it from Postage: read `batches(batchId)` for `normalisedBalance`, read `currentTotalOutPayment()`, subtract, and divide by `lastPrice()` ([#55](https://github.com/shtukaresearch/swarm-volume-registry/issues/55)). The arithmetic is short but easy to get wrong. `normalisedBalance` is cumulative per chunk rather than a balance, an exhausted batch has `normalisedBalance <= currentTotalOutPayment` and must not underflow, and a Retired volume's batch can still hold a balance that no longer means anything for the volume. The registry already reads all three values in the trigger path (§8, step 6).

Runway can only be stated at a given price. The registry does not know the PriceOracle: `PostageStamp` exposes no getter for it, and `AccessControl` role membership is not enumerable. It cannot see pending oracle rounds either. An ordinary `adjustPrice()` after missed rounds applies all of them at once at the maximum rate, so the price can jump by more than one round's change ([audit AUD-01](../../audits/v2-rc4-security-review-2026-11-25.md#aud-01--oracle-catch-up-invalidates-the-documented-minimum-survival-guarantee)).

## Decision

Add one view:

```solidity
function getRunway(bytes32 volumeId) external view returns (uint256);
```

It returns `(normalisedBalance - currentTotalOutPayment) / lastPrice` for the batch behind an Active volume, in blocks, assuming no further topup. It returns 0 for an unknown or Retired volume and for a batch that is missing or exhausted, and `type(uint256).max` if `lastPrice` is zero. It is keyed by `volumeId`, like the other views, and does not apply the remaining retirement checks (owner mismatch, depth change, TTL): those are the trigger's to detect and record, and the batch's balance is the same whichever way the next trigger goes.

It is priced at `lastPrice` only. It does not look ahead to pending oracle rounds, because the registry cannot locate the oracle. A client that needs a worst case reads the oracle itself (usage §15).

## Consequences

- One more view and no new storage, events or writes. The trigger path is unchanged.
- The number is an estimate at today's price, not a guarantee, and the NatSpec says so. A price rise, including an oracle catch-up, shortens it.
- Deployed contracts are immutable, so the view exists only from the next deployment on. Clients that support the `v2` deployment on Gnosis keep deriving runway from Postage for as long as they do.
