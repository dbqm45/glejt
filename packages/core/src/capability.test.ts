import { describe, expect, it } from "vitest";
import * as z from "zod";
import { defineCapability } from "./capability.js";

function valid() {
  return {
    name: "note.add",
    version: "1.0.0",
    risk: "low",
    input: z.object({ text: z.string() }),
    output: z.object({ id: z.string() }),
    permissions: ["note:write"],
    handler: () => Promise.resolve({ id: "n1" }),
  } as const;
}

describe("defineCapability", () => {
  it("accepts a complete contract and freezes it", () => {
    const capability = defineCapability(valid());

    expect(capability.name).toBe("note.add");
    expect(Object.isFrozen(capability)).toBe(true);
  });

  it.each(["", "Refund.Create", "refund create", "refund.", ".refund", "1refund", "refund-create"])(
    "rejects the name %j",
    (name) => {
      expect(() => defineCapability({ ...valid(), name })).toThrow(/Invalid capability name/);
    },
  );

  it.each(["1", "1.0", "v1.0.0", "1.0.0-beta", ""])("rejects the version %j", (version) => {
    expect(() => defineCapability({ ...valid(), version })).toThrow(/version must look like/);
  });

  it("rejects a contract that requires no permission", () => {
    expect(() => defineCapability({ ...valid(), permissions: [] })).toThrow(/permission/);
    expect(() => defineCapability({ ...valid(), permissions: [""] })).toThrow(/permission/);
  });

  it("requires an idempotency key for high-risk capabilities", () => {
    expect(() => defineCapability({ ...valid(), risk: "high" })).toThrow(/idempotencyKey/);
    expect(() =>
      defineCapability({ ...valid(), risk: "high", idempotencyKey: ({ input }) => input.text }),
    ).not.toThrow();
  });

  it("rejects a time limit that is not positive", () => {
    for (const timeoutMs of [0, -1, Number.NaN]) {
      expect(() => defineCapability({ ...valid(), limits: { timeoutMs } })).toThrow(/timeoutMs/);
    }
  });

  it("rejects two preconditions with the same name", () => {
    const check = { name: "same", check: () => ({ ok: true }) as const };
    expect(() => defineCapability({ ...valid(), preconditions: [check, check] })).toThrow(/unique/);
  });
});
