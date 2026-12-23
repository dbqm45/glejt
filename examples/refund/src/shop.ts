import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// The shop's own systems: where orders are kept and money is paid out. In a
// real company this is the payment provider and the order database. Here it
// is one small web server that answers only to callers who know its key.

export interface Order {
  readonly orderId: string;
  readonly shop: string;
  readonly customerId: string;
  readonly item: string;
  readonly paid: number;
}

export interface Refund {
  readonly refundId: string;
  readonly shop: string;
  readonly orderId: string;
  readonly amount: number;
}

const ORDERS: readonly Order[] = [
  { orderId: "1001", shop: "shop_north", customerId: "cus_anna", item: "headphones", paid: 240 },
  { orderId: "1002", shop: "shop_north", customerId: "cus_anna", item: "laptop", paid: 1800 },
  { orderId: "1003", shop: "shop_north", customerId: "cus_bartek", item: "monitor", paid: 650 },
  {
    orderId: "1004",
    shop: "shop_north",
    customerId: "cus_bartek",
    item: "home cinema",
    paid: 7200,
  },
  { orderId: "2001", shop: "shop_south", customerId: "cus_zofia", item: "camera", paid: 900 },
  // Customer numbers are only unique within a shop: this is another Anna.
  { orderId: "2002", shop: "shop_south", customerId: "cus_anna", item: "tripod", paid: 300 },
];

export interface RunningShop {
  readonly url: string;
  /** Every refund that was really paid out. */
  readonly refunds: readonly Refund[];
  /** How many requests were turned away for not knowing the key. */
  readonly turnedAway: number;
  close(): Promise<void>;
}

export async function startShop(options: { apiKey: string; port?: number }): Promise<RunningShop> {
  const refunds: Refund[] = [];
  const byKey = new Map<string, Refund>();
  let turnedAway = 0;
  const refunded = (orderId: string) =>
    refunds.filter((refund) => refund.orderId === orderId).reduce((sum, r) => sum + r.amount, 0);

  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (text += chunk));
    request.on("end", () => {
      if (request.headers.authorization !== `Bearer ${options.apiKey}`) {
        turnedAway += 1;
        send(401, { error: "This system answers only to callers that hold its key" });
        return;
      }
      const [, shop, kind, orderId] =
        /^\/shops\/([^/]+)\/(orders|refunds)(?:\/([^/]+))?$/.exec(request.url ?? "") ?? [];

      if (request.method === "GET" && kind === "orders") {
        const order = ORDERS.find((item) => item.shop === shop && item.orderId === orderId);
        if (order === undefined) send(404, { error: "No such order" });
        else send(200, { ...order, refunded: refunded(order.orderId) });
        return;
      }

      if (request.method === "POST" && kind === "refunds" && shop !== undefined) {
        // The same key means the same refund: it is answered again, not paid again.
        const key = String(request.headers["idempotency-key"] ?? "");
        const earlier = byKey.get(key);
        if (earlier !== undefined) {
          send(200, earlier);
          return;
        }
        const wanted = JSON.parse(text) as { orderId: string; amount: number };
        const order = ORDERS.find((item) => item.shop === shop && item.orderId === wanted.orderId);
        if (order === undefined || wanted.amount > order.paid - refunded(order.orderId)) {
          send(422, { error: "That refund is not possible" });
          return;
        }
        const refund: Refund = {
          refundId: `re_${String(refunds.length + 1).padStart(4, "0")}`,
          shop,
          orderId: order.orderId,
          amount: wanted.amount,
        };
        refunds.push(refund);
        if (key !== "") byKey.set(key, refund);
        send(200, refund);
        return;
      }
      send(404, { error: "Nothing here" });
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    refunds,
    get turnedAway() {
      return turnedAway;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

/** How Glejt talks to the shop's systems. Whoever holds this holds the key. */
export interface ShopApi {
  getOrder(shop: string, orderId: string): Promise<(Order & { refunded: number }) | undefined>;
  refund(
    shop: string,
    refund: { orderId: string; amount: number },
    idempotencyKey: string,
  ): Promise<Refund>;
}

const seg = encodeURIComponent;

export function shopApi(options: { url: string; apiKey: string }): ShopApi {
  const call = async (path: string, post?: { idempotencyKey: string; body: unknown }) => {
    const response = await fetch(`${options.url}/shops/${path}`, {
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
        ...(post !== undefined && { "idempotency-key": post.idempotencyKey }),
      },
      ...(post !== undefined && { method: "POST", body: JSON.stringify(post.body) }),
    });
    if (response.status === 404) return undefined;
    // The message says what went wrong but never quotes the request, which carries the key.
    if (!response.ok) throw new Error(`The shop's system answered ${String(response.status)}`);
    return response.json();
  };
  return {
    getOrder: async (shop, orderId) =>
      (await call(`${seg(shop)}/orders/${seg(orderId)}`)) as
        (Order & { refunded: number }) | undefined,
    refund: async (shop, refund, idempotencyKey) =>
      (await call(`${seg(shop)}/refunds`, { idempotencyKey, body: refund })) as Refund,
  };
}
