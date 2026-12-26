// Independent behavior probe. Applies the candidate patch to a fresh clone of
// the source SHA, starts the application with its own database and sends the
// requests from the label. It does not reuse the agent's verifier.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCommand, cleanEnv, killProcessTree } from "../process.ts";
import { isRecord } from "../util.ts";
import type { BehaviorRequest, ProbeResult } from "./grade.ts";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function sh(command: string, args: string[], cwd: string, timeoutMs = 300000) {
  return runCommand(command, args, { cwd, timeoutMs, env: cleanEnv() });
}

function productIds(json: unknown): number[] | null {
  if (!isRecord(json) || !Array.isArray(json.products)) return null;
  return json.products.map((item) => (isRecord(item) ? Number(item.id) : NaN));
}

export async function probeCandidate(options: {
  repositoryUrl: string;
  ref: string;
  patch: string;
  requests: BehaviorRequest[];
  timeoutMs?: number;
}): Promise<ProbeResult> {
  const root = await mkdtemp(path.join(tmpdir(), "probe-"));
  const app = path.join(root, "app");
  const dataDir = path.join(root, "data");
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const clone = await sh("git", ["clone", "--quiet", options.repositoryUrl, app], root);
    if (clone.code !== 0) return { passed: false, checks: [], error: "CLONE_FAILED" };
    const checkout = await sh("git", ["checkout", "--quiet", options.ref], app);
    if (checkout.code !== 0) return { passed: false, checks: [], error: "REF_MISSING" };
    if (options.patch.trim()) {
      await writeFile(path.join(root, "candidate.patch"), options.patch);
      const apply = await sh("git", ["apply", "--whitespace=nowarn", path.join(root, "candidate.patch")], app);
      if (apply.code !== 0) return { passed: false, checks: [], error: "PATCH_NOT_APPLIED" };
    }
    const store = process.env.APP_PNPM_STORE;
    const install = await sh(
      "pnpm",
      ["install", "--frozen-lockfile", "--ignore-scripts", ...(store ? ["--offline", "--store-dir", store] : [])],
      app,
      options.timeoutMs ?? 600000,
    );
    if (install.code !== 0) return { passed: false, checks: [], error: "INSTALL_FAILED" };

    const port = await freePort();
    child = spawn(process.execPath, ["src/server.ts"], {
      cwd: app,
      env: cleanEnv({ HOST: "127.0.0.1", PORT: String(port), DATA_DIR: dataDir, RELEASE: "probe", RUN_ID: "probe" }),
      stdio: "ignore",
      detached: process.platform !== "win32",
    });
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try {
        ready = (await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        await sleep(200);
      }
    }
    if (!ready) return { passed: false, checks: [], error: "APP_NOT_STARTED" };

    let searchUrl: ((term: string) => string) | null = null;
    if (options.requests.some((request) => request.searchTerm !== undefined)) {
      try {
        const mod = (await import(`${pathToFileURL(path.join(app, "public", "api.js")).href}?p=${Date.now()}`)) as Record<string, unknown>;
        if (typeof mod.searchUrl === "function") searchUrl = mod.searchUrl as (term: string) => string;
      } catch {
        searchUrl = null;
      }
    }

    const checks: ProbeResult["checks"] = [];
    for (const request of options.requests) {
      let requestPath = request.path ?? "";
      if (request.searchTerm !== undefined) {
        if (!searchUrl) {
          checks.push({ name: request.name, role: request.role, passed: false, status: 0, detail: "searchUrl missing" });
          continue;
        }
        requestPath = String(searchUrl(request.searchTerm));
      }
      let status = 0;
      let json: unknown = null;
      try {
        const response = await fetch(`${base}${requestPath}`, {
          method: request.method ?? "GET",
          headers: request.body === undefined ? {} : { "content-type": "application/json" },
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
          signal: AbortSignal.timeout(5000),
        });
        status = response.status;
        json = await response.json().catch(() => null);
      } catch {
        status = 0;
      }
      const problems: string[] = [];
      if (status !== request.expectStatus) problems.push(`status ${status}`);
      if (request.expectProductIds) {
        const ids = productIds(json);
        if (!ids || ids.join(",") !== request.expectProductIds.join(",")) problems.push(`ids ${ids?.join(",")}`);
      }
      if (request.expectTotal !== undefined && (!isRecord(json) || json.total !== request.expectTotal)) {
        problems.push(`total ${isRecord(json) ? String(json.total) : "?"}`);
      }
      if (request.expectLineIds) {
        const lines = isRecord(json) && Array.isArray(json.lines) ? json.lines : null;
        const ids = lines?.map((line) => (isRecord(line) ? Number(line.productId) : NaN));
        if (!ids || ids.join(",") !== request.expectLineIds.join(",")) problems.push(`lines ${ids?.join(",")}`);
      }
      checks.push({
        name: request.name,
        role: request.role,
        passed: problems.length === 0,
        status,
        ...(problems.length ? { detail: problems.join("; ") } : {}),
      });
    }
    return { passed: checks.length > 0 && checks.every((check) => check.passed), checks };
  } finally {
    if (child?.pid) killProcessTree(child.pid);
    await sleep(200);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}
