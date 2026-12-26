import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SdkEvent } from "./types.ts";
import { cleanEnv, runCommand, type CommandResult } from "./process.ts";
import { byteLength, capText, isRecord, sha256, toPosixPath } from "./util.ts";

export const FILE_LIMIT_BYTES = 128000;
export const LINE_RANGE_LIMIT = 80;

export class DomainError extends Error {
  code: string;
  detail?: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

export function agentRoot(): string {
  return process.cwd();
}

export function appPnpmStore(): string {
  const configured = process.env.APP_PNPM_STORE;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  return path.join(agentRoot(), "var", "pnpm-store");
}

export function validateRepoFilePath(raw: string): string {
  if (typeof raw !== "string" || !raw) throw new DomainError("PATH_DENIED");
  const normalized = toPosixPath(raw);
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.startsWith("//")) {
    throw new DomainError("PATH_DENIED");
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") throw new DomainError("PATH_DENIED");
    if (
      segment === ".git" ||
      segment === "node_modules" ||
      segment === ".env" ||
      segment.startsWith(".env.")
    ) {
      throw new DomainError("PATH_DENIED");
    }
  }
  return segments.join("/");
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function lstatSafe(target: string) {
  try {
    return await lstat(target);
  } catch {
    return null;
  }
}

export async function assertNoSymlink(root: string, relative: string, allowMissing = true): Promise<void> {
  const segments = relative.split("/").filter(Boolean);
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    const info = await lstatSafe(current);
    if (!info) {
      if (allowMissing) return;
      throw new DomainError("PATH_DENIED");
    }
    if (info.isSymbolicLink()) throw new DomainError("PATH_DENIED");
    if (index < segments.length - 1 && !info.isDirectory()) throw new DomainError("PATH_DENIED");
  }
}

function isReadablePath(relative: string): boolean {
  if (!relative || relative.startsWith("/") || relative.includes("..")) return false;
  if (relative === "README" || relative === "README.md" || relative === "Makefile" || relative === "package.json" || relative === "tsconfig.json") {
    return true;
  }
  return relative.startsWith("src/") || relative.startsWith("public/") || relative.startsWith("tests/");
}

function isWritablePath(relative: string): boolean {
  if (!relative || relative.startsWith("/") || relative.includes("..")) return false;
  if (relative === "src/telemetry.ts") return false;
  if (
    relative === ".github" ||
    relative.startsWith(".github/") ||
    relative === ".git" ||
    relative.startsWith(".git/")
  ) {
    return false;
  }
  return relative.startsWith("src/") || relative.startsWith("public/") || relative.startsWith("tests/");
}

function deniedSegment(relative: string): boolean {
  for (const segment of relative.split("/")) {
    if (!segment || segment === "." || segment === "..") return true;
    if (
      segment === ".git" ||
      segment === ".github" ||
      segment === ".gitlab" ||
      segment === "node_modules" ||
      segment === ".env" ||
      segment.startsWith(".env.") ||
      segment === ".npmrc" ||
      segment === ".netrc" ||
      segment === ".ssh"
    ) {
      return true;
    }
  }
  return false;
}

export async function assertReadablePath(root: string, rawPath: unknown): Promise<string> {
  if (typeof rawPath !== "string" || !rawPath) throw new DomainError("PATH_DENIED");
  const normalized = toPosixPath(rawPath);
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.startsWith("//")) {
    throw new DomainError("PATH_DENIED");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new DomainError("PATH_DENIED");
  }
  const relative = segments.join("/");
  if (!isReadablePath(relative) || deniedSegment(relative)) throw new DomainError("PATH_DENIED");
  await assertNoSymlink(root, relative, false);
  const info = await lstatSafe(path.join(root, relative));
  if (!info || !info.isFile()) throw new DomainError("PATH_DENIED");
  return relative;
}

export async function assertWritablePath(root: string, rawPath: unknown): Promise<string> {
  if (typeof rawPath !== "string" || !rawPath) throw new DomainError("PATH_DENIED");
  const normalized = toPosixPath(rawPath);
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.startsWith("//")) {
    throw new DomainError("PATH_DENIED");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new DomainError("PATH_DENIED");
  }
  const relative = segments.join("/");
  if (!isWritablePath(relative) || deniedSegment(relative)) throw new DomainError("PATH_DENIED");
  await assertNoSymlink(root, relative, true);
  const resolved = path.resolve(root, relative);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw new DomainError("PATH_DENIED");
  }
  return relative;
}

export type Workspace = {
  root: string;
  baseSha: string;
  mode: "url" | "files";
  sourceRefMismatch?: boolean;
  depsReady?: boolean;
  depsError?: string;
};

async function writeFileTree(root: string, files: Record<string, string>): Promise<void> {
  const normalizedEntries = new Map<string, string>();
  for (const [rawPath, content] of Object.entries(files)) {
    const relative = validateRepoFilePath(rawPath);
    if (typeof content !== "string") throw new DomainError("PATH_DENIED");
    normalizedEntries.set(relative, content);
  }
  for (const [relative, content] of normalizedEntries) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

async function initFilesRepo(root: string): Promise<string> {
  const env = cleanEnv({
    GIT_AUTHOR_NAME: "Incident Agent",
    GIT_AUTHOR_EMAIL: "agent@example.invalid",
    GIT_COMMITTER_NAME: "Incident Agent",
    GIT_COMMITTER_EMAIL: "agent@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  });
  let result = await runCommand("git", ["init", "-q"], { cwd: root, env, timeoutMs: 30000 });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  result = await runCommand("git", ["config", "core.autocrlf", "false"], {
    cwd: root,
    env,
    timeoutMs: 30000,
  });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  result = await runCommand("git", ["add", "-A"], { cwd: root, env, timeoutMs: 30000 });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  result = await runCommand("git", ["commit", "-q", "-m", "Base snapshot"], {
    cwd: root,
    env,
    timeoutMs: 30000,
  });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  const head = await runCommand("git", ["rev-parse", "HEAD"], { cwd: root, env, timeoutMs: 30000 });
  if (head.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", head.output);
  return head.stdout.trim();
}

export async function createWorkspace(repository: unknown, event: SdkEvent): Promise<Workspace> {
  const varRoot = path.join(agentRoot(), "var");
  await mkdir(varRoot, { recursive: true });
  const root = await mkdtemp(path.join(varRoot, "work-"));

  if (isRecord(repository) && isRecord(repository.files)) {
    const files = repository.files as Record<string, string>;
    try {
      await writeFileTree(root, files);
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
    const baseSha = await initFilesRepo(root);
    const ref = typeof repository.ref === "string" && repository.ref ? repository.ref : undefined;
    const mismatch = ref !== undefined && ref !== event.release;
    return { root, baseSha, mode: "files", sourceRefMismatch: mismatch };
  }

  if (isRecord(repository) && typeof repository.url === "string" && repository.url) {
    const url = repository.url;
    const env = cleanEnv();
    const clone = await runCommand("git", ["-c", "core.autocrlf=false", "clone", "-q", url, root], {
      cwd: varRoot,
      env,
      timeoutMs: 120000,
    });
    if (clone.code !== 0) {
      await rm(root, { recursive: true, force: true });
      throw new DomainError("APPLICATION_SETUP_FAILED", clone.output || "git clone failed");
    }
    await runCommand("git", ["config", "core.autocrlf", "false"], {
      cwd: root,
      env,
      timeoutMs: 30000,
    });
    if (typeof repository.ref === "string" && repository.ref) {
      const checkout = await runCommand("git", ["checkout", "-q", "--detach", repository.ref], {
        cwd: root,
        env,
        timeoutMs: 60000,
      });
      if (checkout.code !== 0) {
        await rm(root, { recursive: true, force: true });
        throw new DomainError("APPLICATION_SETUP_FAILED", checkout.output || "git checkout failed");
      }
    }
    const head = await runCommand("git", ["rev-parse", "HEAD"], { cwd: root, env, timeoutMs: 30000 });
    if (head.code !== 0) {
      await rm(root, { recursive: true, force: true });
      throw new DomainError("APPLICATION_SETUP_FAILED", head.output);
    }
    const baseSha = head.stdout.trim();
    return { root, baseSha, mode: "url", sourceRefMismatch: baseSha !== event.release };
  }

  await rm(root, { recursive: true, force: true });
  throw new DomainError("SOURCE_REF_MISMATCH", "repository is missing url/files");
}

export async function cleanupWorkspace(workspace: Workspace): Promise<void> {
  try {
    await rm(workspace.root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best-effort cleanup only.
  }
}

async function walkRegularFiles(root: string, relativeDir: string, result: string[]): Promise<void> {
  const absoluteDir = relativeDir ? path.join(root, relativeDir) : root;
  const entries = await readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walkRegularFiles(root, relative, result);
    } else if (entry.isFile()) {
      result.push(relative);
    }
  }
}

export async function listReadableFiles(workspace: Workspace): Promise<string[]> {
  const collected: string[] = [];
  for (const rootFile of ["README", "README.md", "Makefile", "package.json", "tsconfig.json"]) {
    const info = await lstatSafe(path.join(workspace.root, rootFile));
    if (info?.isFile() && !info.isSymbolicLink()) collected.push(rootFile);
  }
  for (const dir of ["src", "public", "tests"]) {
    const info = await lstatSafe(path.join(workspace.root, dir));
    if (info?.isDirectory() && !info.isSymbolicLink()) {
      await walkRegularFiles(workspace.root, dir, collected);
    }
  }
  return [...new Set(collected.filter((entry) => isReadablePath(entry) && !deniedSegment(entry)))].sort();
}

export async function ensureDependencies(workspace: Workspace, timeoutMs = 600000): Promise<{ ok: boolean; detail?: string }> {
  if (workspace.depsReady) return { ok: true };
  if (workspace.depsError) return { ok: false, detail: workspace.depsError };
  const packagePath = path.join(workspace.root, "package.json");
  if (!(await pathExists(packagePath))) {
    workspace.depsReady = true;
    return { ok: true };
  }
  const storeDir = appPnpmStore();
  await mkdir(storeDir, { recursive: true });
  const result = await runCommand(
    "pnpm",
    [
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--prefer-offline",
      "--store-dir",
      storeDir,
    ],
    {
      cwd: workspace.root,
      env: cleanEnv({ APP_PNPM_STORE: storeDir, CI: "true" }),
      timeoutMs: Math.min(timeoutMs, 300000),
    },
  );
  if (result.code !== 0) {
    const detail = capText(result.output || "pnpm install failed", 4000);
    workspace.depsError = detail;
    return { ok: false, detail };
  }
  workspace.depsReady = true;
  return { ok: true };
}

export async function changedFiles(workspace: Workspace, baseSha = workspace.baseSha): Promise<Record<string, string>> {
  const env = cleanEnv();
  const diff = await runCommand("git", ["diff", "--name-only", "-z", baseSha], {
    cwd: workspace.root,
    env,
    timeoutMs: 30000,
  });
  const untracked = await runCommand("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: workspace.root,
    env,
    timeoutMs: 30000,
  });
  const paths = new Set<string>();
  for (const chunk of [diff.stdout, untracked.stdout]) {
    for (const item of chunk.split("\0")) {
      const relative = toPosixPath(item.trim());
      if (!relative) continue;
      if (!(relative.startsWith("src/") || relative.startsWith("public/") || relative.startsWith("tests/"))) continue;
      if (deniedSegment(relative)) continue;
      paths.add(relative);
    }
  }
  const result: Record<string, string> = {};
  for (const relative of [...paths].sort()) {
    const absolute = path.join(workspace.root, relative);
    const info = await lstatSafe(absolute);
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
    result[relative] = await readFile(absolute, "utf8");
  }
  return result;
}

export async function readHeadSha(workspace: Workspace): Promise<string> {
  const result = await runCommand("git", ["rev-parse", "HEAD"], {
    cwd: workspace.root,
    env: cleanEnv(),
    timeoutMs: 30000,
  });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  return result.stdout.trim();
}

export async function readTreeSha(workspace: Workspace, commit = "HEAD"): Promise<string> {
  const result = await runCommand("git", ["rev-parse", `${commit}^{tree}`], {
    cwd: workspace.root,
    env: cleanEnv(),
    timeoutMs: 30000,
  });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  return result.stdout.trim();
}

export async function commitCandidate(workspace: Workspace, message: string): Promise<{ commitSha: string; treeSha: string; patch: string }> {
  const env = cleanEnv({
    GIT_AUTHOR_NAME: "Incident Agent",
    GIT_AUTHOR_EMAIL: "agent@example.invalid",
    GIT_COMMITTER_NAME: "Incident Agent",
    GIT_COMMITTER_EMAIL: "agent@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:01Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:01Z",
  });
  let result = await runCommand("git", ["add", "-A", "--", "src", "public", "tests"], {
    cwd: workspace.root,
    env,
    timeoutMs: 30000,
  });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  const diff = await runCommand("git", ["diff", "--cached", workspace.baseSha], {
    cwd: workspace.root,
    env,
    timeoutMs: 30000,
  });
  result = await runCommand("git", ["commit", "-q", "-m", message], {
    cwd: workspace.root,
    env,
    timeoutMs: 30000,
  });
  if (result.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", result.output);
  const commitSha = await readHeadSha(workspace);
  const treeSha = await readTreeSha(workspace);
  const patchResult = await runCommand("git", ["diff", workspace.baseSha, commitSha], {
    cwd: workspace.root,
    env,
    timeoutMs: 30000,
  });
  return {
    commitSha,
    treeSha,
    patch: diff.stdout || patchResult.stdout,
  };
}

export async function formatChangedFiles(
  workspace: Workspace,
  timeoutMs = 120000,
): Promise<{ ok: boolean; output: string }> {
  const changed = Object.keys(await changedFiles(workspace)).sort();
  if (changed.length === 0) return { ok: true, output: "" };
  const result = await runCommand("pnpm", ["exec", "oxfmt", ...changed], {
    cwd: workspace.root,
    env: cleanEnv(),
    timeoutMs,
  });
  return { ok: result.code === 0, output: result.output };
}

export async function runChecks(workspace: Workspace, timeoutMs = 600000): Promise<{ passed: boolean; output: string }> {
  const deps = await ensureDependencies(workspace, timeoutMs);
  if (!deps.ok) {
    return { passed: false, output: deps.detail ?? "dependency installation failed" };
  }
  const started = Date.now();
  const remaining = () => Math.max(1000, timeoutMs - (Date.now() - started));
  const format = await formatChangedFiles(workspace, Math.min(remaining(), 120000));
  if (!format.ok) {
    return { passed: false, output: capText(format.output || "oxfmt failed", 8000) };
  }
  const testResult = await runCommand("make", ["test"], {
    cwd: workspace.root,
    env: cleanEnv(),
    timeoutMs: remaining(),
  });
  let output = testResult.output;
  if (testResult.code !== 0) {
    return { passed: false, output: capText(output, 8000) };
  }
  const lintResult = await runCommand("make", ["lint"], {
    cwd: workspace.root,
    env: cleanEnv(),
    timeoutMs: remaining(),
  });
  output = [output, lintResult.output].filter(Boolean).join("\n");
  return { passed: lintResult.code === 0, output: capText(output, 8000) };
}

async function copyTree(source: string, destination: string): Promise<void> {
  const info = await lstatSafe(source);
  if (!info) return;
  if (info.isSymbolicLink()) throw new DomainError("PATH_DENIED");
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true });
    const entries = await readdir(source);
    for (const entry of entries) {
      await copyTree(path.join(source, entry), path.join(destination, entry));
    }
  } else if (info.isFile()) {
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
    await chmod(destination, info.mode);
  }
}

export async function restoreBaseCode(workspace: Workspace): Promise<void> {
  const env = cleanEnv();
  for (const dir of ["src", "public"]) {
    await rm(path.join(workspace.root, dir), { recursive: true, force: true });
  }
  const checkout = await runCommand("git", ["checkout", workspace.baseSha, "--", "src", "public"], {
    cwd: workspace.root,
    env,
    timeoutMs: 30000,
  });
  if (checkout.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", checkout.output);
}

export async function runRegressionOnBase(
  workspace: Workspace,
  testFiles: string[],
  timeoutMs = 600000,
): Promise<{ failedOnBase: boolean; failedTests: number; runtimeErrors: number; output: string }> {
  const backupRoot = await mkdtemp(path.join(tmpdir(), "incident-candidate-"));
  const savedSrc = path.join(backupRoot, "src");
  const savedPublic = path.join(backupRoot, "public");
  await copyTree(path.join(workspace.root, "src"), savedSrc);
  await copyTree(path.join(workspace.root, "public"), savedPublic);
  const reportPath = path.join(backupRoot, "vitest-report.json");
  try {
    await restoreBaseCode(workspace);
    const deps = await ensureDependencies(workspace, timeoutMs);
    if (!deps.ok) {
      return { failedOnBase: false, failedTests: 0, runtimeErrors: 1, output: deps.detail ?? "" };
    }
    const result: CommandResult = await runCommand(
      "pnpm",
      ["exec", "vitest", "run", ...testFiles, "--reporter=json", "--outputFile", reportPath],
      {
        cwd: workspace.root,
        env: cleanEnv(),
        timeoutMs,
      },
    );
    let rawReport = "";
    let report: Record<string, unknown> = {};
    try {
      rawReport = await readFile(reportPath, "utf8");
      const parsed: unknown = JSON.parse(rawReport);
      if (isRecord(parsed)) report = parsed;
    } catch {
      report = {};
    }
    const testResults = Array.isArray(report.testResults) ? report.testResults : [];
    let failedTests = 0;
    const messages: string[] = [];
    for (const suite of testResults) {
      if (!isRecord(suite)) continue;
      const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
      for (const assertion of assertions) {
        if (!isRecord(assertion)) continue;
        if (assertion.status === "failed") failedTests += 1;
        if (Array.isArray(assertion.failureMessages)) {
          for (const message of assertion.failureMessages) {
            if (typeof message === "string") messages.push(message);
          }
        }
      }
      if (typeof suite.message === "string" && suite.message) messages.push(suite.message);
      if (Array.isArray(suite.failureMessages)) {
        for (const message of suite.failureMessages) {
          if (typeof message === "string") messages.push(message);
        }
      }
    }
    const importMarkers = [
      "ERR_MODULE_NOT_FOUND",
      "MODULE_NOT_FOUND",
      "Cannot find module",
      "Failed to resolve import",
      "does not provide an export",
      "Transform failed",
    ];
    const importFailures = messages.filter((message) => importMarkers.some((marker) => message.includes(marker))).length;
    const numRuntimeErrorTestSuites =
      typeof report.numRuntimeErrorTestSuites === "number" ? report.numRuntimeErrorTestSuites : 0;
    const runtimeErrors = Math.max(numRuntimeErrorTestSuites, importFailures);
    const failedOnBase =
      result.code !== 0 &&
      failedTests > 0 &&
      numRuntimeErrorTestSuites === 0 &&
      importFailures === 0;
    const output = result.output || capText(rawReport, 8000);
    return { failedOnBase, failedTests, runtimeErrors, output: capText(output, 8000) };
  } finally {
    for (const dir of ["src", "public"]) {
      await rm(path.join(workspace.root, dir), { recursive: true, force: true });
    }
    await copyTree(savedSrc, path.join(workspace.root, "src"));
    await copyTree(savedPublic, path.join(workspace.root, "public"));
    await rm(backupRoot, { recursive: true, force: true });
  }
}

export type TrackedFile = {
  path: string;
  mode: string;
  content: Buffer;
};

export async function trackedFilesAtHead(workspace: Workspace, commit = "HEAD"): Promise<TrackedFile[]> {
  const tree = await runCommand("git", ["ls-tree", "-r", "-z", commit], {
    cwd: workspace.root,
    env: cleanEnv(),
    timeoutMs: 30000,
  });
  if (tree.code !== 0) throw new DomainError("APPLICATION_SETUP_FAILED", tree.output);
  const entries: TrackedFile[] = [];
  for (const record of tree.stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const relative = record.slice(tab + 1);
    const mode = meta[0] ?? "100644";
    const type = meta[1] ?? "blob";
    if (type !== "blob") continue;
    const absolute = path.join(workspace.root, relative);
    const info = await lstatSafe(absolute);
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
    entries.push({ path: relative, mode, content: await readFile(absolute) });
  }
  return entries;
}

export async function listBaseTestFiles(workspace: Workspace): Promise<Set<string>> {
  const result = await runCommand("git", ["ls-tree", "-r", "--name-only", "-z", workspace.baseSha, "--", "tests"], {
    cwd: workspace.root,
    env: cleanEnv(),
    timeoutMs: 30000,
  });
  const set = new Set<string>();
  if (result.code !== 0) return set;
  for (const raw of result.stdout.split("\0")) {
    const relative = toPosixPath(raw.trim());
    if (relative.startsWith("tests/") && relative.endsWith(".test.ts")) set.add(relative);
  }
  return set;
}

export async function fileStatSafe(target: string) {
  return lstatSafe(target);
}

export async function isSymlinkSafe(target: string): Promise<boolean> {
  const info = await lstatSafe(target);
  return Boolean(info?.isSymbolicLink());
}

export async function realpathInside(root: string, target: string): Promise<boolean> {
  const info = await stat(target).catch(() => null);
  if (!info) return false;
  const realRoot = await import("node:fs/promises").then((fs) => fs.realpath(root));
  const realTarget = await import("node:fs/promises").then((fs) => fs.realpath(target));
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

export const workspaceInternals = { pathExists, lstatSafe, copyTree, readlink, symlink, sha256, byteLength };
