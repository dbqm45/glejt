import { describe, expect, it } from "vitest";
import { toJsonValue } from "./json.js";

describe("toJsonValue", () => {
  it("returns plain JSON data unchanged", () => {
    const value = { a: [1, "two", null, { b: true }] };
    expect(toJsonValue(value)).toStrictEqual(value);
  });

  it("drops object members set to undefined, at any depth", () => {
    expect(toJsonValue({ a: 1, b: undefined, c: [{ d: undefined, e: 2 }] })).toStrictEqual({
      a: 1,
      c: [{ e: 2 }],
    });
  });

  it("keeps a __proto__ key as data", () => {
    const input: unknown = JSON.parse('{"__proto__": {"admin": true}}');
    const result = toJsonValue(input) as Record<string, unknown>;

    expect(Object.keys(result)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["admin"]).toBeUndefined();
  });

  it.each<[name: string, value: unknown]>([
    ["undefined", undefined],
    ["an undefined array item", [1, undefined]],
    ["a Date", { at: new Date(0) }],
    ["a Map", new Map()],
    ["a bigint", { n: 1n }],
    ["NaN", { n: Number.NaN }],
    ["a function", { f: () => 1 }],
  ])("rejects %s", (_name, value) => {
    expect(() => toJsonValue(value)).toThrow(TypeError);
  });
});
