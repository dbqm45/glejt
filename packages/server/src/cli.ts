import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createApp, logToStderr } from "./app.js";
import type { ServerConfig } from "./config.js";
import { listen } from "./http.js";
import { VERSION } from "./version.js";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile: (path: string) => Promise<string>;
  readonly writeFile: (path: string, text: string) => Promise<void>;
  readonly fetch: (request: Request) => Promise<Response>;
  /** Loads the default export of a configuration file. */
  readonly loadConfig: (path: string) => Promise<unknown>;
  /** Resolves when the process is asked to stop. */
  readonly untilStopped: () => Promise<void>;
}

const USAGE = `Usage: glejt <command> [options]

Glejt stands between an AI agent and operations that change something.
The agent asks; Glejt checks the rules, asks a person where the rules say
so, carries the operation out and keeps evidence of it.

Commands:
  serve --config <file>          Run the server that agents connect to.
  approvals list                 Show the requests waiting for your decision.
  approvals approve <id> --digest <digest>
                                 Approve one request. The digest names the exact
                                 request you looked at; "approvals list" shows it.
  approvals reject <id> [--reason <text>]
                                 Reject one request. It will not be carried out.
  reconcile <id> --succeeded --output <json>
  reconcile <id> --failed [--message <text>]
                                 Record what really happened to an operation
                                 whose outcome is unknown, after checking.
  ledger export [--out <file>]   Save the record of everything that was asked for,
                                 decided and done, so that it can be checked
                                 elsewhere with glejt-verify.

Options for serve:
  --config <file>     The configuration: a JavaScript module whose default
                      export comes from defineConfig().
  --host <host>       Address to listen on. Overrides the configuration.
  --port <port>       Port to listen on. Overrides the configuration.

Options for the other commands:
  --url <url>         Where the server is. Default: $GLEJT_URL, then
                      http://127.0.0.1:8787.
  --token-file <path> File holding your token. Default: the token in $GLEJT_TOKEN.
  --json              Print the server's answer as JSON.

  -h, --help          Show this help.
  --version           Show the version.

Exit status: 0 done as asked, 1 not done (the answer says why), 2 the command could not run.
`;

const defaultIo: CliIo = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  env: process.env,
  readFile: (path) => readFile(path, "utf8"),
  writeFile: (path, text) => writeFile(path, text),
  fetch: (request) => fetch(request),
  loadConfig: async (path) => {
    const module = (await import(pathToFileURL(resolve(path)).href)) as { default?: unknown };
    return module.default;
  },
  untilStopped: () =>
    new Promise<void>((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    }),
};

class UsageError extends Error {}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Runs the `glejt` command and returns the process exit status. */
export async function runCli(
  argv: readonly string[],
  overrides: Partial<CliIo> = {},
): Promise<number> {
  const io: CliIo = { ...defaultIo, ...overrides };
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        config: { type: "string" },
        host: { type: "string" },
        port: { type: "string" },
        url: { type: "string" },
        "token-file": { type: "string" },
        digest: { type: "string" },
        reason: { type: "string" },
        succeeded: { type: "boolean", default: false },
        failed: { type: "boolean", default: false },
        output: { type: "string" },
        out: { type: "string" },
        message: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", default: false },
      },
    });
    if (values.help) {
      io.stdout(USAGE);
      return 0;
    }
    if (values.version) {
      io.stdout(`${VERSION}\n`);
      return 0;
    }

    const [command, ...rest] = positionals;
    if (command === "serve") {
      if (rest.length > 0) throw new UsageError(`Unexpected argument: ${String(rest[0])}`);
      return await serve(io, values);
    }

    const api = new Api(io, values.url, await tokenOf(io, values["token-file"]), values.json);
    if (command === "approvals") {
      const [action, executionId, ...extra] = rest;
      if (extra.length > 0) throw new UsageError(`Unexpected argument: ${String(extra[0])}`);
      if (action === "list" && executionId === undefined) return await list(api, io);
      if (action === "approve" && executionId !== undefined) {
        if (values.digest === undefined) {
          throw new UsageError(
            'approve needs --digest: the digest shown by "glejt approvals list" for the request you mean',
          );
        }
        return await api.decide(`/v1/approvals/${encodeURIComponent(executionId)}/approve`, {
          action_digest: values.digest,
        });
      }
      if (action === "reject" && executionId !== undefined) {
        return await api.decide(`/v1/approvals/${encodeURIComponent(executionId)}/reject`, {
          ...(values.reason !== undefined && { reason: values.reason }),
        });
      }
      throw new UsageError("Use: approvals list | approvals approve <id> | approvals reject <id>");
    }
    if (command === "reconcile") {
      const [executionId, ...extra] = rest;
      if (executionId === undefined || extra.length > 0 || values.succeeded === values.failed) {
        throw new UsageError("Use: reconcile <id> --succeeded --output <json> | --failed");
      }
      let result: Record<string, unknown>;
      if (values.succeeded) {
        if (values.output === undefined) throw new UsageError("--succeeded needs --output <json>");
        try {
          result = { status: "succeeded", output: JSON.parse(values.output) as unknown };
        } catch {
          throw new UsageError("--output is not valid JSON");
        }
      } else {
        result = {
          status: "failed",
          ...(values.message !== undefined && { message: values.message }),
        };
      }
      return await api.decide(`/v1/executions/${encodeURIComponent(executionId)}/reconcile`, {
        result,
      });
    }
    if (command === "ledger") {
      if (rest.length !== 1 || rest[0] !== "export") throw new UsageError("Use: ledger export");
      const { body } = await api.call("/v1/ledger");
      const text = `${JSON.stringify(body, null, 2)}\n`;
      if (values.out === undefined) {
        io.stdout(text);
        return 0;
      }
      await io.writeFile(values.out, text);
      const entries = Array.isArray(body.entries) ? body.entries.length : 0;
      io.stdout(
        `Saved ${String(entries)} ledger ${entries === 1 ? "entry" : "entries"} to ${values.out}.\n` +
          `Anyone with the ledger's public key can now check it, without access to this server:\n` +
          `  glejt-verify ${values.out} --key <public key>\n`,
      );
      return 0;
    }
    throw new UsageError(
      command === undefined ? "No command given" : `Unknown command: ${command}`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const usage = error instanceof UsageError || isParseArgsError(error);
    io.stderr(`glejt: ${message}\n${usage ? 'Run "glejt --help" for how to use it.\n' : ""}`);
    return 2;
  }
}

async function serve(
  io: CliIo,
  values: { config?: string | undefined; host?: string | undefined; port?: string | undefined },
): Promise<number> {
  if (values.config === undefined) throw new UsageError("serve needs --config <file>");
  const config = (await io.loadConfig(values.config)) as ServerConfig | undefined;
  if (config === undefined) {
    throw new Error(`${values.config} has no default export; export defineConfig({...}) from it`);
  }
  let port = config.listen?.port ?? 8787;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new UsageError("--port must be a port number");
    }
  }
  const host = values.host ?? config.listen?.host ?? "127.0.0.1";
  const log = config.log ?? logToStderr;

  const app = createApp(config);
  await app.start();
  const listening = await listen(app.fetch, { host, port }).catch(async (error: unknown) => {
    await app.close();
    throw new Error(
      `Could not listen on ${host}:${String(port)} (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  });
  log({
    level: "info",
    message: "Glejt is listening",
    host,
    port: listening.port,
    capabilities: app.kernel.listCapabilities().map((capability) => capability.name),
  });
  if (!LOCAL_HOSTS.has(host)) {
    log({
      level: "warn",
      message:
        "Listening beyond this machine without TLS: put a proxy that terminates TLS in front, or tokens travel in the clear",
    });
  }

  await io.untilStopped();
  log({ level: "info", message: "Glejt is stopping" });
  await listening.close();
  await app.close();
  return 0;
}

async function tokenOf(io: CliIo, file: string | undefined): Promise<string> {
  // There is deliberately no --token option: command lines show up in process lists.
  const token = file !== undefined ? await io.readFile(file) : io.env["GLEJT_TOKEN"];
  if (token === undefined || token.trim().length === 0) {
    throw new UsageError("No token: set GLEJT_TOKEN or pass --token-file <path>");
  }
  return token.trim();
}

class Api {
  readonly #io: CliIo;
  readonly #base: string;
  readonly #token: string;
  readonly json: boolean;

  constructor(io: CliIo, url: string | undefined, token: string, json: boolean) {
    this.#io = io;
    this.#base = (url ?? io.env["GLEJT_URL"] ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
    let address: URL;
    try {
      address = new URL(this.#base);
    } catch {
      throw new UsageError(`${this.#base} is not a URL`);
    }
    if (address.protocol !== "https:" && !LOCAL_HOSTS.has(address.hostname)) {
      // The token is what lets someone approve. It does not go out unencrypted.
      throw new UsageError(
        `${this.#base} is not https: your token would cross the network unencrypted`,
      );
    }
    this.#token = token;
    this.json = json;
  }

  async call(path: string, body?: unknown): Promise<{ status: number; body: Wire }> {
    let response: Response;
    try {
      response = await this.#io.fetch(
        new Request(`${this.#base}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${this.#token}`,
            ...(body !== undefined && { "content-type": "application/json" }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      );
    } catch (error) {
      throw new Error(
        `Could not reach the server at ${this.#base} (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error(
        `The server at ${this.#base} did not answer with JSON; is it a Glejt server?`,
      );
    }
    const wire = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Wire;
    // An answer about an execution has a status, even when it reports a failure.
    // One without a status is the server declining the request itself.
    if (wire.status === undefined && (!response.ok || wire.error !== undefined)) {
      const hint =
        response.status === 401
          ? " Check that the token is current and was issued for approving, not for an agent."
          : "";
      throw new Error(`${wire.error?.message ?? "The server refused the request"}.${hint}`);
    }
    return { status: response.status, body: wire };
  }

  /** Sends a decision and reports what came of it. */
  async decide(path: string, body: unknown): Promise<number> {
    const answer = await this.call(path, body);
    const done =
      (path.endsWith("/reject") && answer.body.status === "rejected") ||
      (path.endsWith("/approve") && answer.body.status === "succeeded") ||
      (path.endsWith("/reconcile") &&
        (answer.body.status === "succeeded" || answer.body.status === "failed"));
    this.#io.stdout(
      this.json ? `${JSON.stringify(answer.body, null, 2)}\n` : describeDecision(path, answer.body),
    );
    return done ? 0 : 1;
  }
}

interface Wire {
  readonly status?: string;
  readonly execution_id?: string;
  readonly output?: unknown;
  readonly reason?: { readonly code?: string; readonly message?: string };
  readonly error?: { readonly code?: string; readonly message?: string };
  readonly approvals?: readonly Pending[];
  readonly entries?: unknown;
}

interface Pending {
  readonly execution_id: string;
  readonly capability: { readonly name: string; readonly version: string };
  readonly input: unknown;
  readonly requested_by: string;
  readonly agent: { readonly id: string; readonly version: string };
  readonly action_digest: string;
  readonly requested_at: string;
  readonly expires_at: string;
}

async function list(api: Api, io: CliIo): Promise<number> {
  const { body } = await api.call("/v1/approvals");
  const approvals = body.approvals ?? [];
  if (api.json) {
    io.stdout(`${JSON.stringify(approvals, null, 2)}\n`);
    return 0;
  }
  if (approvals.length === 0) {
    io.stdout("Nothing is waiting for your decision.\n");
    return 0;
  }
  const lines = [
    approvals.length === 1
      ? "1 request is waiting for your decision."
      : `${String(approvals.length)} requests are waiting for your decision.`,
  ];
  for (const [index, item] of approvals.entries()) {
    lines.push(
      "",
      `Request ${String(index + 1)}`,
      `  What:        ${item.capability.name} (version ${item.capability.version})`,
      `  Details:     ${JSON.stringify(item.input)}`,
      `  Asked by:    ${item.requested_by}, through the agent ${item.agent.id} (${item.agent.version})`,
      `  Asked at:    ${item.requested_at}`,
      `  Expires at:  ${item.expires_at}`,
      `  To approve:  glejt approvals approve ${item.execution_id} --digest ${item.action_digest}`,
      `  To reject:   glejt approvals reject ${item.execution_id}`,
    );
  }
  io.stdout(`${lines.join("\n")}\n`);
  return 0;
}

function describeDecision(path: string, body: Wire): string {
  const why = (info: Wire["reason"]) =>
    info === undefined ? "" : `\nReason: ${info.message ?? ""} (${info.code ?? "unknown"})`;
  const id = body.execution_id ?? "<id>";

  if (path.endsWith("/reject")) {
    return body.status === "rejected"
      ? "Rejected. The operation will not be carried out.\n"
      : `Not rejected.${why(body.reason)}\n`;
  }
  if (path.endsWith("/reconcile")) {
    if (body.status === "succeeded") return "Recorded: the operation took effect.\n";
    if (body.status === "failed") {
      return "Recorded: the operation did not take effect. It can be asked for again.\n";
    }
    return `Not recorded.${why(body.reason)}\n`;
  }
  switch (body.status) {
    case "succeeded":
      return `Approved. The operation was carried out.\nResult: ${JSON.stringify(body.output)}\n`;
    case "denied":
      return `Approved, but the operation was NOT carried out: it is no longer allowed.${why(body.reason)}\n`;
    case "expired":
      return "Too late: the request expired before it was approved. Nothing was carried out.\n";
    case "failed":
      return `Approved, but the operation failed. Nothing was changed.${why(body.error)}\n`;
    case "outcome_unknown":
      return (
        `Approved, but it is NOT KNOWN whether the operation took effect.${why(body.error)}\n` +
        `Check the system it acts on, then record what happened:\n` +
        `  glejt reconcile ${id} --succeeded --output <json>\n` +
        `  glejt reconcile ${id} --failed\n`
      );
    default:
      return `Not approved.${why(body.reason)}\n`;
  }
}

function isParseArgsError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("ERR_PARSE_ARGS")
  );
}
