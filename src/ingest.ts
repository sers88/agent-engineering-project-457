import type { SdkEvent } from "./types.ts";
import { isRecord, sha256, toPosixPath } from "./util.ts";

export type Incident = {
  key: string;
  route: string;
  type: string;
  message: string;
  events: SdkEvent[];
};

export type RejectedLine = {
  line: number;
  error: string;
};

export type IngestResult = {
  incidents: Incident[];
  rejected: RejectedLine[];
};

type SelectedException = {
  type: string;
  message: string;
  frames: Array<{
    filename?: string;
    function?: string;
    lineno?: number;
    in_app?: boolean;
  }>;
};

function selectException(event: SdkEvent): SelectedException {
  const values = event.exception?.values;
  const value = Array.isArray(values) && values.length > 0 ? values[values.length - 1] : undefined;
  const frames = value?.stacktrace?.frames;
  return {
    type: typeof value?.type === "string" && value.type ? value.type : "Error",
    message: typeof value?.value === "string" ? value.value : "",
    frames: Array.isArray(frames) ? frames : [],
  };
}

export function relativeToSrc(filename: string | undefined): string {
  if (!filename) return "";
  const normalized = toPosixPath(filename);
  const marker = "/src/";
  const index = normalized.lastIndexOf(marker);
  if (index >= 0) return normalized.slice(index + marker.length);
  if (normalized.startsWith("src/")) return normalized.slice(4);
  const parts = normalized.split("/");
  const srcIndex = parts.lastIndexOf("src");
  if (srcIndex >= 0 && srcIndex < parts.length - 1) return parts.slice(srcIndex + 1).join("/");
  return normalized.replace(/^\/+/, "");
}

export function eventLocation(event: SdkEvent): { frame: SelectedException["frames"][number]; relativePath: string; functionName: string } {
  const exception = selectException(event);
  const inApp = exception.frames.filter((frame) => frame.in_app === true);
  const pool = inApp.length > 0 ? inApp : exception.frames;
  const frame = pool.length > 0 ? pool[pool.length - 1] : {};
  return {
    frame,
    relativePath: relativeToSrc(frame.filename),
    functionName: typeof frame.function === "string" && frame.function ? frame.function : "?",
  };
}

export function incidentKeyForEvent(event: SdkEvent): string {
  const route = typeof event.tags?.route === "string" ? event.tags.route : "";
  const exception = selectException(event);
  const location = eventLocation(event);
  return sha256(JSON.stringify([route, exception.type, location.relativePath, location.functionName])).slice(0, 24);
}

function validateEvent(value: unknown): value is SdkEvent {
  if (!isRecord(value)) return false;
  if (typeof value.event_id !== "string" || !value.event_id) return false;
  if (typeof value.release !== "string") return false;
  if (!isRecord(value.tags)) return false;
  if (!isRecord(value.exception)) return false;
  if (!Array.isArray(value.exception.values) || value.exception.values.length === 0) return false;
  return true;
}

export function ingestEvents(eventsJsonl: unknown, filtersInput?: unknown): IngestResult {
  const filters = isRecord(filtersInput) ? filtersInput : {};
  const runId = typeof filters.runId === "string" && filters.runId ? filters.runId : undefined;
  const release = typeof filters.release === "string" && filters.release ? filters.release : undefined;
  const text = typeof eventsJsonl === "string" ? eventsJsonl : "";
  const incidents = new Map<string, Incident>();
  const rejected: RejectedLine[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index];
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      rejected.push({
        line: lineNumber,
        error: error instanceof Error ? error.message : "Invalid JSON",
      });
      continue;
    }
    if (!validateEvent(parsed)) {
      rejected.push({ line: lineNumber, error: "Invalid SDK event" });
      continue;
    }
    const event = parsed;
    if (seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    if (runId !== undefined && event.tags?.run_id !== runId) continue;
    if (release !== undefined && event.release !== release) continue;
    const key = incidentKeyForEvent(event);
    const exception = selectException(event);
    const route = typeof event.tags?.route === "string" ? event.tags.route : "";
    const existing = incidents.get(key);
    if (existing) {
      existing.events.push(event);
    } else {
      incidents.set(key, {
        key,
        route,
        type: exception.type,
        message: exception.message,
        events: [event],
      });
    }
  }
  return { incidents: [...incidents.values()], rejected };
}
