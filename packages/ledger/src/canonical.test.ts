import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalize, hashCanonical, sha256Hex, type JsonValue } from "./canonical.js";

const jsonValue = fc.jsonValue() as fc.Arbitrary<JsonValue>;

describe("canonicalize", () => {
  it("matches the RFC 8785 serialization example", () => {
    const input = JSON.parse(`{
      "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
      "string": "\\u20ac$\\u000F\\u000aA'\\u0042\\u0022\\u005c\\\\\\"\\/",
      "literals": [null, true, false]
    }`) as JsonValue;

    expect(canonicalize(input)).toBe(
      String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`,
    );
  });

  it("sorts keys by UTF-16 code units, as in the RFC 8785 sorting example", () => {
    const input: JsonValue = {
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis",
    };

    // Built member by member: parsing the output back into an object would lose the
    // order, because JavaScript objects list integer-like keys such as "1" first.
    const expected = [
      ["\r", "Carriage Return"],
      ["1", "One"],
      ["\u0080", "Control"],
      ["\u00f6", "Latin Small Letter O With Diaeresis"],
      ["\u20ac", "Euro Sign"],
      ["\ud83d\ude00", "Emoji: Grinning Face"],
      ["\ufb33", "Hebrew Letter Dalet With Dagesh"],
    ]
      .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
      .join(",");

    expect(canonicalize(input)).toBe(`{${expected}}`);
  });

  it("serializes negative zero as 0", () => {
    expect(canonicalize([-0, 0])).toBe("[0,0]");
  });

  it("accepts objects without a prototype", () => {
    const value = Object.assign(Object.create(null) as Record<string, JsonValue>, { b: 1, a: 2 });
    expect(canonicalize(value)).toBe('{"a":2,"b":1}');
  });

  it("treats __proto__ as an ordinary key", () => {
    const value = JSON.parse('{"__proto__":{"x":1},"a":2}') as JsonValue;
    expect(canonicalize(value)).toBe('{"__proto__":{"x":1},"a":2}');
  });

  it("allows the same object to appear twice when it is not a cycle", () => {
    const shared = { n: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"n":1},"b":{"n":1}}');
  });

  const notJson: [name: string, value: unknown][] = [
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["undefined", undefined],
    ["an undefined member", { a: undefined }],
    ["a bigint", 1n],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
    ["a class instance", new URL("https://example.com")],
    ["a sparse array", new Array<number>(3)],
    ["a lone surrogate in a value", "\ud83d"],
    ["a lone surrogate in a key", { "\ude00": 1 }],
    ["a symbol key", { [Symbol("s")]: 1 }],
  ];

  it.each(notJson)("rejects %s", (_name, value) => {
    expect(() => canonicalize(value as JsonValue)).toThrow(TypeError);
  });

  it("rejects circular structures", () => {
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    expect(() => canonicalize(cycle as JsonValue)).toThrow(/circular/);
  });

  it("reports where the invalid value is", () => {
    expect(() => canonicalize({ order: { items: [1, Number.NaN] } })).toThrow("$.order.items[1]");
  });

  it("does not depend on key insertion order", async () => {
    await fc.assert(
      fc.property(jsonValue, (value) => {
        expect(canonicalize(reverseKeys(value))).toBe(canonicalize(value));
      }),
    );
  });

  it("is stable when its own output is parsed and canonicalized again", async () => {
    await fc.assert(
      fc.property(jsonValue, (value) => {
        const canonical = canonicalize(value);
        expect(canonicalize(JSON.parse(canonical) as JsonValue)).toBe(canonical);
      }),
    );
  });

  it("describes the same JSON document as JSON.stringify", async () => {
    await fc.assert(
      fc.property(jsonValue, (value) => {
        expect(JSON.parse(canonicalize(value))).toEqual(JSON.parse(JSON.stringify(value)));
      }),
    );
  });
});

describe("sha256Hex", () => {
  it("matches the known digest of 'abc'", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("hashes strings as UTF-8", () => {
    expect(sha256Hex("zażółć")).toBe(sha256Hex(new TextEncoder().encode("zażółć")));
  });
});

describe("hashCanonical", () => {
  it("gives equal hashes for equal JSON with different key order", () => {
    expect(hashCanonical({ amount: 80, orderId: "A-1" })).toBe(
      hashCanonical({ orderId: "A-1", amount: 80 }),
    );
  });

  it("gives different hashes when any value changes", () => {
    expect(hashCanonical({ amount: 80, orderId: "A-1" })).not.toBe(
      hashCanonical({ amount: 81, orderId: "A-1" }),
    );
  });
});

function reverseKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== "object") return value;

  const reversed: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
  for (const key of Object.keys(value).reverse()) {
    reversed[key] = reverseKeys(value[key] as JsonValue);
  }
  return reversed;
}
