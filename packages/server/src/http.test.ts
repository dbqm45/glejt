import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listen, type Listening } from "./http.js";

let server: Listening | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function serve(handler: (request: Request) => Promise<Response> | Response) {
  server = await listen((request) => Promise.resolve(handler(request)), {
    host: "127.0.0.1",
    port: 0,
  });
  return `http://127.0.0.1:${String(server.port)}`;
}

describe("the network side", () => {
  it("hands the request over whole and sends the answer back whole", async () => {
    const seen: { method: string; path: string; type: string | null; body: string }[] = [];
    const base = await serve(async (request) => {
      const url = new URL(request.url);
      seen.push({
        method: request.method,
        path: url.pathname + url.search,
        type: request.headers.get("content-type"),
        body: await request.text(),
      });
      return Response.json({ ok: true }, { status: 201, headers: { "x-glejt": "yes" } });
    });

    const response = await fetch(`${base}/v1/thing?x=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"a":"ż"}',
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("x-glejt")).toBe("yes");
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(seen).toEqual([
      { method: "POST", path: "/v1/thing?x=1", type: "application/json", body: '{"a":"ż"}' },
    ]);
  });

  it("passes a streamed answer on as it comes", async () => {
    const base = await serve(() => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("event: one\n\n"));
          controller.enqueue(encoder.encode("event: two\n\n"));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });

    const response = await fetch(base);

    expect(response.headers.get("content-type")).toBe("text/event-stream");
    await expect(response.text()).resolves.toBe("event: one\n\nevent: two\n\n");
  });

  it("answers without a body when there is none", async () => {
    const base = await serve(() => new Response(null, { status: 204 }));

    const response = await fetch(base);

    expect(response.status).toBe(204);
    await expect(response.text()).resolves.toBe("");
  });

  it("stops reading a body that is too large, and never hands it over", async () => {
    let handled = 0;
    const base = await serve(() => {
      handled += 1;
      return new Response("ok");
    });

    const status = await new Promise<number>((resolve, reject) => {
      const outgoing = httpRequest(`${base}/mcp`, { method: "POST" }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      outgoing.on("error", reject);
      outgoing.end(Buffer.alloc(1_100_000, "x"));
    });

    expect(status).toBe(413);
    expect(handled).toBe(0);
  });

  it("answers a request it cannot make sense of, and keeps running", async () => {
    const base = await serve(() => new Response("ok"));
    const port = Number(new URL(base).port);

    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write("GET / HTTP/1.1\r\nHost: a b\r\n\r\n");
      });
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => (text += chunk));
      socket.on("close", () => {
        resolve(text);
      });
      socket.on("error", reject);
    });

    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    await expect(fetch(base).then((response) => response.text())).resolves.toBe("ok");
  });

  it("survives a handler that fails halfway through its answer", async () => {
    let calls = 0;
    const base = await serve(() => {
      calls += 1;
      if (calls > 1) return new Response("ok");
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
          controller.error(new Error("broke"));
        },
      });
      return new Response(body);
    });

    await expect(fetch(base).then((response) => response.text())).rejects.toThrow();

    await expect(fetch(base).then((response) => response.text())).resolves.toBe("ok");
  });

  it("tells the handler when the client has gone away", async () => {
    let aborted: (() => void) | undefined;
    const gone = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    const base = await serve(
      (request) =>
        new Promise<Response>(() => {
          request.signal.addEventListener("abort", () => aborted?.());
        }),
    );
    const controller = new AbortController();

    const pending = fetch(base, { signal: controller.signal }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await pending;

    await expect(gone).resolves.toBeUndefined();
  });

  it("stops accepting connections once closed", async () => {
    const base = await serve(() => new Response("ok"));
    await fetch(base);

    await server?.close();
    server = undefined;

    await expect(fetch(base)).rejects.toThrow();
  });
});
