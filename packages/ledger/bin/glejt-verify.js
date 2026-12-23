#!/usr/bin/env node
import process from "node:process";

// The program itself is compiled into dist. This file is what gets linked as
// the `glejt-verify` command, so that the link can be made before anything is built.
try {
  await import("../dist/bin.js");
} catch (error) {
  const missing = error instanceof Error && error.message.includes("dist/bin.js");
  if (!missing) throw error;
  process.stderr.write(
    "glejt-verify has not been built yet. Run `pnpm build` in the repository first.\n",
  );
  process.exitCode = 2;
}
