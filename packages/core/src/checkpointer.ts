import {
  ledgerOrigin,
  signCheckpoint,
  type CheckpointSink,
  type NoteSigner,
  type PublishedCheckpoint,
} from "@glejt/ledger";
import type { Store } from "./store.js";

export interface CheckpointerOptions {
  readonly store: Store;
  /** Holds the private key that signs checkpoints. */
  readonly signer: NoteSigner;
  /**
   * Name of this installation's ledgers, e.g. `ledger.example.com/glejt`.
   * Each tenant's ledger is named `<origin>/<tenant id>`.
   */
  readonly origin: string;
  /** Places outside the system that receive a copy of every checkpoint. */
  readonly sinks?: readonly CheckpointSink[];
  /** Sign a checkpoint once this many entries are waiting. Defaults to 100. */
  readonly everyEntries?: number;
  /** Sign a checkpoint at most this long after an entry was written. Defaults to 10 seconds. */
  readonly maxDelayMs?: number;
  /**
   * Called when a checkpoint could not be signed, stored or delivered in the
   * background. Defaults to a Node.js process warning.
   */
  readonly onError?: (error: Error) => void;
}

/**
 * Signs the state of each tenant's ledger and hands copies to the sinks.
 *
 * Entries written since the last checkpoint are not yet protected by a
 * signature, so a checkpoint follows every `everyEntries` entries or
 * `maxDelayMs` after the first unsigned entry, whichever comes first.
 */
export class Checkpointer {
  readonly #store: Store;
  readonly #signer: NoteSigner;
  readonly #origin: string;
  readonly #sinks: readonly CheckpointSink[];
  readonly #everyEntries: number;
  readonly #maxDelayMs: number;
  readonly #onError: (error: Error) => void;
  /** Tenants with entries that may not be covered by a checkpoint yet. */
  readonly #pending = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: CheckpointerOptions) {
    // Fails early on an origin that could not be turned into a ledger name.
    ledgerOrigin(options.origin, "tenant");
    this.#store = options.store;
    this.#signer = options.signer;
    this.#origin = options.origin;
    this.#sinks = options.sinks ?? [];
    this.#everyEntries = options.everyEntries ?? 100;
    this.#maxDelayMs = options.maxDelayMs ?? 10_000;
    this.#onError =
      options.onError ??
      ((error) => {
        process.emitWarning(error.message, "GlejtCheckpointWarning");
      });
    if (!(this.#everyEntries >= 1) || !(this.#maxDelayMs >= 0)) {
      throw new TypeError("everyEntries must be at least 1 and maxDelayMs must not be negative");
    }
  }

  /**
   * Signs a checkpoint for the tenant's ledger as it is now and delivers it.
   * Returns undefined when the newest checkpoint already covers everything.
   * Throws if signing or storing fails; a sink that fails is reported to `onError`.
   */
  async checkpoint(tenantId: string): Promise<PublishedCheckpoint | undefined> {
    const head = await this.#store.getLedgerHead(tenantId);
    if (head.size === 0 || head.size === head.checkpointedSize) {
      this.#pending.delete(tenantId);
      return undefined;
    }

    const origin = ledgerOrigin(this.#origin, tenantId);
    const { size, rootHash } = head;
    const note = await signCheckpoint({ origin, size, rootHash }, this.#signer);
    await this.#store.saveCheckpoint(tenantId, { size, rootHash, note });
    this.#pending.delete(tenantId);

    // A later checkpoint covers everything an earlier one did, so a delivery
    // that fails here loses nothing once the next one gets through.
    const published: PublishedCheckpoint = { schema_version: 1, origin, size, note };
    await Promise.all(
      this.#sinks.map(async (sink) => {
        try {
          await sink.publish(published);
        } catch (error) {
          this.#onError(
            new Error(`Checkpoint ${String(size)} was not delivered to ${sink.name}`, {
              cause: error,
            }),
          );
        }
      }),
    );
    return published;
  }

  /**
   * Tells the checkpointer that the tenant's ledger has grown. It signs a
   * checkpoint now if enough entries are waiting, and otherwise makes sure
   * one follows within `maxDelayMs`. Never throws: failures go to `onError`.
   */
  async notify(tenantId: string): Promise<void> {
    if (this.#closed) return;
    try {
      const head = await this.#store.getLedgerHead(tenantId);
      if (head.size - head.checkpointedSize >= this.#everyEntries) {
        await this.checkpoint(tenantId);
      } else if (head.size > head.checkpointedSize) {
        this.#pending.add(tenantId);
        this.#schedule();
      }
    } catch (error) {
      this.#pending.add(tenantId);
      this.#schedule();
      this.#report(tenantId, error);
    }
  }

  /** Signs checkpoints for every tenant that has entries waiting. Never throws. */
  async flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await Promise.all(
      [...this.#pending].map(async (tenantId) => {
        try {
          await this.checkpoint(tenantId);
        } catch (error) {
          this.#report(tenantId, error);
        }
      }),
    );
    if (this.#pending.size > 0 && !this.#closed) this.#schedule();
  }

  /** Signs what is waiting and stops the background timer. Call before the process exits. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.flush();
  }

  #schedule(): void {
    if (this.#timer !== undefined || this.#closed) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, this.#maxDelayMs);
    // A waiting checkpoint must not keep the process alive; close() signs it instead.
    this.#timer.unref();
  }

  #report(tenantId: string, error: unknown): void {
    this.#onError(
      new Error(`No checkpoint could be made for tenant ${tenantId}`, { cause: error }),
    );
  }
}

export function createCheckpointer(options: CheckpointerOptions): Checkpointer {
  return new Checkpointer(options);
}
