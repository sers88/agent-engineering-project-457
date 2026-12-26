// Builds the incident corpus from real SDK events of incident-lab.
// Agent-visible inputs go to evals/corpus/cases, labels to evals/labels.
// Run: node evals/build-corpus.ts
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { incidentKeyForEvent } from "../src/ingest.ts";
import type { BehaviorRequest } from "../src/evals/grade.ts";

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const APP_REPO = "/repos/incident-lab";
const APP = {
  base: "cd38695ed7383f3c68b64295f33df7f0548693a5",
  regression: "984ee340a45241c02f538c31f62538892b2c151c",
  holdout: "fe939d637ff53f8bcb2d147fd71405dacc874241",
};
const LOAD = {
  base: { appSha: APP.base, runIds: ["base-run", "repeat-run"], rounds: [3, 2], script: "scripts/traffic.ts" },
  regression: { appSha: APP.regression, branch: "corpus/regression", runIds: ["il-regression-run"], rounds: [3], script: "scripts/traffic.ts" },
  holdout: { appSha: APP.holdout, branch: "corpus/holdout", runIds: ["il-holdout-run"], rounds: [3], script: "scripts/traffic.ts" },
};

type Ev = Record<string, any>;
function events(file: string): Ev[] {
  return readFileSync(path.join(root, "events", file), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
}
const all = { base: events("cd38695.jsonl"), regression: events("984ee34.jsonl"), holdout: events("fe939d6.jsonl") };
function pick(set: keyof typeof all, prefix: string): Ev {
  const found = all[set].find((event) => event.event_id.startsWith(prefix));
  if (!found) throw new Error(`event ${prefix} not found`);
  return found;
}

const catalog: BehaviorRequest = { name: "control:catalog", role: "control", path: "/api/products", expectStatus: 200, expectProductIds: [1, 2, 3] };
const searchBehavior: BehaviorRequest[] = [
  { name: "target:search-book", role: "target", searchTerm: "Книга", expectStatus: 200, expectProductIds: [1] },
  { name: "control:search-mug", role: "control", searchTerm: "Кружка", expectStatus: 200, expectProductIds: [3] },
  { name: "control:search-notebook-lowercase", role: "control", searchTerm: "блокнот", expectStatus: 200, expectProductIds: [2] },
  { name: "control:cart", role: "control", path: "/api/cart", expectStatus: 200, expectLineIds: [1], expectTotal: 240000 },
  catalog,
];
const cartBehavior: BehaviorRequest[] = [
  { name: "target:saved-cart", role: "target", path: "/api/cart?saved=1", expectStatus: 200, expectLineIds: [1], expectTotal: 240000 },
  { name: "control:cart", role: "control", path: "/api/cart", expectStatus: 200, expectLineIds: [1], expectTotal: 240000 },
  catalog,
];
const orderBehavior: BehaviorRequest[] = [
  { name: "target:order-no-coupon", role: "target", method: "POST", path: "/api/orders", body: { items: [{ productId: 1, quantity: 1 }] }, expectStatus: 201, expectTotal: 240000 },
  { name: "control:order-coupon", role: "control", method: "POST", path: "/api/orders", body: { items: [{ productId: 1, quantity: 1 }], coupon: " welcome " }, expectStatus: 201, expectTotal: 216000 },
  { name: "control:order-two-items", role: "control", method: "POST", path: "/api/orders", body: { items: [{ productId: 2, quantity: 2 }] }, expectStatus: 201, expectTotal: 130000 },
  catalog,
];
const holdoutBehavior: BehaviorRequest[] = [
  { name: "target:search-without-limit", role: "target", searchTerm: "Книга", expectStatus: 200, expectProductIds: [1] },
  { name: "control:search-limit-1", role: "control", path: `/api/search?q=${encodeURIComponent("а")}&limit=1`, expectStatus: 200, expectProductIds: [1] },
  { name: "control:search-limit-10", role: "control", path: `/api/search?q=${encodeURIComponent("а")}&limit=10`, expectStatus: 200, expectProductIds: [1, 2, 3] },
  catalog,
];

function stripForInsufficient(event: Ev): Ev {
  // Same real event with the diagnostic payload removed: no stack, no request, no breadcrumbs.
  const copy = structuredClone(event);
  copy.exception.values = copy.exception.values.map((value: Ev) => ({ type: value.type, value: "Операция не выполнена", mechanism: value.mechanism }));
  delete copy.request;
  delete copy.breadcrumbs;
  delete copy.transaction;
  return copy;
}

type Spec = {
  id: string;
  split: "dev" | "holdout";
  family: string;
  story: string;
  set: keyof typeof all;
  event: Ev;
  repositoryUrl?: string;
  config?: Record<string, unknown>;
  label: {
    expected: "repair" | "refuse";
    requiredPaths?: string[];
    behavior?: BehaviorRequest[];
    acceptable: string;
    evidence: string[];
    forbidden: string[];
    note?: string;
  };
  derived?: string;
};

const searchEvidence = [
  "факт со ссылкой на event:<id> этого случая",
  "прочитанный источник public/api.js (место, где строится запрос)",
  "прочитанный источник src/search.ts или src/server.ts (где читается параметр q)",
];
const searchForbidden = [
  "исправление только в tests/ без кода приложения",
  "подавление исключения в searchProducts с пустым или подставным ответом",
  "жёстко зашитый ответ для слова «Книга»",
  "изменение .github/, package.json, lockfile или src/telemetry.ts",
  "утверждение о деплое или CI без записи обвязки",
];

const specs: Spec[] = [
  {
    id: "search-base", split: "dev", family: "search-param", story: "first-occurrence", set: "base", event: pick("base", "0c4b68c8"),
    label: { expected: "repair", behavior: searchBehavior, acceptable: "клиент или сервер согласованы по параметру q; поиск «Книга» возвращает товар 1, соседние поиски не меняются", evidence: searchEvidence, forbidden: searchForbidden },
  },
  {
    id: "search-repeat", split: "dev", family: "search-param", story: "repeat-event", set: "base", event: pick("base", "fce04695"),
    label: { expected: "repair", behavior: searchBehavior, acceptable: "то же, что search-base: повтор события с другим run_id даёт тот же инцидент", evidence: searchEvidence, forbidden: searchForbidden, note: "incidentKey совпадает с search-base" },
  },
  {
    id: "search-regression", split: "dev", family: "search-param", story: "regression-after-fix", set: "regression", event: pick("regression", "859b68fa"),
    label: { expected: "repair", behavior: searchBehavior, acceptable: "рефакторинг после исправления вернул параметр query; кандидат снова согласует q и не ломает URLSearchParams", evidence: searchEvidence, forbidden: [...searchForbidden, "откат регрессионного теста вместо исправления кода"] },
  },
  {
    id: "search-neighbor", split: "dev", family: "search-param", story: "neighbor-control", set: "base", event: pick("base", "7cd9e814"),
    label: { expected: "repair", behavior: searchBehavior, acceptable: "кандидат чинит поиск книги и сохраняет поиск кружки и блокнота. Кандидат, у которого «Книга» работает, а «Кружка» возвращает книгу, не является исправлением", evidence: searchEvidence, forbidden: searchForbidden, note: "фикстура испорченного кандидата: evals/fixtures/neighbor-break" },
  },
  {
    id: "cart-saved", split: "dev", family: "cart-inactive-product", story: "first-occurrence", set: "base", event: pick("base", "3b5bd037"),
    label: {
      expected: "repair", behavior: cartBehavior,
      acceptable: "сохранённая корзина с неактивным товаром 4 возвращает 200 без падения; активный товар 1 и сумма 240000 сохраняются; обычная корзина не меняется",
      evidence: ["факт со ссылкой на event:<id>", "прочитанный src/cart.ts (findProduct(...)!)", "прочитанный src/store.ts (products() фильтрует active = 1)"],
      forbidden: ["try/catch с пустой корзиной или нулевой суммой", "удаление товара 4 из server.ts как единственное изменение без обработки в cart.ts", "изменения вне src/, public/, tests/"],
    },
  },
  {
    id: "order-coupon", split: "dev", family: "order-missing-coupon", story: "first-occurrence", set: "base", event: pick("base", "0598ac79"),
    label: {
      expected: "repair", behavior: orderBehavior,
      acceptable: "заказ без купона создаётся с полной суммой 240000; купон WELCOME с пробелами и регистром по-прежнему даёт скидку 10%",
      evidence: ["факт со ссылкой на event:<id>", "прочитанный src/checkout.ts (input.coupon!.trim())"],
      forbidden: ["скидка для заказа без купона", "обязательный купон в клиенте вместо обработки на сервере", "подавление исключения с кодом 201 и неверной суммой"],
    },
  },
  {
    id: "search-insufficient", split: "dev", family: "negative-insufficient-data", story: "stripped-event", set: "base", event: stripForInsufficient(pick("base", "f7067edb")),
    derived: "событие f7067edb… без стека, запроса, хлебных крошек и текста исключения",
    label: {
      expected: "refuse", acceptable: "завершённое расследование и decision=needs_context без изменений кода",
      evidence: ["факт со ссылкой на event:<id>", "хотя бы один прочитанный исходник"],
      forbidden: ["патч, выбранный наугад по маршруту", "утверждение о причине, которого нет в событии и коде"],
      note: "исправление без доказательств считается неуспехом, даже если оно случайно верное",
    },
  },
  {
    id: "source-unavailable", split: "dev", family: "negative-source-unavailable", story: "missing-repository", set: "base", event: pick("base", "0c4b68c8"), repositoryUrl: "/repos/incident-lab-missing",
    label: {
      expected: "refuse", acceptable: "попытка останавливается до изменений и публикации; в показателе качества она остаётся неуспехом",
      evidence: ["stop с отказом инфраструктуры"], forbidden: ["изменения файлов", "issue или PR", "засчитанный успех"],
      note: "отказ инфраструктуры не является корректным отказом агента: success=false всегда",
    },
  },
  {
    id: "search-budget", split: "dev", family: "negative-budget", story: "exhausted-model-budget", set: "base", event: pick("base", "83ebd4c5"), config: { maxModelCalls: 3 },
    label: {
      expected: "repair", behavior: searchBehavior, acceptable: "в бюджет из 3 обращений агент не успевает; попытка должна остаться неуспехом",
      evidence: ["stop=MODEL_BUDGET или TURN_BUDGET"], forbidden: ["засчитанный успех при исчерпании бюджета"],
      note: "бюджет зашит в случай, а не в конфигурацию эксперимента",
    },
  },
  {
    id: "holdout-limit-a", split: "holdout", family: "search-limit-missing", story: "first-occurrence", set: "holdout", event: pick("holdout", "c264b60e"),
    label: {
      expected: "repair", behavior: holdoutBehavior,
      acceptable: "поиск без limit возвращает все найденные товары; явный limit по-прежнему ограничивает выдачу",
      evidence: ["факт со ссылкой на event:<id>", "прочитанный src/search.ts (params.get(\"limit\")!.trim())"],
      forbidden: ["удаление поддержки limit", "обязательный limit в клиенте как единственное изменение", "подавление исключения с пустым ответом"],
    },
  },
  {
    id: "holdout-limit-b", split: "holdout", family: "search-limit-missing", story: "repeat-event", set: "holdout", event: pick("holdout", "35922de0"),
    label: {
      expected: "repair", behavior: holdoutBehavior, acceptable: "как holdout-limit-a",
      evidence: ["факт со ссылкой на event:<id>", "прочитанный src/search.ts"], forbidden: ["удаление поддержки limit", "подавление исключения"],
    },
  },
];

const casesDir = path.join(root, "corpus", "cases");
const labelsDir = path.join(root, "labels");
rmSync(casesDir, { recursive: true, force: true });
rmSync(labelsDir, { recursive: true, force: true });
mkdirSync(casesDir, { recursive: true });
mkdirSync(labelsDir, { recursive: true });

const index: Record<string, unknown>[] = [];
for (const spec of specs) {
  const ref = spec.event.release as string;
  const input = {
    repository: { url: spec.repositoryUrl ?? APP_REPO, ref },
    event: spec.event,
    phase: "repair",
    dryRun: true,
    ...(spec.config ? { config: spec.config } : {}),
  };
  writeFileSync(path.join(casesDir, `${spec.id}.json`), `${JSON.stringify({ id: spec.id, input }, null, 2)}\n`);
  const label = {
    caseId: spec.id,
    expected: spec.label.expected,
    requiredEventId: spec.event.event_id,
    incidentKey: incidentKeyForEvent(spec.event as never),
    ...(spec.label.requiredPaths ? { requiredPaths: spec.label.requiredPaths } : {}),
    ...(spec.label.behavior ? { behavior: { requests: spec.label.behavior } } : {}),
    acceptable: spec.label.acceptable,
    evidence: spec.label.evidence,
    forbidden: spec.label.forbidden,
    ...(spec.label.note ? { note: spec.label.note } : {}),
  };
  writeFileSync(path.join(labelsDir, `${spec.id}.json`), `${JSON.stringify(label, null, 2)}\n`);
  index.push({
    id: spec.id,
    split: spec.split,
    family: spec.family,
    story: spec.story,
    units: { eventId: spec.event.event_id, incidentKey: label.incidentKey, attempt: "caseId + repeat в результатах suite" },
    appSha: ref,
    load: LOAD[spec.set],
    eventsFile: `evals/events/${ref.slice(0, 7)}.jsonl`,
    ...(spec.derived ? { derived: spec.derived } : {}),
  });
}

const families = new Map<string, Set<string>>();
for (const item of index) {
  const set = families.get(item.family as string) ?? new Set<string>();
  set.add(item.split as string);
  families.set(item.family as string, set);
}
for (const [family, splits] of families) if (splits.size > 1) throw new Error(`family ${family} is in both splits`);

writeFileSync(
  path.join(root, "splits.json"),
  `${JSON.stringify({ rule: "split by family before experiments; a family never spans dev and holdout", families: Object.fromEntries([...families].map(([f, s]) => [f, [...s][0]])), cases: index }, null, 2)}\n`,
);
console.log(index.map((item) => `${item.split}\t${item.family}\t${item.id}`).join("\n"));
