import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface Listening {
  readonly host: string;
  readonly port: number;
  /** Stops accepting connections and waits for requests in flight to finish. */
  close(): Promise<void>;
}

/** Largest request body accepted, in bytes. Nothing Glejt is sent comes close. */
const MAX_BODY_BYTES = 1_048_576;

/**
 * Puts a request-to-response function on a TCP port. There is no TLS here:
 * anything reachable from beyond this machine belongs behind a proxy that
 * terminates it.
 */
export async function listen(
  fetch: (request: Request) => Promise<Response>,
  options: { readonly host: string; readonly port: number },
): Promise<Listening> {
  const server = createServer((req, res) => {
    void answer(fetch, req, res);
  });
  // A request that never finishes arriving must not hold a connection for ever.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  return {
    host: options.host,
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
        server.closeIdleConnections();
      }),
  };
}

async function answer(
  fetch: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const body = await readBody(req);
    if (body === undefined) {
      send(res, 413, { error: { code: "too_large", message: "The request body is too large" } });
      return;
    }

    // The client going away cancels the work being done for it.
    const gone = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) gone.abort();
    });

    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
    }
    const method = req.method ?? "GET";
    const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
      method,
      headers,
      signal: gone.signal,
      ...(method !== "GET" && method !== "HEAD" && body.length > 0 && { body }),
    });

    const response = await fetch(request);
    res.statusCode = response.status;
    response.headers.forEach((value, name) => {
      res.appendHeader(name, value);
    });
    if (response.body === null) {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(response.body), res);
  } catch {
    if (res.headersSent) res.destroy();
    else
      send(res, 400, { error: { code: "invalid_request", message: "The request is malformed" } });
  }
}

/** Reads the whole body, or returns undefined once it grows past the limit. */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return undefined;
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(body));
}
