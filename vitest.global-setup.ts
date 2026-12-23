import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Some tests start the built programs as processes of their own, the way they
// are deployed. Building once here keeps those tests from running stale code,
// and from building at the same time as each other.
export default async function setup(): Promise<void> {
  await promisify(execFile)("pnpm", ["--silent", "build"], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
  });
}
