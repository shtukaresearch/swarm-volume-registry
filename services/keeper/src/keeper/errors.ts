import { BaseError, ContractFunctionRevertedError } from "viem";

/**
 * Every way a batch fails, worded for the operator who reads the alert: what
 * happened, its likely cause, and what happens next.
 *
 * Per ADR-0007 a `trigger` batch reverts only on out of gas, a paused
 * PostageStamp or BZZ token, or a fault. Each known revert is described here
 * by its error name or `require` reason. Anything else is named as unknown.
 */
const REVERTS: Record<string, string> = {
  "Pausable: paused": "PostageStamp is paused, so no batch can be topped up until it is unpaused",
  "ERC20Pausable: token transfer while paused":
    "the BZZ token is paused, so no top-up can pay until it is unpaused",
  BZZ_TRANSFER_FAIL:
    "pulling BZZ from a payer failed after the registry's precheck passed: a registry fault",
  BZZ_APPROVE_FAIL: "the registry could not approve BZZ to PostageStamp: a registry fault",
  BatchDoesNotExist:
    "PostageStamp says a batch does not exist, though the registry had just checked it: a registry fault",
  BatchExpired:
    "PostageStamp says a batch has expired, though the registry had just checked it: a registry fault",
  BatchTooSmall:
    "PostageStamp refuses to top up a batch too shallow to register: a registry fault",
  InsufficientBalance:
    "PostageStamp's minimum validity is above the registry's graceBlocks, so every top-up fails until it is lowered",
  TransferFailed: "PostageStamp could not take the BZZ the registry approved: a fault",
};

const fmt = (n: bigint) => n.toLocaleString("en-US");

/** The contract revert inside `err`, if it is one. */
export function revertOf(err: unknown): ContractFunctionRevertedError | undefined {
  const reverted =
    err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
  return reverted instanceof ContractFunctionRevertedError ? reverted : undefined;
}

/** Whether a revert came back with no data: no error, no reason, no panic. */
export const isBare = (revert: ContractFunctionRevertedError | undefined): boolean =>
  !revert?.raw || revert.raw === "0x";

/** A revert that carries data, as what it means. */
export function describeRevert(revert: ContractFunctionRevertedError): string {
  const name = revert.data?.errorName;
  if (name === "Panic") return `the contract panicked (${revert.reason}): a fault`;
  const key = name && name !== "Error" ? name : revert.reason;
  if (key && REVERTS[key]) return REVERTS[key];
  return `the contract reverted with ${key ?? revert.signature ?? revert.raw}, which the keeper does not recognise`;
}

/** Reasons a mined batch reverted, as its replays found them. */
export const reverted = {
  because: (revert: ContractFunctionRevertedError) =>
    `Reverted: ${describeRevert(revert)}.`,
  outOfGas: (limit: bigint) =>
    `Ran out of gas: the batch needed more than its ${fmt(limit)} gas limit. A transaction earlier in its block probably made it costlier than estimated. Its volumes are retried next cycle.`,
  bare: () =>
    "Reverted with no reason. Not out of gas: it reverts even without a gas limit.",
  notReproduced: (block: bigint) =>
    `Reverted, but a replay at block ${block} succeeds, so the cause has passed. Its volumes are retried next cycle.`,
  unexplained: (err: unknown) =>
    `Reverted; replaying it for the reason failed: ${detail(err)}`,
};

/** Why a batch's gas estimate failed, so the batch was not sent. */
export function notSent(err: unknown): string {
  const revert = revertOf(err);
  if (revert && !isBare(revert)) return `Not sent, as it would revert: ${describeRevert(revert)}.`;
  const text = detail(err);
  if (/gas required exceeds|out of gas/i.test(text)) {
    return "Not sent: the batch needs more gas than one transaction may carry (16,777,216), so it can never succeed as it is.";
  }
  return revert
    ? "Not sent, as it would revert with no reason."
    : `Not sent: estimating its gas failed: ${text}`;
}

/**
 * A send that failed, or a sent transaction whose receipt could not be read.
 * Both keep viem's whole text: the log is where it is debugged, and the
 * report trims it for the alert.
 */
export const sendFailed = (err: unknown): string => `Not sent: the node refused it: ${message(err)}`;

export const unconfirmed = (err: unknown): string =>
  `Sent, but its receipt could not be read; the next cycle re-checks its volumes: ${message(err)}`;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** viem's most specific line for `err`, or its message. */
const detail = (err: unknown): string =>
  err instanceof BaseError ? err.details || err.shortMessage : message(err);
