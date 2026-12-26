import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  Config,
  Evidence,
  SdkEvent,
  ToolResult,
  TraceEntry,
} from "./types.ts";
import { INVESTIGATION_TOOLS, KNOWN_TOOLS, normalizeConfig } from "./types.ts";
import { cloneJson, hashJson, isRecord, sha256 } from "./util.ts";
import {
  DomainError,
  FILE_LIMIT_BYTES,
  LINE_RANGE_LIMIT,
  assertNoSymlink,
  assertReadablePath,
  assertWritablePath,
  changedFiles,
  cleanupWorkspace,
  createWorkspace,
  ensureDependencies,
  listReadableFiles,
  runChecks,
  type Workspace,
} from "./workspace.ts";
import { verifyApp } from "./verify.ts";

export const TOOL_DESCRIPTIONS: Record<string, string> = {
  read_event: "Read the selected incident SDK event.",
  list_files: "List readable application files.",
  read_file:
    "Read an allowed source file. path is relative to the application root from list_files, without a leading slash or /app/ prefix. from is a 1-based first line, to is an inclusive last line; to - from must be at most 79. Defaults: from=1, to=from+79. Example: path=src/search.ts, from=1, to=20.",
  write_file: "Write a complete file in an allowed writable directory.",
  run_checks: "Run application tests and linter in the working copy.",
  verify_app: "Start the application and verify controls and the incident route.",
};

export function toolsHash(): string {
  return hashJson(
    KNOWN_TOOLS.map((name) => ({
      name,
      description: TOOL_DESCRIPTIONS[name],
      parameters:
        name === "read_file"
          ? ["path", "from", "to"]
          : name === "write_file"
            ? ["path", "content"]
            : [],
    })),
  );
}

export type ToolRuntimeOptions = {
  workspace: Workspace;
  event: SdkEvent;
  config: Config;
  stage: "investigate" | "repair";
  evidence?: Evidence[];
  trace?: TraceEntry[];
};

export class ToolRuntime {
  workspace: Workspace;
  event: SdkEvent;
  config: Config;
  stage: "investigate" | "repair";
  evidence: Evidence[];
  trace: TraceEntry[];
  private toolTimeoutMs: number;

  constructor(options: ToolRuntimeOptions) {
    this.workspace = options.workspace;
    this.event = options.event;
    this.config = options.config;
    this.stage = options.stage;
    this.evidence = options.evidence ?? [];
    this.trace = options.trace ?? [];
    this.toolTimeoutMs = options.config.timeoutMs;
  }

  setToolTimeoutMs(timeoutMs: number): void {
    this.toolTimeoutMs = Math.max(1, timeoutMs);
  }

  availableToolNames(): string[] {
    return this.stage === "investigate"
      ? KNOWN_TOOLS.filter((name) => INVESTIGATION_TOOLS.has(name))
      : [...KNOWN_TOOLS];
  }

  private async executeInternal(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const allowed =
      this.stage === "investigate" ? INVESTIGATION_TOOLS.has(name) : (KNOWN_TOOLS as readonly string[]).includes(name);
    if (!allowed) return { ok: false, error: "TOOL_DENIED" };
    try {
      if (name === "read_event") {
        const event = cloneJson(this.event);
        const evidence: Evidence = {
          id: `event:${this.event.event_id}`,
          kind: "event",
          value: cloneJson(this.event),
        };
        return { ok: true, data: event, evidence: [evidence] };
      }
      if (name === "list_files") {
        return { ok: true, data: await listReadableFiles(this.workspace) };
      }
      if (name === "read_file") {
        const rawPath = args.path;
        const rawFrom = args.from;
        const rawTo = args.to;
        const from = rawFrom === undefined || rawFrom === null ? 1 : rawFrom;
        const to = rawTo === undefined || rawTo === null ? LINE_RANGE_LIMIT : rawTo;
        if (
          typeof from !== "number" ||
          typeof to !== "number" ||
          !Number.isInteger(from) ||
          !Number.isInteger(to) ||
          from < 1 ||
          to < from ||
          to - from >= LINE_RANGE_LIMIT
        ) {
          return { ok: false, error: "LINE_LIMIT" };
        }
        const relative = await assertReadablePath(this.workspace.root, rawPath);
        const absolute = path.join(this.workspace.root, relative);
        const buffer = await readFile(absolute);
        if (buffer.length > FILE_LIMIT_BYTES) return { ok: false, error: "FILE_LIMIT" };
        const allLines = buffer.toString("utf8").split(/\r?\n/);
        const lines = allLines.slice(from - 1, to);
        const data = { path: relative, from, lines };
        const digest = sha256(
          Buffer.concat([Buffer.from(`${relative}\0${from}-${to}\0`, "utf8"), buffer]),
        ).slice(0, 12);
        const evidence: Evidence = {
          id: `source:${relative}:${from}-${to}:${digest}`,
          kind: "source",
          value: cloneJson(data),
        };
        return { ok: true, data, evidence: [evidence] };
      }
      if (name === "write_file") {
        if (this.stage !== "repair") return { ok: false, error: "TOOL_DENIED" };
        const rawPath = args.path;
        const content = args.content;
        if (typeof content !== "string") return { ok: false, error: "PATH_DENIED" };
        const relative = await assertWritablePath(this.workspace.root, rawPath);
        if (Buffer.byteLength(content, "utf8") > FILE_LIMIT_BYTES) {
          return { ok: false, error: "FILE_LIMIT" };
        }
        const absolute = path.join(this.workspace.root, relative);
        await mkdir(path.dirname(absolute), { recursive: true });
        await assertNoSymlink(this.workspace.root, relative, true);
        await writeFile(absolute, content, "utf8");
        return { ok: true, data: { written: relative } };
      }
      if (name === "run_checks") {
        if (this.stage !== "repair") return { ok: false, error: "TOOL_DENIED" };
        const deps = await ensureDependencies(this.workspace, this.toolTimeoutMs);
        if (!deps.ok) {
          return { ok: false, error: "APPLICATION_SETUP_FAILED" };
        }
        const checks = await runChecks(this.workspace, this.toolTimeoutMs);
        return { ok: true, data: checks };
      }
      if (name === "verify_app") {
        if (this.stage !== "repair") return { ok: false, error: "TOOL_DENIED" };
        const route = typeof this.event.tags?.route === "string" ? this.event.tags.route : "";
        const verification = await verifyApp(this.workspace, {
          release: this.workspace.baseSha,
          route,
          timeoutMs: this.toolTimeoutMs,
        });
        const evidence: Evidence = {
          id: `verification:${verification.runId}`,
          kind: "verification",
          value: cloneJson(verification),
        };
        return { ok: true, data: verification, evidence: [evidence] };
      }
      return { ok: false, error: "TOOL_DENIED" };
    } catch (error) {
      if (error instanceof DomainError) return { ok: false, error: error.code };
      return { ok: false, error: "TOOL_DENIED" };
    }
  }

  async execute(rawCall: unknown): Promise<ToolResult> {
    const call = isRecord(rawCall) ? rawCall : {};
    const name = typeof call.name === "string" ? call.name : "";
    const args: Record<string, unknown> = isRecord(call.arguments) ? call.arguments : {};
    let result = await this.executeInternal(name, args);
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > this.config.outputBytes) {
      result = {
        ok: false,
        error: "OUTPUT_LIMIT: request a narrower range",
        truncated: true,
      };
    }
    this.trace.push({
      name,
      args: cloneJson(args),
      result: cloneJson(result),
    });
    if (result.ok && Array.isArray(result.evidence)) {
      for (const item of result.evidence) this.evidence.push(cloneJson(item));
    }
    return result;
  }
}

export async function toolsOperation(body: Record<string, unknown>) {
  const event = isRecord(body.event) ? (body.event as unknown as SdkEvent) : ({} as SdkEvent);
  const config = normalizeConfig(body.config);
  const workspace = await createWorkspace(body.repository, event);
  if (workspace.sourceRefMismatch) {
    await cleanupWorkspace(workspace);
    throw new DomainError("SOURCE_REF_MISMATCH");
  }
  try {
    const runtime = new ToolRuntime({
      workspace,
      event,
      config,
      stage: "repair",
    });
    const calls = Array.isArray(body.calls) ? body.calls : [];
    const results: ToolResult[] = [];
    for (const call of calls) {
      results.push(await runtime.execute(call));
    }
    const changed = await changedFiles(workspace);
    return {
      results,
      changedFiles: changed,
      baseSha: workspace.baseSha,
    };
  } finally {
    await cleanupWorkspace(workspace);
  }
}
