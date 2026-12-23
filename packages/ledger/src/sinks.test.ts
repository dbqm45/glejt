import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileCheckpointSink,
  parseCheckpointFile,
  WebhookCheckpointSink,
  type PublishedCheckpoint,
} from "./sinks.js";

const first: PublishedCheckpoint = {
  schema_version: 1,
  origin: "ledger.example.com/glejt/shop_1",
  size: 2,
  note: "ledger.example.com/glejt/shop_1\n2\nAAAA\n\n\u2014 k AAAAAAAA\n",
};
const second: PublishedCheckpoint = {
  ...first,
  size: 5,
  note: first.note.replace("\n2\n", "\n5\n"),
};

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

describe("file sink", () => {
  it("appends one line per checkpoint and creates missing folders", async () => {
    const directory = await mkdtemp(join(tmpdir(), "glejt-sink-"));
    directories.push(directory);
    const path = join(directory, "nested", "checkpoints.jsonl");
    const sink = new FileCheckpointSink(path);

    await sink.publish(first);
    await sink.publish(second);

    const text = await readFile(path, "utf8");
    expect(text.split("\n")).toHaveLength(3);
    expect(parseCheckpointFile(text)).toEqual([first.note, second.note]);
    expect(sink.name).toBe(`file:${path}`);
  });
});

describe("checkpoint file", () => {
  it("skips blank lines", () => {
    const text = `\n${JSON.stringify(first)}\n\n${JSON.stringify(second)}\n\n`;

    expect(parseCheckpointFile(text)).toEqual([first.note, second.note]);
    expect(parseCheckpointFile("")).toEqual([]);
  });

  it("says which line is wrong", () => {
    expect(() => parseCheckpointFile(`${JSON.stringify(first)}\nnot json\n`)).toThrow(
      "Line 2 of the checkpoint file is not JSON",
    );
    expect(() => parseCheckpointFile('{"size":1}\n')).toThrow(
      "Line 1 of the checkpoint file holds no checkpoint",
    );
    expect(() => parseCheckpointFile("null\n")).toThrow("Line 1");
  });
});

describe("webhook sink", () => {
  function recorder(status = 200) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const send: typeof fetch = (input, init) => {
      calls.push({ url: input instanceof Request ? input.url : input.toString(), init });
      return Promise.resolve(new Response(null, { status }));
    };
    return { calls, send };
  }

  it("posts the checkpoint as JSON with the given headers", async () => {
    const { calls, send } = recorder();
    const sink = new WebhookCheckpointSink("https://audit.example.com/checkpoints", {
      headers: { authorization: "Bearer token" },
      fetch: send,
    });

    await sink.publish(first);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://audit.example.com/checkpoints");
    expect(calls[0]?.init).toMatchObject({
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      redirect: "error",
    });
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual(first);
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("fails when the receiver does not accept the checkpoint", async () => {
    const { send } = recorder(503);
    const sink = new WebhookCheckpointSink("https://audit.example.com/checkpoints", {
      fetch: send,
    });

    await expect(sink.publish(first)).rejects.toThrow("The webhook answered with status 503");
  });

  it("gives up when the receiver does not answer in time", async () => {
    const send: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      });
    const sink = new WebhookCheckpointSink("https://audit.example.com/x", {
      fetch: send,
      timeoutMs: 10,
    });

    await expect(sink.publish(first)).rejects.toThrow();
  });

  it("keeps credentials and query strings out of its name", () => {
    const sink = new WebhookCheckpointSink("https://user:secret@audit.example.com/hook?token=abc");

    expect(sink.name).toBe("webhook:https://audit.example.com/hook");
  });

  it("accepts only http and https addresses", () => {
    expect(() => new WebhookCheckpointSink("file:///etc/passwd")).toThrow("http or https");
    expect(() => new WebhookCheckpointSink("not a url")).toThrow(TypeError);
  });
});
