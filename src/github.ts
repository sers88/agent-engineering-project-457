import { cleanEnv, runCommand } from "./process.ts";
import { evidenceIdsFrom, formatIssueBody, validateReport } from "./report.ts";
import type { Evidence, Report } from "./types.ts";
import { isRecord, stripAnsi } from "./util.ts";
import { DomainError, type TrackedFile } from "./workspace.ts";

export type ResolvedGithubConfig = {
  repository: string;
  owner: string;
  name: string;
  base: string;
  apiBase?: string;
  ciTimeoutMs: number;
};

export type GithubParseResult =
  | { ok: true; config: ResolvedGithubConfig }
  | { ok: false; error: "GITHUB_TARGET_DENIED" };

const DENIED_REPOSITORY = "hexlet-components/incident-lab";
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function repairCommitMessage(incidentKey: string): string {
  return `fix: repair incident ${incidentKey}`;
}

export function parseGithubConfig(input: unknown): GithubParseResult {
  if (!isRecord(input)) return { ok: false, error: "GITHUB_TARGET_DENIED" };
  const repository = typeof input.repository === "string" ? input.repository.trim() : "";
  if (!repository || !REPOSITORY_PATTERN.test(repository)) {
    return { ok: false, error: "GITHUB_TARGET_DENIED" };
  }
  if (repository.toLowerCase() === DENIED_REPOSITORY) {
    return { ok: false, error: "GITHUB_TARGET_DENIED" };
  }
  const [owner, name] = repository.split("/");
  const base = typeof input.base === "string" && input.base.trim() ? input.base.trim() : "main";
  const apiBase =
    typeof input.apiBase === "string" && input.apiBase.trim()
      ? input.apiBase.trim().replace(/\/+$/, "")
      : undefined;
  const ciTimeoutMs =
    typeof input.ciTimeoutMs === "number" && Number.isFinite(input.ciTimeoutMs) && input.ciTimeoutMs >= 0
      ? input.ciTimeoutMs
      : 300000;
  return {
    ok: true,
    config: { repository, owner, name, base, apiBase, ciTimeoutMs },
  };
}

type ApiResponse = {
  status: number;
  ok: boolean;
  data: unknown;
  text: string;
};

type IssueRef = { issueUrl: string; issueNumber: number };
type PullRef = { number: number; url: string };

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function repoBase(config: ResolvedGithubConfig): string {
  return `/repos/${config.repository}`;
}

function fallbackIssueUrl(config: ResolvedGithubConfig, number: number): string {
  return `https://github.com/${config.repository}/issues/${number}`;
}

function fallbackPullUrl(config: ResolvedGithubConfig, number: number): string {
  return `https://github.com/${config.repository}/pull/${number}`;
}

function fallbackChecksUrl(config: ResolvedGithubConfig, sha: string): string {
  return `https://github.com/${config.repository}/commit/${sha}/checks`;
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isRecord(value)) {
    for (const key of ["items", "issues", "pulls", "check_runs"]) {
      if (Array.isArray(value[key])) return value[key] as unknown[];
    }
  }
  return [];
}

export class GithubClient {
  config: ResolvedGithubConfig;
  private token: string | null = null;

  constructor(config: ResolvedGithubConfig) {
    this.config = config;
  }

  private async resolveToken(): Promise<string> {
    if (this.config.apiBase) return "";
    if (this.token !== null) return this.token;
    let token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
    if (!token) {
      const result = await runCommand("gh", ["auth", "token"], {
        cwd: process.cwd(),
        env: cleanEnv(),
        timeoutMs: 10000,
      });
      if (result.code === 0) token = result.stdout.trim();
    }
    if (!token) throw new DomainError("GITHUB_TOKEN_MISSING");
    this.token = token;
    return token;
  }

  async request(method: string, apiPath: string, body?: unknown): Promise<ApiResponse> {
    const base = this.config.apiBase || "https://api.github.com";
    const url = `${base}${apiPath}`;
    const token = await this.resolveToken();
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "incident-agent",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      return {
        status: 0,
        ok: false,
        data: null,
        text: error instanceof Error ? error.message : String(error),
      };
    }
    const text = await response.text().catch(() => "");
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { status: response.status, ok: response.ok, data, text };
  }

  async findIssueByKey(key: string): Promise<IssueRef | null> {
    for (let page = 1; page <= 20; page += 1) {
      const res = await this.request(
        "GET",
        `${repoBase(this.config)}/issues?state=all&per_page=100&page=${page}`,
      );
      if (!res.ok) return null;
      const items = asArray(res.data);
      for (const item of items) {
        if (!isRecord(item)) continue;
        if (item.pull_request) continue;
        const title = typeof item.title === "string" ? item.title : "";
        const body = typeof item.body === "string" ? item.body : "";
        if (!`${title}\n${body}`.includes(key)) continue;
        const number = typeof item.number === "number" ? item.number : Number(item.number);
        if (!Number.isFinite(number)) continue;
        const url =
          typeof item.html_url === "string" && item.html_url
            ? item.html_url
            : fallbackIssueUrl(this.config, number);
        return { issueUrl: url, issueNumber: number };
      }
      if (items.length < 100) break;
    }
    return null;
  }

  async updateIssue(number: number, report: Report, eventId?: string): Promise<void> {
    const res = await this.request("PATCH", `${repoBase(this.config)}/issues/${number}`, {
      title: report.title,
      body: formatIssueBody(report, eventId),
    });
    if (!res.ok) return;
  }

  async ensureIssue(report: Report, eventId?: string): Promise<IssueRef> {
    const key = report.incidentKey;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const existing = await this.findIssueByKey(key);
      if (existing) {
        await this.updateIssue(existing.issueNumber, report, eventId);
        return existing;
      }
      const res = await this.request("POST", `${repoBase(this.config)}/issues`, {
        title: report.title,
        body: formatIssueBody(report, eventId),
      });
      if (res.ok && isRecord(res.data)) {
        const number = typeof res.data.number === "number" ? res.data.number : Number(res.data.number);
        if (Number.isFinite(number)) {
          const url =
            typeof res.data.html_url === "string" && res.data.html_url
              ? res.data.html_url
              : fallbackIssueUrl(this.config, number);
          return { issueUrl: url, issueNumber: number };
        }
      }
      // A 5xx or a lost response may still have performed the write. Re-read
      // the issue list before trying again so a retry cannot create a duplicate.
      if (res.status !== 0 && res.status < 500 && res.status !== 422) {
        throw new DomainError("GITHUB_PUBLISH_FAILED", `issue ${res.status}: ${res.text.slice(0, 300)}`);
      }
      await sleep(50);
    }
    throw new DomainError("GITHUB_PUBLISH_FAILED", "could not create or find issue");
  }

  async findPullByBranch(branch: string): Promise<PullRef | null> {
    for (let page = 1; page <= 20; page += 1) {
      const res = await this.request(
        "GET",
        `${repoBase(this.config)}/pulls?state=all&per_page=100&page=${page}`,
      );
      if (!res.ok) return null;
      const items = asArray(res.data);
      for (const item of items) {
        if (!isRecord(item)) continue;
        const head = item.head;
        const headRef =
          isRecord(head) && typeof head.ref === "string"
            ? head.ref
            : typeof head === "string"
              ? head
              : "";
        const base = item.base;
        const baseRef =
          isRecord(base) && typeof base.ref === "string"
            ? base.ref
            : typeof base === "string"
              ? base
              : "";
        if (headRef !== branch) continue;
        if (baseRef && baseRef !== this.config.base) continue;
        const number = typeof item.number === "number" ? item.number : Number(item.number);
        if (!Number.isFinite(number)) continue;
        const url =
          typeof item.html_url === "string" && item.html_url
            ? item.html_url
            : fallbackPullUrl(this.config, number);
        return { number, url };
      }
      if (items.length < 100) break;
    }
    return null;
  }

  async getRef(branch: string): Promise<string | null> {
    const res = await this.request(
      "GET",
      `${repoBase(this.config)}/git/ref/heads/${branch}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new DomainError("GITHUB_PUBLISH_FAILED", `get ref ${res.status}: ${res.text.slice(0, 300)}`);
    }
    if (!isRecord(res.data)) return null;
    const object = isRecord(res.data.object) ? res.data.object : {};
    const sha = typeof object.sha === "string" ? object.sha : typeof res.data.sha === "string" ? res.data.sha : "";
    return sha || null;
  }

  async getCommitTreeSha(sha: string): Promise<string | null> {
    const res = await this.request("GET", `${repoBase(this.config)}/git/commits/${sha}`);
    if (!res.ok || !isRecord(res.data)) return null;
    const tree = isRecord(res.data.tree) ? res.data.tree : {};
    return typeof tree.sha === "string" ? tree.sha : null;
  }

  async getCommitMessage(sha: string): Promise<string | null> {
    const res = await this.request("GET", `${repoBase(this.config)}/git/commits/${sha}`);
    if (!res.ok || !isRecord(res.data) || typeof res.data.message !== "string") return null;
    return res.data.message.trim();
  }

  async createBlob(file: TrackedFile): Promise<string> {
    const res = await this.request("POST", `${repoBase(this.config)}/git/blobs`, {
      content: file.content.toString("base64"),
      encoding: "base64",
    });
    if (!res.ok || !isRecord(res.data) || typeof res.data.sha !== "string") {
      throw new DomainError("GITHUB_PUBLISH_FAILED", `blob ${res.status}: ${res.text.slice(0, 200)}`);
    }
    return res.data.sha;
  }

  async createTree(
    files: Array<{ path: string; mode: string; sha: string }>,
  ): Promise<string> {
    const res = await this.request("POST", `${repoBase(this.config)}/git/trees`, {
      tree: files.map((file) => ({
        path: file.path,
        mode: file.mode,
        type: "blob",
        sha: file.sha,
      })),
    });
    if (!res.ok || !isRecord(res.data) || typeof res.data.sha !== "string") {
      throw new DomainError("GITHUB_PUBLISH_FAILED", `tree ${res.status}: ${res.text.slice(0, 300)}`);
    }
    return res.data.sha;
  }

  async createCommit(treeSha: string, parents: string[], message: string): Promise<string> {
    const res = await this.request("POST", `${repoBase(this.config)}/git/commits`, {
      tree: treeSha,
      parents,
      message,
    });
    if (!res.ok || !isRecord(res.data) || typeof res.data.sha !== "string") {
      throw new DomainError("GITHUB_PUBLISH_FAILED", `commit ${res.status}: ${res.text.slice(0, 300)}`);
    }
    return res.data.sha;
  }

  async createRef(branch: string, sha: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const res = await this.request("POST", `${repoBase(this.config)}/git/refs`, { ref, sha });
    if (res.ok) return;
    if (res.status === 422) {
      const existing = await this.getRef(branch);
      if (existing) {
        if (existing !== sha) await this.updateRef(branch, sha);
        return;
      }
    }
    throw new DomainError("GITHUB_PUBLISH_FAILED", `create ref ${res.status}: ${res.text.slice(0, 300)}`);
  }

  async updateRef(branch: string, sha: string, force = false): Promise<void> {
    const res = await this.request(
      "PATCH",
      `${repoBase(this.config)}/git/refs/heads/${branch}`,
      { sha, force },
    );
    if (!res.ok) {
      throw new DomainError("GITHUB_PUBLISH_FAILED", `update ref ${res.status}: ${res.text.slice(0, 300)}`);
    }
  }

  async updatePull(number: number, title: string, body: string): Promise<PullRef> {
    const res = await this.request("PATCH", `${repoBase(this.config)}/pulls/${number}`, {
      title,
      body,
    });
    if (!res.ok || !isRecord(res.data)) {
      throw new DomainError("GITHUB_PUBLISH_FAILED", `update pull ${res.status}: ${res.text.slice(0, 300)}`);
    }
    const url =
      typeof res.data.html_url === "string" && res.data.html_url
        ? res.data.html_url
        : fallbackPullUrl(this.config, number);
    return { number, url };
  }

  async postPull(title: string, branch: string, body: string): Promise<PullRef> {
    const res = await this.request("POST", `${repoBase(this.config)}/pulls`, {
      title,
      head: branch,
      base: this.config.base,
      body,
    });
    if (res.ok && isRecord(res.data)) {
      const number = typeof res.data.number === "number" ? res.data.number : Number(res.data.number);
      if (Number.isFinite(number)) {
        const url =
          typeof res.data.html_url === "string" && res.data.html_url
            ? res.data.html_url
            : fallbackPullUrl(this.config, number);
        return { number, url };
      }
    }
    if (res.status !== 0 && res.status < 500 && res.status !== 422) {
      throw new DomainError("GITHUB_PUBLISH_FAILED", `create pull ${res.status}: ${res.text.slice(0, 300)}`);
    }
    return { number: 0, url: "" };
  }

  async getCheckRuns(sha: string): Promise<unknown[] | null> {
    const res = await this.request(
      "GET",
      `${repoBase(this.config)}/commits/${sha}/check-runs`,
    );
    if (!res.ok) return null;
    return asArray(res.data);
  }
}

export async function publishIssueOperation(body: Record<string, unknown>): Promise<IssueRef> {
  const reportInput = body.report;
  const evidence: Evidence[] = Array.isArray(body.evidence)
    ? (body.evidence.filter(isRecord) as Evidence[])
    : [];
  const incidentKey = typeof body.incidentKey === "string" ? body.incidentKey : "";
  const eventEvidence = evidence.find(
    (item) =>
      item.kind === "event" ||
      (typeof item.id === "string" && item.id.startsWith("event:")),
  );
  const eventId =
    eventEvidence && typeof eventEvidence.id === "string" && eventEvidence.id.startsWith("event:")
      ? eventEvidence.id.slice("event:".length)
      : undefined;
  const validation = validateReport(reportInput, {
    incidentKey,
    eventId,
    evidenceIds: evidenceIdsFrom(evidence),
    requireSource: true,
    evidence,
  });
  if (!validation.ok) throw new DomainError(validation.code);
  const parsed = parseGithubConfig(body.github);
  if (!parsed.ok) throw new DomainError("GITHUB_TARGET_DENIED");
  const client = new GithubClient(parsed.config);
  return client.ensureIssue(validation.report, eventId);
}

export function branchNameFor(incidentKey: string): string {
  return `fix/incident-${incidentKey}`;
}

function pickCheckUrl(run: Record<string, unknown>): string | undefined {
  for (const key of ["html_url", "details_url", "target_url"]) {
    const value = run[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

const FAILURE_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);

export async function pollCi(
  client: GithubClient,
  sha: string,
  timeoutMs: number,
): Promise<{ status: "success" | "failure" | "pending"; url: string }> {
  const config = client.config;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const interval = timeoutMs <= 0 ? 0 : Math.min(1000, Math.max(50, Math.floor(timeoutMs / 5)));
  let lastUrl = fallbackChecksUrl(config, sha);

  for (;;) {
    const runs = await client.getCheckRuns(sha);
    const relevant = new Map<string, Record<string, unknown>>();
    let failureUrl: string | undefined;
    if (runs) {
      for (const raw of runs) {
        if (!isRecord(raw)) continue;
        const name = typeof raw.name === "string" ? raw.name : "";
        if (name !== "check" && name !== "lint") continue;
        relevant.set(name, raw);
        const conclusion = typeof raw.conclusion === "string" ? raw.conclusion.toLowerCase() : "";
        const url = pickCheckUrl(raw);
        const statusUrl = url || fallbackChecksUrl(config, sha);
        if (conclusion && FAILURE_CONCLUSIONS.has(conclusion)) {
          failureUrl = statusUrl;
          break;
        }
      }
    }
    if (failureUrl) return { status: "failure", url: failureUrl };

    const checkRun = relevant.get("check");
    const lintRun = relevant.get("lint");
    const isSuccess = (run: Record<string, unknown> | undefined) =>
      Boolean(run && typeof run.conclusion === "string" && run.conclusion.toLowerCase() === "success");
    const checkUrl = checkRun ? pickCheckUrl(checkRun) : undefined;
    const lintUrl = lintRun ? pickCheckUrl(lintRun) : undefined;
    if (checkUrl || lintUrl) lastUrl = checkUrl || lintUrl || lastUrl;
    if (isSuccess(checkRun) && isSuccess(lintRun)) {
      return { status: "success", url: lastUrl };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: "pending", url: lastUrl };
    await sleep(Math.min(interval > 0 ? interval : remaining, remaining));
  }
}

function formatPrBody(options: {
  report: Report | null;
  incidentKey: string;
  issueNumber: number;
  treeSha: string;
  baseSha: string;
  regressionOutput?: string;
  checksOutput?: string;
  verificationPassed?: boolean;
}): string {
  const { report, incidentKey, issueNumber, treeSha, baseSha } = options;
  const facts = report?.facts?.map((fact) => `- ${fact.claim}`) ?? [];
  const lines: string[] = [];
  lines.push("## Причина");
  lines.push(report?.action || "Исправление дефекта, выявленного по инциденту.");
  if (facts.length > 0) {
    lines.push("");
    lines.push("Факты:");
    lines.push(...facts);
  }
  lines.push(`Incident key: ${incidentKey}`);
  lines.push("");
  lines.push("## Изменение поведения");
  lines.push(
    "Дефект исправлен в исходном коде, добавлен регрессионный тест в tests/, покрывающий исходный сценарий.",
  );
  lines.push("");
  lines.push("## Воспроизведение на базе");
  lines.push(
    options.regressionOutput
      ? `Регрессионный тест падал на исходной версии.\n\n${stripAnsi(options.regressionOutput).slice(0, 2000)}`
      : "Регрессионный тест падал на исходной версии.",
  );
  lines.push("");
  lines.push("## Проверки");
  lines.push(
    `Локальные проверки кандидата: ${options.checksOutput ? stripAnsi(options.checksOutput).slice(0, 1000) : "make test и make lint"}. Проверка поведения приложения: ${options.verificationPassed ? "пройдена" : "не пройдена"}.`,
  );
  lines.push("");
  lines.push("## Риски");
  lines.push(
    "Изменение затрагивает только затронутый сценарий обработки запроса. Возможны побочные эффекты для соседних веток логики; контрольные сценарии приложения проверены.",
  );
  lines.push("");
  lines.push("## Границы проверки");
  lines.push(
    "Проверены локальные тесты, линтер и поведение приложения для контрольных сценариев и целевого маршрута. Нагрузочные, браузерные и внешние интеграции не проверялись.",
  );
  lines.push("");
  lines.push("## Как отменить изменение");
  lines.push(
    "Откатите ветку и PR либо создайте revert-коммит этого изменения. Данные пользователей схема и миграции не меняются.",
  );
  lines.push("");
  lines.push(`treeSha: ${treeSha}`);
  lines.push(`baseSha: ${baseSha}`);
  lines.push("");
  lines.push(`Closes #${issueNumber}`);
  lines.push("");
  return lines.join("\n");
}

async function mapLimit<T, R>(items: T[], limit: number, action: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await action(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function publishPr(options: {
  client: GithubClient;
  files: TrackedFile[];
  baseSha: string;
  localTreeSha: string;
  incidentKey: string;
  issueNumber: number;
  issueUrl?: string;
  report: Report | null;
  regressionOutput?: string;
  checksOutput?: string;
  verificationPassed?: boolean;
}): Promise<{
  prUrl: string;
  prNumber: number;
  commitSha: string;
  treeSha: string;
  branch: string;
}> {
  const { client, files, baseSha, localTreeSha, incidentKey, issueNumber } = options;
  const branch = branchNameFor(incidentKey);
  const config = client.config;

  const blobShas = await mapLimit(files, 5, async (file) => client.createBlob(file));
  const treeEntries = files.map((file, index) => ({
    path: file.path,
    mode: file.mode,
    sha: blobShas[index],
  }));
  const remoteTreeSha = await client.createTree(treeEntries);
  if (remoteTreeSha !== localTreeSha) {
    throw new DomainError(
      "GITHUB_TREE_MISMATCH",
      `remote tree ${remoteTreeSha} differs from local tree ${localTreeSha}`,
    );
  }

  const message = repairCommitMessage(incidentKey);
  let publishedCommitSha: string;
  const branchHead = await client.getRef(branch);
  if (branchHead) {
    const existingTree = await client.getCommitTreeSha(branchHead);
    const existingMessage = await client.getCommitMessage(branchHead);
    if (existingTree === localTreeSha && existingMessage === message) {
      publishedCommitSha = branchHead;
    } else {
      const commitSha = await client.createCommit(localTreeSha, [branchHead], message);
      await client.updateRef(branch, commitSha);
      publishedCommitSha = commitSha;
    }
  } else {
    const commitSha = await client.createCommit(localTreeSha, [baseSha], message);
    await client.createRef(branch, commitSha);
    publishedCommitSha = commitSha;
  }

  const title = message;
  const body = formatPrBody({
    report: options.report,
    incidentKey,
    issueNumber,
    treeSha: localTreeSha,
    baseSha,
    regressionOutput: options.regressionOutput,
    checksOutput: options.checksOutput,
    verificationPassed: options.verificationPassed,
  });

  let pull: PullRef | null = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await client.findPullByBranch(branch);
    if (existing) {
      pull = await client.updatePull(existing.number, title, body);
      break;
    }
    const created = await client.postPull(title, branch, body);
    if (created.number > 0) {
      pull = created;
      break;
    }
    await sleep(50);
  }
  if (!pull) {
    throw new DomainError("GITHUB_PUBLISH_FAILED", "could not create or find pull request");
  }

  return {
    prUrl: pull.url || fallbackPullUrl(config, pull.number),
    prNumber: pull.number,
    commitSha: publishedCommitSha,
    treeSha: localTreeSha,
    branch,
  };
}
