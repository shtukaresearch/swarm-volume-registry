import {
  ContractFunctionRevertedError,
  encodeErrorResult,
  type Hex,
} from "viem";
import { describe, expect, test } from "vitest";
import { triggerAbi } from "../src/keeper/abi.js";
import { describeRevert, isBare, notSent } from "../src/keeper/errors.js";

const revert = (data: Hex) =>
  new ContractFunctionRevertedError({ abi: triggerAbi, data, functionName: "trigger" });

const solidity = [
  { type: "error", name: "Error", inputs: [{ type: "string", name: "message" }] },
  { type: "error", name: "Panic", inputs: [{ type: "uint256", name: "code" }] },
] as const;

describe("describeRevert", () => {
  // Every revert ADR-0007 lists for `trigger` reads as what it means.
  test("a PostageStamp error says what it means", () => {
    const data = encodeErrorResult({ abi: triggerAbi, errorName: "InsufficientBalance" });
    expect(describeRevert(revert(data))).toBe(
      "PostageStamp's minimum validity is above the registry's graceBlocks, so every top-up fails until it is lowered",
    );
  });

  test("a require reason says what it means", () => {
    const data = encodeErrorResult({ abi: solidity, errorName: "Error", args: ["BZZ_APPROVE_FAIL"] });
    expect(describeRevert(revert(data))).toBe(
      "the registry could not approve BZZ to PostageStamp: a registry fault",
    );
  });

  test("a panic is a fault, with its kind", () => {
    const data = encodeErrorResult({ abi: solidity, errorName: "Panic", args: [0x11n] });
    expect(describeRevert(revert(data))).toMatch(/^the contract panicked \(.*overflow.*\): a fault$/);
  });

  test("an unknown reason is named, not dropped", () => {
    const data = encodeErrorResult({ abi: solidity, errorName: "Error", args: ["SOMETHING_NEW"] });
    expect(describeRevert(revert(data))).toBe(
      "the contract reverted with SOMETHING_NEW, which the keeper does not recognise",
    );
  });

  test("an undecodable error is named by its selector", () => {
    expect(describeRevert(revert("0xdeadbeef"))).toContain("0xdeadbeef");
  });
});

describe("isBare", () => {
  test("a revert with no data is bare, one with data is not", () => {
    expect(isBare(revert("0x"))).toBe(true);
    expect(isBare(revert(encodeErrorResult({ abi: triggerAbi, errorName: "BatchExpired" })))).toBe(
      false,
    );
  });
});

describe("notSent", () => {
  test("an estimate that fails for another reason says so", () => {
    expect(notSent(new Error("socket hang up"))).toBe(
      "Not sent: estimating its gas failed: socket hang up",
    );
  });
});
