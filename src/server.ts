import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { ingestEvents } from "./ingest.ts";
import { createBaseModelHandle, newPassBudget } from "./model.ts";
import { publishIssueOperation } from "./github.ts";
import { runOperation } from "./run.ts";
import { incidentKeyForEvent } from "./ingest.ts";
import { toolsOperation, toolsHash } from "./tools.ts";
import { normalizeConfig, type SdkEvent, type StageResult } from "./types.ts";
import { DomainError, cleanupWorkspace, createWorkspace } from "./workspace.ts";
import { isRecord } from "./util.ts";
import { runStage } from "./loop.ts";
import { grade, type ProbeResult } from "./evals/grade.ts";
import { calibrate, judge } from "./evals/judge.ts";
import { suiteOperation } from "./evals/suite.ts";
import { compareOperation } from "./evals/compare.ts";

const INPUT_LIMIT_BYTES = 4 * 1024 * 1024;

async function investigateOperation(body: Record<string, unknown>): Promise<StageResult> {
  const event = isRecord(body.event) ? (body.event as unknown as SdkEvent) : ({} as SdkEvent);
  const config = normalizeConfig(body.config);
  const workspace = await createWorkspace(body.repository, event);
  if (workspace.sourceRefMismatch) {
    await cleanupWorkspace(workspace);
    throw new DomainError("SOURCE_REF_MISMATCH");
  }
  let close: (() => Promise<void>) | null = null;
  try {
    const incidentKey = incidentKeyForEvent(event);
    const modelHandle = await createBaseModelHandle(body.model);
    close = modelHandle.close;
    return await runStage({
      stage: "investigate",
      workspace,
      event,
      config,
      incidentKey,
      baseModel: modelHandle,
      passBudget: newPassBudget(config.maxModelCalls),
    });
  } finally {
    if (close) {
      try {
        await close();
      } catch {
        // Ignore provider shutdown failures.
      }
    }
    await cleanupWorkspace(workspace);
  }
}

async function dispatch(parsed: Record<string, unknown>): Promise<unknown> {
  const operation = typeof parsed.operation === "string" ? parsed.operation : "";
  switch (operation) {
    case "ingest":
      return ingestEvents(parsed.events, parsed.filters);
    case "tools":
      return toolsOperation(parsed);
    case "investigate":
      return investigateOperation(parsed);
    case "publish_issue":
      return publishIssueOperation(parsed);
    case "run":
      return runOperation(parsed.input);
    case "grade":
      return grade(parsed.run, parsed.label, isRecord(parsed.probe) ? (parsed.probe as ProbeResult) : undefined);
    case "judge":
      return judge(parsed);
    case "calibrate":
      return calibrate(parsed);
    case "suite":
      return suiteOperation(parsed);
    case "compare":
      return compareOperation(parsed);
    default:
      return { error: "UNKNOWN_OPERATION" };
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.headersSent) return;
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", Buffer.byteLength(body, "utf8"));
  response.end(body);
}

async function readBody(request: IncomingMessage): Promise<{ tooLarge: boolean; text: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  await new Promise<void>((resolve, reject) => {
    request.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > INPUT_LIMIT_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => resolve());
    request.on("error", (error) => reject(error));
  });
  if (tooLarge) return { tooLarge: true, text: "" };
  return { tooLarge: false, text: Buffer.concat(chunks).toString("utf8") };
}

export async function handleCheckBody(text: string): Promise<unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {
    return { error: "INVALID_JSON" };
  }
  if (!isRecord(parsed)) return { error: "UNKNOWN_OPERATION" };
  try {
    return await dispatch(parsed);
  } catch (error) {
    if (error instanceof DomainError) return { error: error.code };
    return { error: "INTERNAL_ERROR" };
  }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { ok: true, toolsHash: toolsHash() });
      return;
    }
    if (request.method === "POST" && url.pathname === "/check") {
      const body = await readBody(request);
      if (body.tooLarge) {
        sendJson(response, 200, { error: "INPUT_LIMIT" });
        return;
      }
      const result = await handleCheckBody(body.text);
      sendJson(response, 200, result);
      return;
    }
    sendJson(response, 404, { error: "NOT_FOUND" });
  } catch {
    sendJson(response, 200, { error: "INTERNAL_ERROR" });
  }
});

const host = process.env.HOST && process.env.HOST.trim() ? process.env.HOST.trim() : "0.0.0.0";
const portValue = Number.parseInt(process.env.PORT || "8080", 10);
const port = Number.isFinite(portValue) && portValue > 0 ? portValue : 8080;

const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (entryUrl && import.meta.url === entryUrl) {
  server.listen(port, host, () => {
    console.log(`incident-agent listening on http://${host}:${port}`);
  });

  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    server.close(() => process.exit(0));
  });
}
