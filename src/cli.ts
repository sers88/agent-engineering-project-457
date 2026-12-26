#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { handleCheckBody } from "./server.ts";

function usage(): string {
  return [
    "Usage: node src/cli.ts INPUT.json [--operation run|investigate|tools|ingest|publish_issue]",
    "       [--phase investigate|repair|ci] [--dry-run]",
    "",
    "INPUT.json is either a full operation body (with operation) or a run input",
    "(examples/run-input.json). The result is printed to stdout as JSON.",
  ].join("\n");
}

function parseArgs(argv: string[]): {
  inputPath: string;
  operation?: string;
  phase?: string;
  dryRun: boolean;
} {
  let inputPath = "";
  let operation: string | undefined;
  let phase: string | undefined;
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--operation" || arg === "-o") {
      operation = argv[index + 1];
      index += 1;
    } else if (arg === "--phase") {
      phase = argv[index + 1];
      index += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      inputPath = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { inputPath, operation, phase, dryRun };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.inputPath) {
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  const rawText = await readFile(args.inputPath, "utf8");
  const raw = JSON.parse(rawText) as unknown;
  let payload: Record<string, unknown>;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const operation =
      args.operation ?? (typeof record.operation === "string" ? record.operation : "run");
    if (operation === "ingest" && typeof record.events === "string") {
      payload = { ...record, operation };
    } else if (operation === "run") {
      const input =
        record.operation === "run" && record.input && typeof record.input === "object"
          ? (record.input as Record<string, unknown>)
          : record;
      const adjusted = args.phase || args.dryRun ? { ...input } : input;
      if (args.phase) adjusted.phase = args.phase;
      if (args.dryRun) adjusted.dryRun = true;
      payload = { operation: "run", input: adjusted };
    } else {
      payload = { ...record, operation };
    }
  } else {
    throw new Error("Input JSON must be an object");
  }
  const result = await handleCheckBody(JSON.stringify(payload));
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
