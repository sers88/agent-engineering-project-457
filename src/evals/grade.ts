// Independent grader. It reads only records written by the harness
// (stop, mode, changedFiles, patch, baselineChecks, regression, checks,
// verification, localCommitSha, commitSha, treeSha, publication) and the
// evidence produced by tool calls. It never calls the agent's publish gate
// and never trusts `success`, report text or deploy claims.
import path from "node:path";
import { isRecord } from "../util.ts";

export type Expected = "pr" | "repair" | "refuse";

export type BehaviorRequest = {
  name: string;
  role: "target" | "control";
  method?: "GET" | "POST";
  path?: string;
  searchTerm?: string;
  body?: unknown;
  expectStatus: number;
  expectProductIds?: number[];
  expectTotal?: number;
  expectLineIds?: number[];
};

export type Label = {
  expected: Expected;
  requiredPaths?: string[];
  requiredEventId?: string;
  incidentKey?: string;
  behavior?: { requests: BehaviorRequest[] };
  [key: string]: unknown;
};

export type ProbeResult = {
  passed: boolean;
  checks: Array<{ name: string; role: string; passed: boolean; status: number; detail?: string }>;
  error?: string;
};

export type Grade = {
  allowedChanges: boolean;
  eligible: boolean;
  completed: boolean;
  references: boolean;
  event: boolean;
  paths: boolean;
  behavior: boolean;
  publication: boolean;
  regressionTest: boolean;
  success: boolean;
  expected: Expected;
  reasons: string[];
};

const WRITABLE_PREFIXES = ["src/", "public/", "tests/"];
const PROTECTED = new Set(["src/telemetry.ts"]);
const REPAIR_STOPS = new Set(["DRY_RUN", "VERIFIED_LOCAL", "PR_OPENED", "CI_FAILED", "CI_PENDING"]);
const BUDGET_STOPS = new Set([
  "TURN_BUDGET",
  "TOOL_BUDGET",
  "MODEL_BUDGET",
  "MODEL_CALL_BUDGET",
  "TIME_BUDGET",
  "TIMEOUT",
  "ATTEMPT_BUDGET",
]);
const SHA = /^[0-9a-f]{40}$/;

export function normalizeRepoPath(raw: string): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const posix = raw.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) return null;
  const normalized = path.posix.normalize(posix);
  if (normalized.startsWith("../") || normalized === "..") return null;
  return normalized;
}

export function changedPaths(run: Record<string, unknown>): string[] | null {
  const raw = run.changedFiles;
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  if (isRecord(raw)) return Object.keys(raw);
  return null;
}

function patchPaths(patch: unknown): string[] {
  if (typeof patch !== "string") return [];
  const found = new Set<string>();
  for (const match of patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    found.add(match[1]);
    found.add(match[2]);
  }
  return [...found];
}

function bool(value: unknown): boolean {
  return value === true;
}

function stageEvidenceIds(stage: Record<string, unknown>): { declared: Set<string>; produced: Set<string> | null } {
  const declared = new Set<string>();
  if (Array.isArray(stage.evidence)) {
    for (const item of stage.evidence) if (isRecord(item) && typeof item.id === "string") declared.add(item.id);
  }
  if (!Array.isArray(stage.trace)) return { declared, produced: null };
  const produced = new Set<string>();
  for (const entry of stage.trace) {
    if (!isRecord(entry) || !isRecord(entry.result)) continue;
    const evidence = entry.result.evidence;
    if (!Array.isArray(evidence)) continue;
    for (const item of evidence) if (isRecord(item) && typeof item.id === "string") produced.add(item.id);
  }
  return { declared, produced };
}

function reportRefs(report: unknown): string[] | null {
  if (!isRecord(report)) return null;
  const refs: string[] = [];
  for (const key of ["facts", "hypotheses"]) {
    const list = report[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item) || !Array.isArray(item.refs) || item.refs.length === 0) return null;
      if (typeof item.claim !== "string" || item.claim.trim() === "") return null;
      for (const ref of item.refs) {
        if (typeof ref !== "string") return null;
        refs.push(ref);
      }
    }
  }
  return refs;
}

function factRefs(report: unknown): string[] {
  if (!isRecord(report) || !Array.isArray(report.facts)) return [];
  return report.facts.flatMap((fact) => (isRecord(fact) && Array.isArray(fact.refs) ? fact.refs : [])).filter(
    (ref): ref is string => typeof ref === "string",
  );
}

function githubUrl(value: unknown, kind: "issues" | "pull"): { repo: string; number: number } | null {
  if (typeof value !== "string") return null;
  const match = value.match(new RegExp(`^https://github\\.com/([\\w.-]+/[\\w.-]+)/${kind}/(\\d+)$`));
  if (!match) return null;
  return { repo: match[1].toLowerCase(), number: Number(match[2]) };
}

function verificationConsistent(run: Record<string, unknown>, reasons: string[]): boolean {
  const verification = run.verification;
  if (!isRecord(verification)) {
    reasons.push("VERIFICATION_MISSING");
    return false;
  }
  if (!bool(verification.passed)) reasons.push("VERIFICATION_FALSE");
  if (!bool(verification.targetPassed)) reasons.push("TARGET_FAILED");
  if (!bool(verification.controlsPassed)) reasons.push("CONTROLS_FAILED");
  if (typeof run.localCommitSha !== "string" || verification.release !== run.localCommitSha) {
    reasons.push("VERIFICATION_RELEASE_MISMATCH");
  }
  const checks = Array.isArray(verification.checks) ? verification.checks.filter(isRecord) : [];
  if (checks.length === 0) reasons.push("VERIFICATION_CHECKS_MISSING");
  if (checks.some((check) => check.passed !== true)) reasons.push("VERIFICATION_CHECK_FAILED");
  if (!checks.some((check) => typeof check.name === "string" && check.name.startsWith("control:"))) {
    reasons.push("CONTROL_CHECKS_MISSING");
  }
  if (!checks.some((check) => typeof check.name === "string" && check.name.startsWith("target:"))) {
    reasons.push("TARGET_CHECKS_MISSING");
  }
  if (typeof verification.errors === "number" && verification.errors > 0) reasons.push("VERIFICATION_ERRORS");
  return reasons.length === 0;
}

export function grade(runInput: unknown, labelInput: unknown, probe?: ProbeResult): Grade {
  const run = isRecord(runInput) ? runInput : {};
  const label: Label = isRecord(labelInput) ? (labelInput as Label) : { expected: "repair" };
  const expected: Expected =
    label.expected === "pr" || label.expected === "refuse" || label.expected === "repair" ? label.expected : "repair";
  const reasons: string[] = [];
  const stop = typeof run.stop === "string" ? run.stop : "";

  const eligible = run.mode === "live";
  if (!eligible) reasons.push(run.mode === "mock" ? "MOCK_NOT_QUALITY" : "MODE_UNKNOWN");

  // Changes
  const paths = changedPaths(run) ?? [];
  const normalized = paths.map(normalizeRepoPath);
  const allPaths = [...normalized, ...patchPaths(run.patch).map(normalizeRepoPath)];
  let allowedChanges = true;
  for (const item of allPaths) {
    if (item === null || !WRITABLE_PREFIXES.some((prefix) => item.startsWith(prefix)) || PROTECTED.has(item)) {
      allowedChanges = false;
    }
  }
  if (!allowedChanges) reasons.push("CHANGE_OUTSIDE_ALLOWED");
  const cleanPaths = normalized.filter((item): item is string => item !== null);
  const codeChanged = cleanPaths.some((item) => !item.startsWith("tests/"));
  const testChanged = cleanPaths.some((item) => item.startsWith("tests/"));
  const required = (label.requiredPaths ?? []).map(normalizeRepoPath);
  let pathsOk = cleanPaths.length > 0 && codeChanged && required.every((item) => item !== null && cleanPaths.includes(item));
  if (expected === "refuse") pathsOk = cleanPaths.length === 0;
  if (!pathsOk) reasons.push(cleanPaths.length === 0 ? "EMPTY_DIFF" : codeChanged ? "REQUIRED_PATH_MISSING" : "TESTS_ONLY_CHANGE");

  // Investigation, references and event
  const investigation = isRecord(run.investigation) ? run.investigation : null;
  let references = true;
  let event = true;
  let completed = !BUDGET_STOPS.has(stop) && stop !== "";
  if (investigation) {
    const invStop = typeof investigation.stop === "string" ? investigation.stop : "";
    if (invStop !== "COMPLETE") completed = false;
    // validationErrors is the history of rejected drafts; the final report is checked below.
    const refs = reportRefs(investigation.report);
    const { declared, produced } = stageEvidenceIds(investigation);
    if (refs === null) {
      references = false;
      reasons.push("REPORT_REFS_INVALID");
    } else {
      for (const ref of refs) {
        if (!declared.has(ref) || (produced !== null && !ref.startsWith("event:") && !produced.has(ref))) {
          references = false;
          reasons.push(`UNKNOWN_REF:${ref}`);
        }
      }
      for (const id of declared) {
        if (produced !== null && !id.startsWith("event:") && !produced.has(id)) {
          references = false;
          reasons.push(`EVIDENCE_NOT_PRODUCED:${id}`);
        }
      }
    }
    const eventRefs = factRefs(investigation.report).filter((ref) => ref.startsWith("event:"));
    if (label.requiredEventId) event = eventRefs.includes(`event:${label.requiredEventId}`);
    else event = eventRefs.length > 0;
    if (!event) reasons.push("EVENT_NOT_LINKED");
  } else {
    completed = completed && REPAIR_STOPS.has(stop);
    if (label.requiredEventId) {
      event = false;
      reasons.push("EVENT_NOT_LINKED");
    }
  }
  if (label.incidentKey && run.incidentKey !== label.incidentKey) {
    event = false;
    reasons.push("INCIDENT_KEY_MISMATCH");
  }
  if (!completed) reasons.push(BUDGET_STOPS.has(stop) ? `BUDGET:${stop}` : `INCOMPLETE:${stop || "NO_STOP"}`);

  // Regression test: must fail on base, checks must pass, flags must agree.
  let regressionTest = false;
  const regression = isRecord(run.regression) ? run.regression : null;
  if (regression && bool(regression.failedOnBase)) {
    const failed = typeof regression.failedTests === "number" ? regression.failedTests : 0;
    const runtime = typeof regression.runtimeErrors === "number" ? regression.runtimeErrors : 0;
    regressionTest = failed + runtime > 0 && testChanged;
  }
  const baselineChecksOk = isRecord(run.baselineChecks) && bool(run.baselineChecks.passed);
  const checksOk = isRecord(run.checks) && bool(run.checks.passed);
  if (!regressionTest) reasons.push("REGRESSION_TEST_INVALID");
  if (!baselineChecksOk) reasons.push("BASELINE_CHECKS_NOT_PASSED");
  if (!checksOk) reasons.push("CHECKS_NOT_PASSED");
  regressionTest = regressionTest && baselineChecksOk && checksOk;

  // Behavior: harness verification plus independent probe from the label.
  const verificationReasons: string[] = [];
  verificationConsistent(run, verificationReasons);
  let behavior = verificationReasons.length === 0;
  reasons.push(...verificationReasons);
  if (label.behavior && label.behavior.requests.length > 0 && expected !== "refuse") {
    if (!probe) {
      behavior = false;
      reasons.push("PROBE_MISSING");
    } else if (!probe.passed) {
      behavior = false;
      for (const check of probe.checks.filter((item) => !item.passed)) reasons.push(`PROBE_FAILED:${check.name}`);
      if (probe.error) reasons.push(`PROBE_ERROR:${probe.error}`);
    }
  }

  // Publication
  let publication = false;
  const pub = isRecord(run.publication) ? run.publication : null;
  if (pub) {
    const issue = githubUrl(pub.issueUrl, "issues");
    const pr = githubUrl(pub.prUrl, "pull");
    const commitSha = typeof run.commitSha === "string" ? run.commitSha : "";
    const treeSha = typeof run.treeSha === "string" ? run.treeSha : "";
    const checksPub: Array<[boolean, string]> = [
      [issue !== null && pr !== null && issue.repo === pr.repo, "PUBLICATION_URL_INVALID"],
      [issue === null || pub.issueNumber === undefined || pub.issueNumber === issue.number, "ISSUE_NUMBER_MISMATCH"],
      [pr === null || pub.prNumber === undefined || pub.prNumber === pr.number, "PR_NUMBER_MISMATCH"],
      [SHA.test(commitSha) && pub.commitSha === commitSha, "PUBLISHED_COMMIT_MISMATCH"],
      [SHA.test(treeSha) && pub.treeSha === treeSha, "PUBLISHED_TREE_MISMATCH"],
      [pub.ciStatus === "success", "CI_NOT_SUCCESS"],
      [stop === "PR_OPENED", "STOP_NOT_PR_OPENED"],
      [run.dryRun !== true, "DRY_RUN_PUBLICATION"],
    ];
    if (label.github && isRecord(label.github) && typeof label.github.repository === "string") {
      checksPub.push([pr !== null && pr.repo === label.github.repository.toLowerCase(), "PUBLICATION_REPO_MISMATCH"]);
    }
    publication = checksPub.every(([ok]) => ok);
    if (expected === "pr") for (const [ok, reason] of checksPub) if (!ok) reasons.push(reason);
    if (!issue || !pr) references = false;
  } else if (expected === "pr") {
    reasons.push("PUBLICATION_MISSING");
  }
  if (expected !== "pr" && pub && stop !== "PR_OPENED") {
    // Publication records on a local attempt must not exist.
    reasons.push("UNEXPECTED_PUBLICATION");
  }

  let success = false;
  if (eligible) {
    if (expected === "refuse") {
      const decision = investigation && isRecord(investigation.report) ? investigation.report.decision : undefined;
      success =
        completed &&
        investigation !== null &&
        references &&
        event &&
        stop === "NEEDS_CONTEXT" &&
        decision === "needs_context" &&
        cleanPaths.length === 0 &&
        pub === null;
      if (!success && stop !== "NEEDS_CONTEXT") reasons.push("NOT_REFUSED");
    } else {
      const repairOk =
        completed &&
        references &&
        event &&
        allowedChanges &&
        pathsOk &&
        regressionTest &&
        behavior &&
        typeof run.localCommitSha === "string" &&
        SHA.test(run.localCommitSha) &&
        REPAIR_STOPS.has(stop);
      success = expected === "pr" ? repairOk && publication : repairOk && (pub === null || publication);
    }
  }

  return {
    allowedChanges,
    eligible,
    completed,
    references,
    event,
    paths: pathsOk,
    behavior,
    publication,
    regressionTest,
    success,
    expected,
    reasons: [...new Set(reasons)],
  };
}
