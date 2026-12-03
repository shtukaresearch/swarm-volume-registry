import { BaseError, ContractFunctionRevertedError } from "viem";

/**
 * Every way a batch fails, as one short line for the alert.
 *
 * Per ADR-0007 a `trigger` batch reverts only on out of gas, a paused
 * PostageStamp or BZZ token, or a bug. Each known revert is named here by its
 * error name or `require` reason. Anything else is named as unknown.
 */
const REVERTS: Record<string, string> = {
  "Pausable: paused": "PostageStamp is paused",
  "ERC20Pausable: token transfer while paused": "BZZ token is paused",
  BZZ_TRANSFER_FAIL: "BZZ pull failed despite precheck (bug)",
  BZZ_APPROVE_FAIL: "BZZ approve to PostageStamp failed (bug)",
  BatchDoesNotExist: "PostageStamp: batch does not exist (bug)",
  BatchExpired: "PostageStamp: batch expired (bug)",
  BatchTooSmall: "PostageStamp: batch too small (bug)",
  InsufficientBalance: "PostageStamp minimum validity exceeds graceBlocks",
  TransferFailed: "PostageStamp could not take BZZ (bug)",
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
  if (name === "Panic") return `panic: ${revert.reason} (bug)`;
  const key = name && name !== "Error" ? name : revert.reason;
  if (key && REVERTS[key]) return REVERTS[key];
  return `unknown revert ${key ?? revert.signature ?? revert.raw}`;
}

/** Reasons a mined batch reverted, as its replays found them. */
export const reverted = {
  because: (revert: ContractFunctionRevertedError) => `Reverted: ${describeRevert(revert)}`,
  outOfGas: (limit: bigint) => `Out of gas at its ${fmt(limit)} limit`,
  bare: () => "Reverted with no reason (not out of gas)",
  notReproduced: (block: bigint) => `Reverted; replay at block ${block} succeeds`,
  unexplained: (err: unknown) => `Reverted; replay failed: ${detail(err)}`,
};

/** Why a batch's gas estimate failed, so the batch was not sent. */
export function notSent(err: unknown): string {
  const revert = revertOf(err);
  if (revert && !isBare(revert)) return `Not sent, would revert: ${describeRevert(revert)}`;
  const text = detail(err);
  if (/gas required exceeds|out of gas/i.test(text)) {
    return "Not sent: over the 16,777,216 transaction gas cap";
  }
  return revert ? "Not sent, would revert with no reason" : `Not sent: gas estimate failed: ${text}`;
}

/**
 * A send that failed, or a sent transaction whose receipt could not be read.
 * Both keep viem's whole text: the log is where it is debugged, and the
 * report trims it for the alert.
 */
export const sendFailed = (err: unknown): string => `Not sent: node refused: ${message(err)}`;

export const unconfirmed = (err: unknown): string => `Receipt unreadable: ${message(err)}`;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** viem's most specific line for `err`, or its message. */
const detail = (err: unknown): string =>
  err instanceof BaseError ? err.details || err.shortMessage : message(err);
