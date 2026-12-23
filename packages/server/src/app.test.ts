import { MemoryStore, type Store } from "@glejt/core";
import { createEd25519Signer, generateEd25519KeyPair, verifyLedger } from "@glejt/ledger";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { STATUS_TOOL } from "./mcp.js";
import { resultOf, world } from "./testing/world.js";

const refund = (amount: number) => ({
  name: "refund_create",
  arguments: { orderId: "ord_1", amount },
});

/** A store behind a process that is killed right after the operation ran, before it wrote that down. */
function killedAfterActing(store: Store): Store {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === "transition") {
        const transition: Store["transition"] = (request, evidence) =>
          request.from === "executing"
            ? Promise.reject(new Error("the process was killed"))
            : target.transition(request, evidence);
        return transition;
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

describe("housekeeping", () => {
  it("closes requests nobody approved in time", async () => {
    const context = await world();
    context.shops.approvalWindowMs = 1;
    const client = await context.agent();
    const waiting = resultOf(await client.callTool(refund(300)));
    await sleep(10);

    await context.app.maintain();

    const status = resultOf(
      await client.callTool({
        name: STATUS_TOOL,
        arguments: { execution_id: waiting["execution_id"] },
      }),
    );
    expect(status).toMatchObject({ status: "expired" });
    expect(context.logs.at(-1)).toMatchObject({ message: "Housekeeping", expired: 1 });
    expect(context.shops.refunds).toEqual([]);
  });

  it("finishes at start what an earlier process left half done, without acting twice", async () => {
    const data = new MemoryStore();
    const dying = await world({ store: killedAfterActing(data) });
    const client = await dying.agent();
    const lost = resultOf(await client.callTool(refund(50)));
    expect(lost).toMatchObject({ isError: true, status: "unavailable" });
    expect(dying.shops.refunds).toHaveLength(1);

    const restarted = await dying.redeployed({ store: data, maintenance: { soleInstance: true } });
    await restarted.app.start();

    expect(restarted.logs.at(-1)).toMatchObject({ message: "Housekeeping", retried: 1 });
    // The payment system saw the same idempotency key again and did not pay twice.
    expect(restarted.shops.refunds).toHaveLength(1);
    const again = resultOf(await (await restarted.agent()).callTool(refund(50)));
    expect(again).toMatchObject({ status: "succeeded", replayed: true });
    await restarted.app.close();
  });

  it("says nothing when there was nothing to do", async () => {
    const context = await world();
    const before = context.logs.length;

    await context.app.maintain();

    expect(context.logs).toHaveLength(before);
  });
});

describe("the ledger of a running server", () => {
  it("is signed and verifies, including what was refused", async () => {
    const signer = createEd25519Signer(generateEd25519KeyPair().privateKeyPem);
    const context = await world({ ledger: { signer, origin: "glejt.test/shops" } });
    const client = await context.agent();
    await client.callTool(refund(50));
    await client.callTool(refund(9_999));
    await client.callTool(refund(300));

    // Stopping signs whatever is still unsigned.
    await context.app.close();

    const exported = await context.store.exportLedger("shop_1");
    const report = verifyLedger(JSON.parse(JSON.stringify(exported)), {
      publicKey: signer.publicKey,
    });
    expect(report).toMatchObject({
      ok: true,
      origin: "glejt.test/shops/shop_1",
      entries: 8,
      coveredEntries: 8,
    });
  });

  it("runs the shutdown hook once the server has stopped", async () => {
    const order: string[] = [];
    const context = await world({
      onClose: () => {
        order.push("closed");
      },
    });

    await context.app.close();

    expect(order).toEqual(["closed"]);
  });
});
