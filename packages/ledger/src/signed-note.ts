import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

/**
 * Signed notes as specified by C2SP (c2sp.org/signed-note), limited to
 * Ed25519 signatures (signature type 0x01).
 *
 * A note is text followed by a blank line and one or more signature lines:
 *
 *     <text>
 *
 *     — <key name> <base64(key id || signature)>
 */

/** Thrown when a note is malformed or carries no valid signature from the expected key. */
export class NoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoteError";
  }
}

export interface NoteSignature {
  readonly keyName: string;
  /** The 32-bit identifier of the key that made the signature. */
  readonly keyId: number;
  readonly signature: Uint8Array;
}

export interface Note {
  /** The signed text, including its final newline. */
  readonly text: string;
  readonly signatures: readonly NoteSignature[];
}

/** Signs messages with a private key that may live outside this process. */
export interface NoteSigner {
  /** The 32-byte Ed25519 public key. */
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

/** A public key together with the name it signs under. */
export interface NoteVerifier {
  readonly keyName: string;
  /** The 32-byte Ed25519 public key. */
  readonly publicKey: Uint8Array;
}

const ED25519 = 0x01;
const PUBLIC_KEY_LENGTH = 32;
const SIGNATURE_LENGTH = 64;
const MAX_SIGNATURES = 64;
const SIGNATURE_PREFIX = "\u2014 ";
// Newline is the only control character a note may contain.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CONTROL = /[\u0000-\u0009\u000b-\u001f]/;

/** Signs a text and returns the complete note. The text must end with a newline. */
export async function signNote(text: string, keyName: string, signer: NoteSigner): Promise<string> {
  assertText(text);
  assertKeyName(keyName);
  assertPublicKey(signer.publicKey);

  const signature = await signer.sign(Buffer.from(text, "utf8"));
  if (signature.length !== SIGNATURE_LENGTH) {
    throw new NoteError(`An Ed25519 signature must be ${String(SIGNATURE_LENGTH)} bytes`);
  }
  const id = Buffer.alloc(4);
  id.writeUInt32BE(ed25519KeyId(keyName, signer.publicKey));
  const encoded = Buffer.concat([id, signature]).toString("base64");
  return `${text}\n${SIGNATURE_PREFIX}${keyName} ${encoded}\n`;
}

/** Splits a note into its text and signatures without checking any signature. */
export function parseNote(note: string): Note {
  if (typeof note !== "string" || !note.isWellFormed() || FORBIDDEN_CONTROL.test(note)) {
    throw new NoteError("A note must be text without control characters");
  }
  const separator = note.lastIndexOf("\n\n");
  if (separator === -1 || !note.endsWith("\n")) {
    throw new NoteError("A note must be text, a blank line, then signature lines");
  }
  const text = note.slice(0, separator + 1);
  const lines = note.slice(separator + 2, -1).split("\n");
  if (text.length === 0 || note.length === separator + 2) {
    throw new NoteError("A note must be text, a blank line, then signature lines");
  }
  if (lines.length > MAX_SIGNATURES) {
    throw new NoteError(`A note may carry at most ${String(MAX_SIGNATURES)} signatures`);
  }

  const signatures = lines.map(parseSignatureLine);
  const seen = new Set(signatures.map((item) => `${item.keyName} ${String(item.keyId)}`));
  if (seen.size !== signatures.length) {
    throw new NoteError("A note must not carry two signatures from the same key");
  }
  return { text, signatures };
}

/**
 * Checks that a note is signed by the given key and returns its parts.
 *
 * Signatures by other keys are ignored. The note is rejected if the given key
 * did not sign it, or if a signature claiming to be from that key is wrong.
 */
export function verifyNote(note: string, verifier: NoteVerifier): Note {
  assertPublicKey(verifier.publicKey);
  const parsed = parseNote(note);
  const keyId = ed25519KeyId(verifier.keyName, verifier.publicKey);
  const ours = parsed.signatures.filter(
    (item) => item.keyName === verifier.keyName && item.keyId === keyId,
  );
  if (ours.length === 0) {
    throw new NoteError(`The note is not signed by ${verifier.keyName}`);
  }

  const key = publicKeyObject(verifier.publicKey);
  const message = Buffer.from(parsed.text, "utf8");
  for (const { signature } of ours) {
    if (signature.length !== SIGNATURE_LENGTH || !verify(null, message, key, signature)) {
      throw new NoteError(`The signature by ${verifier.keyName} is not valid`);
    }
  }
  return parsed;
}

/** The key ID for an Ed25519 key: the first four bytes of SHA-256(name || "\n" || 0x01 || key). */
export function ed25519KeyId(keyName: string, publicKey: Uint8Array): number {
  return createHash("sha256")
    .update(keyName, "utf8")
    .update(Uint8Array.of(0x0a, ED25519))
    .update(publicKey)
    .digest()
    .readUInt32BE(0);
}

/** Encodes a public key as a verifier key: `<name>+<hex key id>+<base64(0x01 || key)>`. */
export function formatVerifierKey(keyName: string, publicKey: Uint8Array): string {
  assertKeyName(keyName);
  assertPublicKey(publicKey);
  const id = ed25519KeyId(keyName, publicKey).toString(16).padStart(8, "0");
  const material = Buffer.concat([Uint8Array.of(ED25519), publicKey]).toString("base64");
  return `${keyName}+${id}+${material}`;
}

/** Decodes a verifier key. Only Ed25519 keys are accepted. */
export function parseVerifierKey(verifierKey: string): NoteVerifier {
  const parts = verifierKey.split("+");
  const [keyName, id] = parts;
  // The base64 part may itself contain "+", so it is everything after the second one.
  const encoded = parts.slice(2).join("+");
  if (keyName === undefined || id === undefined || encoded.length === 0) {
    throw new NoteError("A verifier key must look like <name>+<key id>+<base64 key>");
  }
  assertKeyName(keyName);
  const material = decodeBase64(encoded);
  if (material.length !== PUBLIC_KEY_LENGTH + 1 || material[0] !== ED25519) {
    throw new NoteError("Only Ed25519 verifier keys are supported");
  }
  const publicKey = material.subarray(1);
  if (id !== ed25519KeyId(keyName, publicKey).toString(16).padStart(8, "0")) {
    throw new NoteError("The key id in the verifier key does not match its name and key");
  }
  return { keyName, publicKey };
}

/** Creates a signer from an Ed25519 private key, given as PEM (PKCS #8) text or a key object. */
export function createEd25519Signer(privateKey: string | KeyObject): NoteSigner {
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
    throw new TypeError("An Ed25519 private key is required");
  }
  const jwk = createPublicKey(key).export({ format: "jwk" });
  if (jwk.x === undefined) throw new TypeError("An Ed25519 private key is required");
  const publicKey = Buffer.from(jwk.x, "base64url");
  return { publicKey, sign: (message) => sign(null, message, key) };
}

/** Generates a new Ed25519 key pair. Keep the private key secret; hand the public key to verifiers. */
export function generateEd25519KeyPair(): {
  /** PKCS #8 private key in PEM form. */
  readonly privateKeyPem: string;
  /** The 32-byte public key, base64-encoded. */
  readonly publicKey: string;
} {
  const pair = generateKeyPairSync("ed25519");
  const jwk = pair.publicKey.export({ format: "jwk" });
  return {
    privateKeyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: Buffer.from(jwk.x ?? "", "base64url").toString("base64"),
  };
}

/** Decodes canonical, padded base64. Anything else is rejected. */
export function decodeBase64(text: string): Buffer {
  const bytes = Buffer.from(text, "base64");
  if (text.length === 0 || bytes.toString("base64") !== text) {
    throw new NoteError("Invalid base64");
  }
  return bytes;
}

function parseSignatureLine(line: string): NoteSignature {
  const parts = line.startsWith(SIGNATURE_PREFIX)
    ? line.slice(SIGNATURE_PREFIX.length).split(" ")
    : [];
  const [keyName, encoded] = parts;
  if (parts.length !== 2 || keyName === undefined || encoded === undefined) {
    throw new NoteError("Malformed signature line");
  }
  assertKeyName(keyName);
  const bytes = decodeBase64(encoded);
  if (bytes.length <= 4) throw new NoteError("Malformed signature line");
  return { keyName, keyId: bytes.readUInt32BE(0), signature: bytes.subarray(4) };
}

function assertText(text: string): void {
  if (!text.isWellFormed() || FORBIDDEN_CONTROL.test(text) || !text.endsWith("\n")) {
    throw new NoteError("Note text must end with a newline and contain no control characters");
  }
}

function assertKeyName(keyName: string): void {
  if (keyName.length === 0 || /[\s+]/u.test(keyName) || FORBIDDEN_CONTROL.test(keyName)) {
    throw new NoteError("A key name must be non-empty and contain no spaces or plus signs");
  }
}

function assertPublicKey(publicKey: Uint8Array): void {
  if (publicKey.length !== PUBLIC_KEY_LENGTH) {
    throw new NoteError(`An Ed25519 public key must be ${String(PUBLIC_KEY_LENGTH)} bytes`);
  }
}

function publicKeyObject(publicKey: Uint8Array): KeyObject {
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey).toString("base64url") },
    format: "jwk",
  });
}
