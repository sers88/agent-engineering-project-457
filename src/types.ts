export type JsonObject = Record<string, unknown>;

export type SdkEvent = {
  event_id: string;
  timestamp?: number | string;
  release: string;
  environment?: string;
  tags?: Record<string, string>;
  exception?: {
    values?: Array<{
      type?: string;
      value?: string;
      stacktrace?: {
        frames?: Array<{
          filename?: string;
          function?: string;
          lineno?: number;
          in_app?: boolean;
        }>;
      };
    }>;
  };
  breadcrumbs?: unknown[];
  [key: string]: unknown;
};

export type RepositoryInput =
  | { url: string; ref?: string }
  | { files: Record<string, string>; url?: string; ref?: string };

export type Evidence = {
  id: string;
  kind: string;
  value: unknown;
};

export type ReportFact = {
  claim: string;
  refs: string[];
};

export type ReportHypothesis = ReportFact & {
  check: string;
};

export type Report = {
  incidentKey: string;
  title: string;
  facts: ReportFact[];
  hypotheses: ReportHypothesis[];
  questions: unknown[];
  action: string;
  decision?: "repair" | "needs_context";
  [key: string]: unknown;
};

export type ModelCall = {
  id?: string;
  name: string;
  arguments?: unknown;
};

export type ModelReply = {
  calls?: ModelCall[];
  report?: unknown;
  inputTokens?: number | null;
  outputTokens?: number | null;
  [key: string]: unknown;
};

export type ModelConfig = {
  provider: string;
  id?: string;
  replies?: ModelReply[];
  baseUrl?: string;
  baseURL?: string;
  disableThinking?: boolean;
  temperature?: number;
  [key: string]: unknown;
};

export type Config = {
  maxTurns: number;
  maxToolCalls: number;
  maxModelCalls: number;
  timeoutMs: number;
  outputBytes: number;
  system?: string;
  instructionProfile?: "default" | "generic";
};

export type GithubConfig = {
  repository: string;
  base?: string;
  apiBase?: string;
  ciTimeoutMs?: number;
};

export type TraceEntry = {
  name: string;
  args: Record<string, unknown>;
  result: ToolResult;
};

export type ToolResult = {
  ok: boolean;
  data?: unknown;
  evidence?: Evidence[];
  error?: string;
  truncated?: boolean;
};

export type StageResult = {
  stop: string;
  report: Report | null;
  validationErrors: string[];
  evidence: Evidence[];
  trace: TraceEntry[];
  calls: number;
  turns: number;
  inputTokens: number | null;
  outputTokens: number | null;
  toolsHash: string;
  costUsd?: number | null;
};

export type VerificationCheck = {
  name: string;
  status: number;
  passed: boolean;
};

export type Verification = {
  passed: boolean;
  targetPassed: boolean;
  controlsPassed: boolean;
  release: string;
  runId: string;
  errors: number;
  successes: number;
  checks: VerificationCheck[];
};

export type RegressionResult = {
  failedOnBase: boolean;
  failedTests: number;
  runtimeErrors: number;
  output: string;
};

export type ChecksResult = {
  passed: boolean;
  output: string;
};

export type Publication = {
  issueUrl?: string;
  issueNumber?: number;
  prUrl?: string;
  prNumber?: number;
  commitSha?: string;
  treeSha?: string;
  branch?: string;
  ciStatus?: "success" | "failure" | "pending";
  ciUrl?: string;
  [key: string]: unknown;
};

export const DEFAULT_CONFIG: Config = {
  maxTurns: 25,
  maxToolCalls: 50,
  maxModelCalls: 40,
  timeoutMs: 600000,
  outputBytes: 26000,
};

export function normalizeConfig(value: unknown): Config {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const num = (key: keyof Config, fallback: number) => {
    const candidate = source[key];
    return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : fallback;
  };
  return {
    maxTurns: num("maxTurns", DEFAULT_CONFIG.maxTurns),
    maxToolCalls: num("maxToolCalls", DEFAULT_CONFIG.maxToolCalls),
    maxModelCalls: num("maxModelCalls", DEFAULT_CONFIG.maxModelCalls),
    timeoutMs: num("timeoutMs", DEFAULT_CONFIG.timeoutMs),
    outputBytes: num("outputBytes", DEFAULT_CONFIG.outputBytes),
    ...(typeof source.system === "string" ? { system: source.system } : {}),
    ...(source.instructionProfile === "generic" ? { instructionProfile: "generic" as const } : {}),
  };
}

export const READABLE_ROOT_FILES = new Set([
  "README",
  "README.md",
  "Makefile",
  "package.json",
  "tsconfig.json",
]);

export const READABLE_DIRS = ["src", "public", "tests"] as const;
export const WRITABLE_DIRS = ["src", "public", "tests"] as const;
export const PROTECTED_WRITE_PATHS = new Set(["src/telemetry.ts"]);

export const KNOWN_TOOLS = [
  "read_event",
  "list_files",
  "read_file",
  "write_file",
  "run_checks",
  "verify_app",
] as const;

export type ToolName = (typeof KNOWN_TOOLS)[number];
export const INVESTIGATION_TOOLS = new Set<string>(["read_event", "list_files", "read_file"]);
