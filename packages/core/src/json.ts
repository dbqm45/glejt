import { canonicalize, type JsonValue } from "@glejt/ledger";

/**
 * Converts a value to plain JSON data, or throws a `TypeError` if it has no
 * exact JSON form.
 *
 * Object members set to `undefined` are dropped, as `JSON.stringify` does:
 * `{ a: undefined }` and `{}` are the same JSON document. Everything else that
 * JSON cannot represent is rejected, so what gets hashed and stored is always
 * what the caller passed.
 */
export function toJsonValue(value: unknown): JsonValue {
  const json = stripUndefinedMembers(value);
  canonicalize(json as JsonValue);
  return json as JsonValue;
}

function stripUndefinedMembers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefinedMembers);
  if (!isPlainObject(value)) return value;

  // Object.fromEntries defines own properties, so a "__proto__" key stays data.
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .map(([key, member]) => [key, stripUndefinedMembers(member)]),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
