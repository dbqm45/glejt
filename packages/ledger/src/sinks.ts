import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** A signed checkpoint as handed to a place outside the system. */
export type PublishedCheckpoint = {
  readonly schema_version: 1;
  readonly origin: string;
  readonly size: number;
  /** The signed checkpoint itself. This is the only part a verifier trusts. */
  readonly note: string;
};

/**
 * Somewhere outside the system that keeps copies of checkpoints.
 *
 * An outside copy is what protects against someone who can rewrite the whole
 * ledger and sign it again: the copy still shows what was signed before.
 */
export interface CheckpointSink {
  readonly name: string;
  publish(checkpoint: PublishedCheckpoint): Promise<void>;
}

/** Appends each checkpoint as one line of JSON to a file. */
export class FileCheckpointSink implements CheckpointSink {
  readonly name: string;
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
    this.name = `file:${path}`;
  }

  async publish(checkpoint: PublishedCheckpoint): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    await appendFile(this.#path, `${JSON.stringify(checkpoint)}\n`, "utf8");
  }
}

export interface WebhookSinkOptions {
  /** Extra request headers, e.g. for authentication. */
  readonly headers?: Readonly<Record<string, string>>;
  /** How long to wait for the receiver. Defaults to 10 seconds. */
  readonly timeoutMs?: number;
  /** Replacement for the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
}

/** Sends each checkpoint as a JSON `POST` request to a URL. */
export class WebhookCheckpointSink implements CheckpointSink {
  readonly name: string;
  readonly #url: URL;
  readonly #options: WebhookSinkOptions;

  constructor(url: string | URL, options: WebhookSinkOptions = {}) {
    this.#url = new URL(url);
    if (this.#url.protocol !== "https:" && this.#url.protocol !== "http:") {
      throw new TypeError("A webhook URL must use http or https");
    }
    this.#options = options;
    // Credentials and query strings can hold secrets, so they stay out of the name.
    this.name = `webhook:${this.#url.origin}${this.#url.pathname}`;
  }

  async publish(checkpoint: PublishedCheckpoint): Promise<void> {
    const send = this.#options.fetch ?? fetch;
    const response = await send(this.#url, {
      method: "POST",
      headers: { ...this.#options.headers, "content-type": "application/json" },
      body: JSON.stringify(checkpoint),
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
      redirect: "error",
    });
    if (!response.ok) {
      throw new Error(`The webhook answered with status ${String(response.status)}`);
    }
  }
}

/**
 * Reads the checkpoints out of a file written by `FileCheckpointSink`.
 * Returns the signed notes; their signatures are checked by `verifyLedger`.
 */
export function parseCheckpointFile(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`Line ${String(index + 1)} of the checkpoint file is not JSON`);
      }
      const note =
        parsed !== null && typeof parsed === "object" ? (parsed as { note?: unknown }).note : null;
      if (typeof note !== "string") {
        throw new Error(`Line ${String(index + 1)} of the checkpoint file holds no checkpoint`);
      }
      return note;
    });
}
