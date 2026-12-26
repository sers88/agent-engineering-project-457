import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Publication } from "./types.ts";
import { hashJson, isRecord, nowIso, randomId } from "./util.ts";

export type WorkflowState = {
  schemaVersion: number;
  repository: string;
  incidentKey: string;
  release: string;
  stage: string;
  baseSha?: string;
  updatedAt: string;
  publication: Publication;
  [key: string]: unknown;
};

export function repositoryIdentity(repository: unknown, github?: { repository?: string }): string {
  if (github && typeof github.repository === "string" && github.repository) {
    return github.repository.toLowerCase();
  }
  if (isRecord(repository) && typeof repository.url === "string" && repository.url) {
    return repository.url;
  }
  if (isRecord(repository) && isRecord(repository.files)) {
    return `files:${hashJson(repository.files)}`;
  }
  return "unknown";
}

export async function readState(statePath: string): Promise<WorkflowState | null> {
  try {
    const text = await readFile(statePath, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error("INVALID_STATE");
    return parsed as WorkflowState;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

export async function writeStateAtomic(statePath: string, state: WorkflowState): Promise<void> {
  const directory = path.dirname(path.resolve(statePath));
  await mkdir(directory, { recursive: true });
  const temporary = path.join(
    directory,
    `.${path.basename(statePath)}.${process.pid}.${randomId()}.tmp`,
  );
  const sanitized: WorkflowState = {
    schemaVersion: 1,
    repository: state.repository,
    incidentKey: state.incidentKey,
    release: state.release,
    stage: state.stage,
    ...(state.baseSha ? { baseSha: state.baseSha } : {}),
    updatedAt: state.updatedAt || nowIso(),
    publication: state.publication ?? {},
  };
  // Defensive whitelist for publication fields: never persist tokens or secrets.
  const publication: Publication = {};
  const allowed = [
    "issueUrl",
    "issueNumber",
    "prUrl",
    "prNumber",
    "commitSha",
    "treeSha",
    "branch",
    "ciStatus",
    "ciUrl",
  ] as const;
  for (const key of allowed) {
    const value = sanitized.publication[key];
    if (value !== undefined) (publication as Record<string, unknown>)[key] = value;
  }
  sanitized.publication = publication;
  await writeFile(temporary, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
  try {
    await rename(temporary, statePath);
  } catch {
    await rm(statePath, { force: true }).catch(() => undefined);
    await rename(temporary, statePath);
  }
}

export function stateMatches(
  state: WorkflowState,
  expected: { repository: string; incidentKey: string; release: string },
): boolean {
  const normalizeRepo = (value: unknown) =>
    typeof value === "string" ? value.toLowerCase() : "";
  return (
    normalizeRepo(state.repository) === normalizeRepo(expected.repository) &&
    state.incidentKey === expected.incidentKey &&
    state.release === expected.release
  );
}
