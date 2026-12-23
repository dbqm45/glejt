import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { generateEd25519KeyPair } from "@glejt/ledger";
import { loginSystem, type LoginSystem } from "./identity.js";

// What the example runs on: where its files are, and how the Glejt program
// is started as a process of its own.

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The `glejt` program, as built from this repository. */
export const GLEJT = here("../../../packages/server/bin/glejt.js");
/** The `glejt-verify` program, as built from this repository. */
export const GLEJT_VERIFY = here("../../../packages/ledger/bin/glejt-verify.js");
const CONFIG = here("../dist/glejt.config.js");

/** A directory under `examples/refund/.data`, which is never committed. */
export function dataDirectory(name: string): string {
  return here(`../.data/${name}`);
}

/** Makes sure the directory holds the keys the example needs, and opens the login system. */
export async function prepare(directory: string): Promise<LoginSystem> {
  await mkdir(directory, { recursive: true });
  try {
    await readFile(`${directory}/ledger-private-key.pem`, "utf8");
  } catch {
    // The private half signs the record and stays with Glejt. The public half
    // is what an auditor needs to check the record.
    const pair = generateEd25519KeyPair();
    await writeFile(`${directory}/ledger-private-key.pem`, pair.privateKeyPem, { mode: 0o600 });
    await writeFile(`${directory}/ledger-public-key.txt`, `${pair.publicKey}\n`);
  }
  return loginSystem(directory);
}

export interface RunningGlejt {
  readonly url: string;
  /** Everything Glejt has written to its log so far. */
  readonly log: () => string;
  /** Asks Glejt to stop and returns its exit status. */
  stop(): Promise<number | null>;
}

/** Starts Glejt as a separate process. It alone is handed the shop's key. */
export async function startGlejt(options: {
  directory: string;
  shopUrl: string;
  shopApiKey: string;
  /** 0 picks any free port. */
  port: number;
}): Promise<RunningGlejt> {
  const child = spawn(process.execPath, [GLEJT, "serve", "--config", CONFIG], {
    // Nothing is inherited from this process: Glejt gets exactly this.
    env: {
      PATH: process.env["PATH"],
      GLEJT_EXAMPLE_DATA: options.directory,
      GLEJT_PORT: String(options.port),
      SHOP_URL: options.shopUrl,
      SHOP_API_KEY: options.shopApiKey,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Glejt did not start in time. Its log:\n${log}`));
    }, 20_000);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      log += chunk;
      const port = /"message":"Glejt is listening".*?"port":(\d+)/.exec(log)?.[1];
      if (port !== undefined) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${port}`);
      }
    });
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error(`Glejt could not start. Did you run "pnpm build" first? Its log:\n${log}`));
    });
  });

  return {
    url,
    log: () => log,
    stop: () => {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

/** Runs one of the built programs and returns what it printed and its exit status. */
export function run(
  program: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [program, ...args],
      { env: { PATH: process.env["PATH"], ...env } },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 2;
        resolve({ code, output: `${stdout}${stderr}` });
      },
    );
  });
}
