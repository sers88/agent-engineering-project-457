import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnv, killProcessTree } from "./process.ts";
import { DomainError, ensureDependencies, type Workspace } from "./workspace.ts";
import type { Verification, VerificationCheck } from "./types.ts";
import { isRecord, randomId, capText } from "./util.ts";

const SUPPORTED_ROUTES = new Set(["/api/search", "/api/cart", "/api/orders"]);

type Product = { id: number; name: string; price: number; [key: string]: unknown };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Unable to allocate port")));
      }
    });
  });
}

export function routeFromEvent(event: { tags?: Record<string, string> }): string {
  return typeof event.tags?.route === "string" ? event.tags.route : "";
}

export function isSupportedRoute(route: string): boolean {
  return SUPPORTED_ROUTES.has(route);
}

function targetNames(route: string): string[] {
  if (route === "/api/search") return ["target:search:0", "target:search:1", "target:search:2"];
  if (route === "/api/cart") return ["target:cart:0", "target:cart:1", "target:cart:2"];
  if (route === "/api/orders") return ["target:order:1", "target:order:2", "target:order:3"];
  return ["target:0", "target:1", "target:2"];
}

function allFailedVerification(route: string, release: string, runId: string): Verification {
  const checks: VerificationCheck[] = [
    { name: "control:catalog", status: 0, passed: false },
    { name: "control:cart", status: 0, passed: false },
    { name: "control:coupon", status: 0, passed: false },
    ...targetNames(route).map((name) => ({ name, status: 0, passed: false })),
  ];
  return {
    passed: false,
    targetPassed: false,
    controlsPassed: false,
    release,
    runId,
    errors: 3,
    successes: 0,
    checks,
  };
}

async function loadSearchUrl(workspaceRoot: string): Promise<((term: string) => unknown) | null> {
  const apiPath = path.join(workspaceRoot, "public", "api.js");
  try {
    const url = `${pathToFileURL(apiPath).href}?incident=${Date.now()}-${randomId()}`;
    const mod = (await import(url)) as Record<string, unknown>;
    return typeof mod.searchUrl === "function" ? (mod.searchUrl as (term: string) => unknown) : null;
  } catch {
    return null;
  }
}

export async function verifyApp(
  workspace: Workspace,
  options: { release: string; route: string; timeoutMs?: number; runId?: string },
): Promise<Verification> {
  const route = options.route;
  if (!isSupportedRoute(route)) throw new DomainError("UNSUPPORTED_ROUTE");
  const runId = options.runId ?? `verify-${randomId()}`;
  const timeoutMs = options.timeoutMs ?? 600000;
  const startedAt = Date.now();
  const remaining = () => Math.max(500, timeoutMs - (Date.now() - startedAt));
  const deps = await ensureDependencies(workspace, timeoutMs);
  if (!deps.ok) throw new DomainError("APPLICATION_SETUP_FAILED", deps.detail);
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(tmpdir(), "incident-data-"));
  const env = cleanEnv({
    HOST: "127.0.0.1",
    PORT: String(port),
    DATA_DIR: dataDir,
    RELEASE: options.release,
    RUN_ID: runId,
  });
  let serverOutput = "";
  let exited = false;
  const child = spawn(process.execPath, ["src/server.ts"], {
    cwd: workspace.root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    serverOutput = capText(serverOutput + chunk, 4000);
  });
  child.stderr?.on("data", (chunk: string) => {
    serverOutput = capText(serverOutput + chunk, 4000);
  });
  child.on("exit", () => {
    exited = true;
  });
  child.on("error", (error) => {
    exited = true;
    serverOutput = capText(`${serverOutput}\n${error.message}`, 4000);
  });

  const base = `http://127.0.0.1:${port}`;
  const request = async (
    method: string,
    requestPath: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown; ok: boolean }> => {
    try {
      const response = await fetch(`${base}${requestPath}`, {
        method,
        headers: {
          "x-run-id": runId,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(Math.min(5000, remaining())),
      });
      const text = await response.text();
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = text;
      }
      return { status: response.status, json, ok: response.status >= 200 && response.status < 300 };
    } catch {
      return { status: 0, json: undefined, ok: false };
    }
  };

  try {
    let healthy = false;
    const healthDeadline = Date.now() + Math.min(15000, remaining());
    while (Date.now() < healthDeadline && !exited) {
      const response = await request("GET", "/health");
      if (response.ok) {
        healthy = true;
        break;
      }
      await sleep(150);
    }
    if (!healthy && !exited) {
      // One final attempt, then fail all checks.
      const response = await request("GET", "/health");
      healthy = response.ok;
    }
    if (!healthy) {
      return allFailedVerification(route, options.release, runId);
    }

    const checks: VerificationCheck[] = [];

    const catalogResponse = await request("GET", "/api/products");
    const catalogBody = isRecord(catalogResponse.json) ? catalogResponse.json : {};
    const products: Product[] = Array.isArray(catalogBody.products)
      ? (catalogBody.products.filter((item): item is Product => isRecord(item) && typeof item.id === "number" && typeof item.name === "string" && typeof item.price === "number"))
      : [];
    const catalogPassed = catalogResponse.ok && products.length === 3;
    checks.push({ name: "control:catalog", status: catalogResponse.status, passed: catalogPassed });
    const first = products[0];

    const cartResponse = await request("GET", "/api/cart");
    const cartBody = isRecord(cartResponse.json) ? cartResponse.json : {};
    const cartPassed =
      cartResponse.ok &&
      Boolean(first) &&
      cartBody.total === first?.price &&
      Array.isArray(cartBody.lines) &&
      cartBody.lines.length === 1;
    checks.push({ name: "control:cart", status: cartResponse.status, passed: cartPassed });

    const couponResponse = await request("POST", "/api/orders", {
      items: first ? [{ productId: first.id, quantity: 1 }] : [],
      coupon: "WELCOME",
    });
    const couponBody = isRecord(couponResponse.json) ? couponResponse.json : {};
    const couponPassed =
      couponResponse.ok &&
      Boolean(first) &&
      couponBody.total === (first ? Math.round(first.price * 0.9) : NaN);
    checks.push({ name: "control:coupon", status: couponResponse.status, passed: couponPassed });

    if (route === "/api/search") {
      const searchUrl = await loadSearchUrl(workspace.root);
      const terms = ["Книга", "бЛоКнОт", "not-a-product-739"];
      for (let index = 0; index < terms.length; index += 1) {
        const term = terms[index];
        let status = 0;
        let passed = false;
        if (searchUrl) {
          try {
            const built = searchUrl(term);
            if (typeof built === "string" && built) {
              const parsed = new URL(built, `${base}/`);
              const response = await request("GET", `${parsed.pathname}${parsed.search}`);
              status = response.status;
              const body = isRecord(response.json) ? response.json : {};
              const returned = Array.isArray(body.products)
                ? body.products
                    .filter((item): item is Product => isRecord(item) && typeof item.id === "number")
                    .map((item) => item.id)
                : [];
              const expected = products
                .filter((product) => product.name.toLowerCase().includes(term.toLowerCase()))
                .map((product) => product.id);
              passed =
                response.ok &&
                returned.length === expected.length &&
                returned.every((id, position) => id === expected[position]);
            }
          } catch {
            status = 0;
            passed = false;
          }
        }
        checks.push({ name: `target:search:${index}`, status, passed });
      }
    } else if (route === "/api/cart") {
      for (let index = 0; index < 3; index += 1) {
        const response = await request("GET", "/api/cart?saved=1");
        const body = isRecord(response.json) ? response.json : {};
        const lines = Array.isArray(body.lines) ? body.lines : [];
        const firstLine = isRecord(lines[0]) ? lines[0] : {};
        const passed =
          response.ok &&
          Boolean(first) &&
          body.total === first?.price &&
          lines.length === 1 &&
          firstLine.productId === first?.id;
        checks.push({ name: `target:cart:${index}`, status: response.status, passed });
      }
    } else if (route === "/api/orders") {
      for (let quantity = 1; quantity <= 3; quantity += 1) {
        const response = await request("POST", "/api/orders", {
          items: first ? [{ productId: first.id, quantity }] : [],
        });
        const body = isRecord(response.json) ? response.json : {};
        const passed =
          response.ok &&
          Boolean(first) &&
          body.total === (first ? first.price * quantity : NaN) &&
          typeof body.id === "number" &&
          Number.isInteger(body.id);
        checks.push({ name: `target:order:${quantity}`, status: response.status, passed });
      }
    }

    const controls = checks.slice(0, 3);
    const targets = checks.slice(3);
    const controlsPassed = controls.length === 3 && controls.every((check) => check.passed);
    const targetPassed = targets.length === 3 && targets.every((check) => check.passed);
    const successes = targets.filter((check) => check.passed).length;
    const errors = targets.filter((check) => !check.passed).length;
    return {
      passed: controlsPassed && targetPassed,
      targetPassed,
      controlsPassed,
      release: options.release,
      runId,
      errors,
      successes,
      checks,
    };
  } finally {
    killProcessTree(child.pid);
    await sleep(100);
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
