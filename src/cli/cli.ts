#!/usr/bin/env bun
import { main } from "./commands.ts";

/** `pan ls | head`: the reader went away, which is not an error. */
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") {
    throw error;
  }
  process.exit(0);
});

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`pan: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
