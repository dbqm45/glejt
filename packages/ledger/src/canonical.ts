import { createHash } from "node:crypto";

/** A value that can be represented in JSON without loss. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;

/** A JSON object: string keys mapped to JSON values. */
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/**
 * Serializes a JSON value to its canonical form as defined by RFC 8785 (JCS).
 *
 * Two values that are equal as JSON always produce the same string, whatever
 * the order of their object keys. That makes the output safe to hash and sign.
 *
 * The input must be plain JSON data. Anything JSON cannot represent exactly
 * (`undefined`, non-finite numbers, class instances, cycles, lone surrogates)
 * is rejected with a `TypeError` instead of being silently dropped or altered,
 * because a hash must never cover something other than what the caller passed.
 */
export function canonicalize(value: JsonValue): string {
  return serialize(value, "$", new Set());
}

/** Returns the lowercase hex SHA-256 digest of a string (as UTF-8) or of raw bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Returns the SHA-256 digest of the canonical form of a JSON value. */
export function hashCanonical(value: JsonValue): string {
  return sha256Hex(canonicalize(value));
}

function serialize(value: unknown, path: string, ancestors: Set<object>): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`Cannot canonicalize ${String(value)} at ${path}`);
      }
      return JSON.stringify(value);
    case "string":
      return serializeString(value, path);
    case "object":
      return serializeObject(value, path, ancestors);
    default:
      throw new TypeError(`Cannot canonicalize a value of type ${typeof value} at ${path}`);
  }
}

function serializeString(value: string, path: string): string {
  if (!value.isWellFormed()) {
    throw new TypeError(`Cannot canonicalize a string with a lone surrogate at ${path}`);
  }
  return JSON.stringify(value);
}

function serializeObject(value: object, path: string, ancestors: Set<object>): string {
  if (ancestors.has(value)) {
    throw new TypeError(`Cannot canonicalize a circular structure at ${path}`);
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) {
          throw new TypeError(`Cannot canonicalize a sparse array at ${path}[${String(index)}]`);
        }
        items.push(serialize(value[index], `${path}[${String(index)}]`, ancestors));
      }
      return `[${items.join(",")}]`;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`Cannot canonicalize a non-plain object at ${path}`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError(`Cannot canonicalize an object with symbol keys at ${path}`);
    }

    // The default sort compares UTF-16 code units, which is the order RFC 8785 requires.
    const members = Object.keys(value)
      .sort()
      .map((key) => {
        const memberPath = `${path}.${key}`;
        const member: unknown = (value as Record<string, unknown>)[key];
        return `${serializeString(key, memberPath)}:${serialize(member, memberPath, ancestors)}`;
      });
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
