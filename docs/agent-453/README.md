# Агент разбора инцидентов

![hexlet-check](https://github.com/sers88/agent-engineering-project-453/actions/workflows/hexlet-check.yml/badge.svg)

Workflow на OpenAI Agents SDK (TypeScript): получает событие приложения incident-lab, расследует причину по исходникам, исправляет дефект, добавляет регрессионный тест, проверяет кандидата и публикует issue и pull request.

## Стек

- TypeScript, Node.js 24+ (в Docker используется Node 26)
- OpenAI Agents SDK (`@openai/agents`), Zod
- pnpm 12.11.2, Vitest, oxlint
- Git и GNU make для проверок приложения incident-lab

## Установка

```bash
git clone https://github.com/sers88/agent-engineering-project-453.git
cd agent-engineering-project-453
pnpm install --frozen-lockfile
```

Для сборки и запуска в Docker:

```bash
docker build -t incident-agent .
docker run --rm -p 8080:8080 -e OPENAI_API_KEY incident-agent
```

Или через Compose (ключи берутся из окружения оболочки и не записываются в файлы):

```bash
docker compose up --build
```

В образе есть Node 26, pnpm 12.11.2, git, make и заранее заполненное хранилище зависимостей incident-lab в `/opt/incident-pnpm-store`.

## Переменные окружения

Для живой модели:

- `OPENAI_API_KEY` для провайдера `openai`;
- `MODEL_API_KEY` для совместимого провайдера, адрес Chat Completions API задаётся полем `model.baseUrl` во входном JSON.

Для бесплатной локальной модели через Docker Model Runner ключ не нужен: подойдёт любое непустое значение `MODEL_API_KEY`, например `not-needed`.

### Бесплатная локальная модель

Docker Desktop содержит Docker Model Runner, который поднимает OpenAI-совместимый Chat Completions API без регистрации и оплаты:

```bash
docker desktop enable model-runner --tcp=12434 --gpu enable
docker model pull hf.co/unsloth/Qwen3-8B-GGUF:Q4_K_M
docker model configure --context-size 32768 huggingface.co/unsloth/qwen3-8b-gguf:Q4_K_M
export MODEL_API_KEY=not-needed
node src/cli.ts examples/run-local.json --dry-run
```

`examples/run-local.json` рассчитан на Qwen3 8B с `temperature: 0`. Модель работает локально, платный ключ и интернет для инференса не требуются. Адрес `http://localhost:12434/engines/v1` используется при запуске на хосте, для контейнера Docker Desktop указывается `http://model-runner.docker.internal/engines/v1`. Compose по умолчанию передаёт `MODEL_API_KEY=not-needed`, если переменная не задана. Перед `make test` и `make lint` агент форматирует изменённые файлы приложения через `pnpm exec oxfmt`.

Для публикации в GitHub: `GITHUB_TOKEN`, `GH_TOKEN` или авторизация `gh auth token`. Токен не попадает в модель, состояние и артефакты. При указанном `github.apiBase` токен не передаётся.

Для полного прохода на своей машине без Docker путь к хранилищу pnpm задаётся переменной `APP_PNPM_STORE`, иначе используется `var/pnpm-store`.

## Стенд и нагрузка incident-lab

Стенд и нагрузка живут в отдельном репозитории приложения (`incident-lab`). Из его каталога:

```bash
RELEASE=$(git rev-parse HEAD) RUN_ID=first-run make up
RUN_ID=first-run make traffic
make events
```

Приложение откроется на `http://localhost:8080` (при занятом порте: `APP_PORT=8088 make up`). События и журналы появятся в `var/events.jsonl` и `var/requests.jsonl`. Событие ошибки сопоставляется с запросом по `tags.request_id`, `tags.run_id` и `tags.route`; поле `release` равно SHA приложения. Остановка стенда: `make down`, очистка данных: `make reset`.

Собрать вход для workflow из первого события маршрута `/api/search`:

```bash
node -e '
const fs = require("fs");
const events = fs.readFileSync("../incident-lab/var/events.jsonl", "utf8")
  .trim().split(/\r?\n/).map((line) => JSON.parse(line));
const event = events.find((item) => item.tags?.route === "/api/search");
const input = {
  repository: { url: "https://github.com/USER/incident-lab", ref: event.release },
  event,
  model: { provider: "openai", id: "gpt-4.1-mini" },
  github: { repository: "USER/incident-lab", base: "main" },
  statePath: "var/state.json",
  phase: "repair",
  config: { timeoutMs: 600000 }
};
fs.writeFileSync("var/run-input.json", JSON.stringify(input, null, 2));
'
```

## Запуск workflow

CLI принимает файл входа (как `examples/run-input.json`) и печатает результат в JSON:

```bash
node src/cli.ts var/run-input.json
node src/cli.ts var/run-input.json --phase investigate
node src/cli.ts examples/run-input.json --dry-run
```

То же через `make`:

```bash
make run INPUT=var/run-input.json
```

Для локальной проверки без Docker используйте подставной GitHub из задания:

```bash
npx @hexlet/agent-engineering-incident-agent-server start --repo ../incident-lab
```

Его адрес передаётся в `github.apiBase`. В режиме быстрой проверки репозиторий передаётся словарём `repository.files`, а модель имеет `provider: "scripted"` с массивом `replies`. Для полного локального прохода с `--repo` используйте `repository.url` с локальным путём и `ref`, равным SHA копии.

Другой способ запуска — HTTP-сервер:

```bash
HOST=0.0.0.0 PORT=8080 pnpm start
```

или `make start`. Сервер принимает `POST /check` с JSON-запросом, содержащим `operation`:

- `ingest` — разбор JSONL событий и группировка в инциденты;
- `tools` — выполнение вызовов инструментов в отдельной рабочей копии;
- `investigate` — этап расследования с моделью и read-only инструментами;
- `publish_issue` — публикация issue по проверенному отчёту;
- `run` — полный workflow (`phase`: `investigate`, `repair` или `ci`).

Пример запроса для `run` из файла `var/run-input.json`:

```bash
node -e '
const fs = require("fs");
const input = JSON.parse(fs.readFileSync("var/run-input.json", "utf8"));
fs.writeFileSync("var/check-request.json", JSON.stringify({ operation: "run", input }));
'
curl -sS -X POST http://localhost:8080/check \
  -H 'Content-Type: application/json' \
  --data-binary @var/check-request.json
```

Для повторной проверки CI без вызова модели используйте сохранённый `statePath`:

```bash
node src/cli.ts var/run-input.json --phase ci
```

## Проверки

```bash
make setup
make lint
make test
```

Тесты используют подставную модель (`provider: "scripted"`) и проходят через тот же Runner и инструменты, что и живой запуск.

## Документация

Контракт операций, форматов и кодов отказа находится в [docs/contracts.md](docs/contracts.md). Итоговый отчёт о выполнении проекта — в [reports/final.md](reports/final.md).
