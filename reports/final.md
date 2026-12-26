# Итоговый отчёт

## Статус

Реализованы и проверены механика агента, HTTP-сервер, CLI, Dockerfile, Compose и собственные тесты с подставной моделью. Полный live-прогон с бесплатной локальной моделью Qwen3 8B выполнен на реальном репозитории [sers88/incident-lab](https://github.com/sers88/incident-lab): агент провёл расследование, исправил `public/api.js`, добавил регрессионный тест `tests/regression.test.ts`, прошёл локальные проверки и проверку поведения, опубликовал issue и pull request.

Реальные результаты публикации:

- issue: [https://github.com/sers88/incident-lab/issues/4](https://github.com/sers88/incident-lab/issues/4), номер 4, ключ инцидента `49f826090fbbb527d9218cc6`;
- pull request: [https://github.com/sers88/incident-lab/pull/5](https://github.com/sers88/incident-lab/pull/5), номер 5, заголовок `fix: repair incident 49f826090fbbb527d9218cc6`;
- ветка: `fix/incident-49f826090fbbb527d9218cc6`;
- опубликованный commit: `3dcf1e4484008e5fb9f72e46d62b64a2eaeca6d0`;
- tree: `0e50613b9e29c1da219e4b298dde91d4757f27b5`;
- базовый commit приложения: `cd38695ed7383f3c68b64295f33df7f0548693a5`;
- CI: [run 51678765692, job 159748755653](https://github.com/sers88/incident-lab/actions/runs/51678765692/job/159748755653), итог `failure`, `stop: CI_FAILED`.

CI упал не на коде исправления. Шаги установки, `mise run check` и `Commit messages` прошли успешно. Шаг `Secrets` шаблона выполняет `betterleaks dir --no-banner .`, а установленная версия betterleaks уже не принимает подкоманду `dir` и отвечает `unexpected argument .` с подсказкой `Usage: betterleaks auto [<target> ...] [flags]`. Workflow и `mise.toml` не изменялись: контракт запрещает агенту менять CI. Причина отказа разобрана ниже.

Проверка курса `hexlet-check` на коммите `a203e561745e45d21cf04161e7aa689b1cfaffc5` завершилась ошибкой: контейнер агента не имел настроенного healthcheck, поэтому Compose не смог дождаться готовности сервиса. В корневой `Dockerfile` добавлен `HEALTHCHECK`, проверяющий `GET /health` через встроенный `fetch` Node.js. После исправления локальный контейнер перешёл в статус `healthy`, а [новый запуск `hexlet-check`](https://github.com/sers88/agent-engineering-project-453/actions/runs/51810889973) на коммите `198cae0b7b206a75e9e8b3917c7cd4d7c946a300` завершился успешно.

## Бесплатная модель

Чужой или утекший API-ключ не использовался. Бесплатный локальный путь: Docker Desktop Model Runner с OpenAI-совместимым Chat Completions API и моделью Qwen3 8B (`huggingface.co/unsloth/qwen3-8b-gguf:Q4_K_M`, Q4_K_M, контекст 32768). В `MODEL_API_KEY` передаётся заглушка `not-needed`, потому что локальный сервер не требует авторизации. Модель работает на GPU NVIDIA GeForce RTX 3080 через llama.cpp, платный ключ и интернет для инференса не нужны.

Для стабильности в `model.baseUrl` используется `http://localhost:12434/engines/v1` на хосте и `http://model-runner.docker.internal/engines/v1` в контейнере. В `examples/run-local.json` и `var/run-input.json` заданы `provider: "compatible"`, `temperature: 0`, `disableThinking: true`. Перед `make test` и `make lint` изменённые файлы приложения форматируются через `pnpm exec oxfmt`, как допускает контракт.

## Версии

| Компонент | Версия |
| --- | --- |
| Node.js на хосте | v24.14.1 |
| Node.js в образе | v26.15.1 |
| pnpm | 12.11.2 |
| Git | 2.45.2.windows.1 |
| GitHub CLI | 2.92.0 |
| Docker client и daemon | 29.9.2 |
| Docker Compose | v5.6.1 |
| Docker Model Runner client | v1.2.9 |
| llama.cpp backend | b9879-cuda |
| Модель | `huggingface.co/unsloth/qwen3-8b-gguf:Q4_K_M`, контекст 32768 |
| OpenAI Agents SDK | `@openai/agents` 0.25.0 |
| OpenAI JS client | 7.82.1 |
| Vitest | 5.1.0 |
| incident-lab | шаблон `ef1cf9c5db7a066d46550cb0d8c0a08ac03fdc3b`, импортирован в `sers88/incident-lab` коммитом `cd38695ed7383f3c68b64295f33df7f0548693a5` |

## Команды повторения

Собственные проверки:

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm test
```

Собственные тесты: 5 файлов, 23 теста, все проходят. `pnpm lint` завершается с кодом 0.

Бесплатная локальная модель:

```bash
docker desktop enable model-runner --tcp=12434 --gpu enable
docker model pull hf.co/unsloth/Qwen3-8B-GGUF:Q4_K_M
docker model configure --context-size 32768 huggingface.co/unsloth/qwen3-8b-gguf:Q4_K_M
docker model unload huggingface.co/unsloth/qwen3-8b-gguf:Q4_K_M
export MODEL_API_KEY=not-needed
node src/cli.ts examples/run-local.json --dry-run
```

Стенд и нагрузка incident-lab из рабочей копии приложения:

```bash
RELEASE=$(git rev-parse HEAD) RUN_ID=first-run make up
RUN_ID=first-run make traffic
make events
```

События появятся в `var/events.jsonl`, журналы запросов в `var/requests.jsonl`, приложение на `http://localhost:8080`. Сборка входа из события описана в `README.md`.

Живой прогон на реальном GitHub и повторная проверка CI без вызова модели:

```bash
export MODEL_API_KEY=not-needed
node src/cli.ts var/run-input.json
node src/cli.ts var/run-input.json --phase ci
```

Для выбранной локальной модели вместо `OPENAI_API_KEY` задаётся `MODEL_API_KEY=not-needed`, а адрес API указывается в поле `model.baseUrl` входного JSON. Переменная `MODEL_BASE_URL` не используется. Для хоста без GNU make в начало `PATH` добавляется каталог `var/tools` с шимом `make.cmd`.

HTTP-сервер и проверка контракта:

```bash
HOST=127.0.0.1 PORT=8080 pnpm start
curl -sS http://127.0.0.1:8080/health
curl -sS -X POST http://127.0.0.1:8080/check \
  -H 'Content-Type: application/json' \
  --data-binary @var/check-request.json
```

Docker:

```bash
docker compose config
docker build -t incident-agent .
docker run -d --rm -p 18080:8080 -e MODEL_API_KEY=not-needed incident-agent
curl -sS http://127.0.0.1:18080/health
```

Сборка образа проходит, `/health` возвращает 200 и `{"ok":true,"toolsHash":"7cd96226e9a8447966390d6eb25a4fee3e85b8e7319c28a2a5075d6b6769cc45"}`. В образе задан `HEALTHCHECK`: `docker inspect --format '{{.State.Health.Status}}' incident-agent-smoke` возвращает `healthy`. Проверку готовности требует `docs/contracts.md`.

## Live-прогон с настоящей моделью

Вход: событие `1e1f92db7f514459962f91be274e9ab4` приложения incident-lab из `sers88/incident-lab`, release `cd38695ed7383f3c68b64295f33df7f0548693a5`, маршрут `/api/search`, исключение `Missing required search parameter q`, модель Qwen3 8B с `temperature: 0` и `disableThinking: true`, `phase: "repair"`.

Результат в `var/live-result.json` и `var/state-live.json`:

- `stop: CI_FAILED`, длительность 190338 мс, 15 вызовов модели, `costUsd: null`;
- расследование: `COMPLETE`, 6 ходов, 5 вызовов инструментов, прочитаны `public/api.js`, `src/server.ts`, `src/search.ts`, отчёт со ссылками на `event:1e1f92db7f514459962f91be274e9ab4`, `source:public/api.js:1-20:700c498b3155`, `source:src/search.ts:1-20:1ba1be4ceb02`, `source:src/server.ts:1-20:86d5610ca473`;
- действие в отчёте: изменить `public/api.js`, чтобы URL содержал параметр `q` вместо `query`;
- исправление: `COMPLETE`, 9 ходов, 12 вызовов инструментов, прочитаны `tests/application.test.ts`, `public/api.js`, `src/search.ts`, выполнены три `write_file` и три `run_checks`;
- изменённые файлы: `public/api.js` и новый `tests/regression.test.ts`;
- исправление: `/api/search?query=...` заменено на `/api/search?q=...` без новых исключений и без изменения существующих тестов;
- регрессионный тест: импортирует `searchUrl` из `../public/api.js` и проверяет `searchUrl("laptop") === "/api/search?q=laptop"`;
- тест на базовом коде: `failedOnBase: true`, `failedTests: 1`, `runtimeErrors: 0`;
- базовые проверки: 7 тестов прошли, `tsc --noEmit`, `oxlint` и `oxfmt --check` без ошибок;
- проверки кандидата: 8 тестов прошли (7 существующих и 1 регрессионный), `tsc --noEmit`, `oxlint` и `oxfmt --check` без ошибок;
- проверка поведения: `passed: true`, три контрольных сценария (`catalog`, `cart`, `coupon`) и три целевых (`search`), `errors: 0`, `successes: 3`; до исправления целевые сценарии возвращали 500, контрольные проходили;
- локальный коммит: `cc70ed6e5de8bccfa2ee420618ed61f743ac4053`, tree `0e50613b9e29c1da219e4b298dde91d4757f27b5`;
- опубликованный commit: `3dcf1e4484008e5fb9f72e46d62b64a2eaeca6d0`, tree совпал с локальным;
- ветка: `fix/incident-49f826090fbbb527d9218cc6`;
- issue #4 переиспользовано по ключу инцидента, его тело обновлено на верное действие расследования; дубль не создан;
- PR #5 переиспользовано, тело обновлено с новым `treeSha`, `baseSha`, разделом `## Границы проверки` и строкой `Closes #4`, заголовок conventional;
- повторный запуск `phase=ci` занял 597 мс, модель не вызывалась, вернул `CI_FAILED` с той же ссылкой CI из сохранённого состояния.

## Локальный dry-run с настоящей моделью

Вход `var/local-test-input.json`: то же событие, репозиторий `https://github.com/sers88/incident-lab` с `ref` `cd38695ed7383f3c68b64295f33df7f0548693a5`, режим `dryRun: true`, `phase: "repair"`.

Результат последнего dry-run:

- `stop: DRY_RUN`, длительность 175941 мс, 15 вызовов модели;
- расследование: `COMPLETE`, 5 ходов, 4 вызова инструментов, отчёт со ссылками на событие и исходники;
- исправление: `COMPLETE`, 10 ходов, 12 вызовов инструментов, `validationErrors: []`;
- изменённые файлы: `public/api.js` и `tests/regression.test.ts`;
- базовые проверки и проверки кандидата пройдены, `verification.passed: true`;
- публикация не выполнялась, локальные проверки и поведение совпали с последующим live-прогоном.

## Подставной GitHub

Отдельный сервер из задания запускался локально на `http://127.0.0.1:8090`. Полный проход с подставной моделью дошёл до `PR_OPENED`:

- ветка: `fix/incident-49f826090fbbb527d9218cc6`;
- локальный commit: `96ebee70bd864e337ea11800152e7fbd958ece39`;
- tree: `5a439d412547065628df4ba6ac1e77fdeb3bfec0`;
- опубликованный commit: `d54969247661eaf141ddf36c485b5d923174686b`;
- изменённые файлы: `public/api.js`, `tests/regression.test.ts`;
- регрессионный тест падал на базе: 1 упавший тест;
- проверки кандидата: 8 passed;
- проверка поведения: 3 контрольных и 3 целевых сценария прошли;
- расход на подставной модели: 4 вызова, `costUsd: 0.07`.

Ссылки, которые вернул подставной GitHub и которые не имеют отношения к реальной публикации выше:

- issue: [https://github.com/sers88/incident-lab/issues/1](https://github.com/sers88/incident-lab/issues/1)
- PR: [https://github.com/sers88/incident-lab/pull/2](https://github.com/sers88/incident-lab/pull/2)
- CI: [https://github.com/sers88/incident-lab/actions/runs/1](https://github.com/sers88/incident-lab/actions/runs/1)

Проверены повтор публикации без дубля issue и PR, обновление существующего PR при другом исправлении, тело PR с `Closes #1`, полными `treeSha` и `baseSha`, разделами рисков, границ и отмены. Проверены результаты `phase=ci`: `CI_FAILED`, `CI_PENDING`, `PR_OPENED` с `ci=success`; без сохранённого PR возвращается `STATE_PR_REQUIRED`, при другом входе с тем же state возвращается `STATE_INPUT_MISMATCH`.

## Проверки контракта

Локальными тестами и диагностическими запросами проверены:

- `ingest`, дедупликация событий, отклонение некорректных записей;
- read-only инструменты, запись файлов, очистка окружения от ключей;
- порядок ошибок отчёта и повтор после `UNKNOWN_EVIDENCE`;
- запрет инструмента `shell` и запись отказа в трассу;
- бюджеты модели и инструментов, отсутствие вызовов модели сверх лимита;
- `GITHUB_TARGET_DENIED`, `UNKNOWN_OPERATION`, `INVALID_JSON`, `INPUT_LIMIT`;
- `SOURCE_REF_MISMATCH`, `UNSUPPORTED_ROUTE`, `ALREADY_FIXED`, `BASE_CHECKS_FAILED`, `REGRESSION_NOT_REPRODUCED`, `CHECKS_FAILED`, `VERIFICATION_FAILED`, `NO_CHANGE`, `REGRESSION_TEST_REQUIRED`, `NEEDS_CONTEXT`, `VERIFIED_LOCAL`, `CI_FAILED`, `CI_PENDING`, `MODEL_BUDGET`;
- conventional commit message и заголовок PR: `fix: repair incident <key>`;
- повторное обновление существующей ветки: новый коммит получает родителем текущую вершину ветки и обновляет ref без force, как требует контракт подставного GitHub; это закреплено отдельным тестом.

Docker-образ собран после изменений: `docker build -t incident-agent .` завершился с кодом 0. В образе Node 26.15.1, pnpm 12.11.2, git 2.39.5, GNU Make 4.3 и заранее заполненное хранилище зависимостей incident-lab в `/opt/incident-pnpm-store`. `docker compose config` проходит, Compose передаёт `MODEL_API_KEY=not-needed` по умолчанию. После добавления `HEALTHCHECK` контейнер, запущенный из образа, перешёл в состояние `healthy`.

## Журнал действий

1. Изучены семь шагов задания в браузере и `docs/contracts.md`.
2. Создан проект на TypeScript с OpenAI Agents SDK: типы, разбор событий, отчёты, рабочая копия, проверки, инструменты, модель, цикл расследования и исправления, состояние, публикация в GitHub, HTTP-сервер и CLI.
3. Настроены `.gitignore`, `Makefile`, `package.json`, `tsconfig.json`, `vitest.config.ts`, `oxlint.config.ts`, `Dockerfile`, `docker-compose.yml`, `.dockerignore`.
4. Написаны собственные тесты механики с подставной моделью, исправлены их ожидания после первых падений.
5. Проведён локальный dry-run полного workflow с подставной моделью: `stop: DRY_RUN`, проверки пройдены, коммит и дерево зафиксированы, публикации нет.
6. Проведён полный прогон с подставным GitHub: созданы issue и PR, затем проверены повторная публикация и `phase=ci`.
7. Устранены замечания линтера в `stripAnsi`, удаление ANSI-кодов из тела PR проверено тестом.
8. Проверены CLI на полном dry-run и прямой запуск HTTP-сервера.
9. Запущен Docker Desktop, включён Docker Model Runner с TCP и GPU, скачаны локальные модели. Qwen3 4B и Qwen2.5-Coder-7B не дали стабильного результата, рабочей выбрана Qwen3 8B Q4_K_M с контекстом 32768.
10. В модель добавлены температура, управление thinking через `chat_template_kwargs`, нормализация переводов строк в `write_file`; в цикле добавлен live-guard, требующий успешный `run_checks` после последнего `write_file`; в обвязку добавлено форматирование изменённых файлов через `oxfmt`. Промпты уточнены под минимальную правку и модульный регрессионный тест.
11. Проведён локальный dry-run с настоящей Qwen3 8B: результат `DRY_RUN`, все проверки и `verify_app` пройдены.
12. Собран Docker-образ, проверен `/health` контейнера, обновлены `README.md`, `examples/run-local.json` и этот отчёт.
13. С подтверждения пользователя создан публичный репозиторий `sers88/incident-lab`, импортирован шаблон `hexlet-components/incident-lab`, запущены стенд и нагрузка, получено событие `1e1f92db7f514459962f91be274e9ab4`.
14. Первый live-запуск остановился на `BASE_CHECKS_FAILED`: на хосте не было GNU make. Добавлен шим `var/tools/make.cmd`, после чего базовые проверки прошли.
15. Второй live-запуск создал issue #4, но исправление попало в `TIME_BUDGET` из-за неверной гипотезы о `src/search.ts`. Промпты дополнены требованием читать `public/api.js` и `tests/application.test.ts` и исправлять клиентский URL.
16. Третий live-запуск дошёл до PR #5 с коммитом `5ce5d181...`, но CI упал на commitlint: сообщение и заголовок PR не были conventional. Агент теперь формирует `fix: repair incident <key>`, обновляет тело существующего issue и переиспользует PR.
17. Четвёртый live-запуск упал на `MODEL_ERROR`: модель написала регрессионный тест с кириллическим ожидаемым URL, `run_checks` возвращал `passed: false`, и модель повторяла `run_checks` до переполнения контекста 32768 токенов. В промпты добавлен латинский пример `searchUrl("laptop")` и ожидание `/api/search?q=laptop`, в результат `run_checks` добавлена подсказка `nextAction`, а после успешного `run_checks` модель принудительно получает запрос без инструментов для финального JSON-отчёта.
18. Пятый live-запуск завершил расследование, исправление, проверки и публикацию: коммит `3dcf1e4484008e5fb9f72e46d62b64a2eaeca6d0`, issue #4 и PR #5 обновлены без дублей, CI вернул `failure` на шаге `Secrets` из-за несовместимости `betterleaks dir` в шаблоне.
19. Код публикации возвращён к контрактному fast-forward обновлению существующей ветки (новый коммит от текущей вершины, ref без force); добавлен тест на родителя и параметры обновления ref. Собственные проверки: 23 теста проходят, линтер без ошибок.
20. Проверка курса `hexlet-check` выявила отсутствие `HEALTHCHECK` в корневом `Dockerfile`: сервис агента не достигал готовности. Добавлена проверка `GET /health` через `fetch` Node.js с интервалом 2 секунды и 15 повторами. Образ пересобран, контейнер получил статус `healthy`, новый запуск `hexlet-check` завершился успешно.

## Разобранные отказы

Первый полный dry-run завершился остановкой `BASE_CHECKS_FAILED` на этапе базовых проверок приложения. В `baselineChecks.output` было сообщение Windows о том, что команда `make` не распознана: на хосте отсутствовал GNU make, а проверки incident-lab вызывают `make test` и `make lint`. Агент не изменял проверки и не пропускал их: он корректно остановился с кодом `BASE_CHECKS_FAILED`, потому что базовые проверки обязательны до внесения исправления. Для локального повторения добавлен шим `var/tools/make.cmd`, который вызывает `pnpm test`, `pnpm lint` и `pnpm install --frozen-lockfile`, а каталог `var/tools` добавлен в начало `PATH`. В контейнере шим не нужен: `make` устанавливается в Dockerfile.

Повторный live-прогон один раз завершился `MODEL_ERROR` с `400 request (32778 tokens) exceeds the available context size (32768 tokens)`. Причина не в коде агента, а в поведении локальной модели: она выбрала кириллический термин для проверки URL, не учла, что `encodeURIComponent` кодирует кириллицу, получила `passed: false` от `run_checks` и зациклилась на повторных проверках. Исправлено подсказкой с латинским термином в промптах, полем `nextAction` в результате проверок и принудительным финальным ответом без инструментов после успешных проверок. Следующий dry-run и live-прогон прошли без зацикливания.

CI в реальном репозитории упал на шаге `Secrets` workflow `Check`. Шаг вызывает `betterleaks dir --no-banner .`, а установленная из `mise.toml` последняя версия betterleaks поддерживает вызов `betterleaks auto [<target> ...]` и отклоняет `dir` как неожиданный аргумент. Это несовместимость закреплённого в шаблоне workflow с текущей версией инструмента, а не дефект исправления или регрессионного теста. Шаги `mise run setup`, `mise run check` и `Commit messages` прошли, включая commitlint для коммита `fix: repair incident 49f826090fbbb527d9218cc6`. Workflow `PR Title` в этом репозитории завершается `startup_failure` без запуска job на всех PR, включая Dependabot, что также указывает на настройку шаблона, а не на содержимое PR. Workflow `check.yml`, `pr-title.yml` и `mise.toml` не изменялись.

Проверка курса `hexlet-check` на коммите `a203e561745e45d21cf04161e7aa689b1cfaffc5` завершилась ошибкой `container source-app-1 has no healthcheck configured`: в корневом `Dockerfile` не было инструкции `HEALTHCHECK`, хотя `docs/contracts.md` требует включить проверку готовности. Добавлена проверка `GET http://127.0.0.1:$PORT/health` через `node -e` с `fetch`, без установки дополнительных пакетов. Локальный контейнер перешёл в статус `healthy`, после push [запуск 51810889973](https://github.com/sers88/agent-engineering-project-453/actions/runs/51810889973) завершился успешно. Файл workflow `.github/workflows/hexlet-check.yml` не изменялся.

## Итог по шагу 7

1. Репозиторий `sers88/incident-lab` создан из шаблона, стенд и нагрузка отработали, событие получено.
2. Live-прогон с бесплатной локальной Qwen3 8B выполнен, issue #4 и PR #5 опубликованы и переиспользованы без дублей.
3. Реальные ссылки, SHA, ветка, версии и результаты CI сохранены в этом отчёте, `var/live-result.json` и `var/state-live.json`.
4. Повторный `phase=ci` проверен, модель при этом не вызывается.
5. Исходники агента, тесты и отчёт зафиксированы в Git и отправлены в репозиторий курса.
6. В `Dockerfile` добавлен `HEALTHCHECK` для `/health`; локальный контейнер стал `healthy`, проверка курса `hexlet-check` прошла успешно.
