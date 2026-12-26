# Оценка и улучшение агента

[![hexlet-check](https://github.com/sers88/agent-engineering-project-457/actions/workflows/hexlet-check.yml/badge.svg)](https://github.com/sers88/agent-engineering-project-457/actions)

Корпус инцидентов, независимые грейдеры и раннер эвалов для агента разбора инцидентов магазина incident-lab. Модельный судья сопоставляется с ручными оценками, изменения агента проверяются в воспроизводимых экспериментах.

Учебный проект Хекслета: https://ru.hexlet.io/programs/agent-engineering

## Стек

- TypeScript, Node.js 26, pnpm, Vitest, oxlint
- OpenAI Agents SDK, Zod
- Docker, Docker Model Runner (локальная модель Qwen3 8B)

## Версии

| Что | Где | SHA |
| --- | --- | --- |
| Агент из первого проекта | https://github.com/sers88/agent-engineering-project-453 | `335c03ab8f5c5d4861948af8b310fc3df0fce7dc` |
| Базовая версия в этом репозитории | коммит `chore: import agent from project 453` | `e553b277828707ae972f6c80cee58c16802509b0` |
| Приложение с воспроизводимой ошибкой | https://github.com/sers88/incident-lab | `cd38695ed7383f3c68b64295f33df7f0548693a5` |

Контракт второго проекта лежит в `docs/contracts.md`, примеры в `examples/`. Контракт и README первого проекта сохранены в `docs/agent-453/`, вход агента из первого проекта в `examples/run-input-453.json`.

## Установка

```bash
git clone https://github.com/sers88/agent-engineering-project-457.git
cd agent-engineering-project-457
make setup
```

Модель запускается локально через Docker Model Runner, ключ не нужен:

```bash
docker desktop enable model-runner --tcp=12434
docker model pull hf.co/unsloth/Qwen3-8B-GGUF:Q4_K_M
export MODEL_API_KEY=not-needed
```

Для публикации в GitHub нужен `GITHUB_TOKEN`. Токен передаётся через окружение и не попадает в модель, состояние и артефакты.

## Команды

```bash
make setup   # зависимости
make lint    # tsc --noEmit && oxlint .
make test    # vitest run
make start   # POST /check и GET /health на HOST:PORT (по умолчанию 0.0.0.0:8080)
make run INPUT=examples/run-local.json
```

## Воспроизведение

Агент запускается в своём Docker-образе: там есть Node 26, `make`, git и заранее собранное хранилище зависимостей incident-lab.

1. Поднять приложение на исходном SHA и дать нагрузку:

```bash
cd ../incident-lab
RELEASE=$(git rev-parse HEAD) RUN_ID=base-run make up
RUN_ID=base-run make traffic
# события SDK: var/events.jsonl
```

2. Собрать образ агента и выполнить локальный проход без публикации:

```bash
cd ../agent-engineering-project-457
docker build -t incident-agent-457 .
docker run --rm -e MODEL_API_KEY=not-needed \
  -v "$PWD/runs/baseline:/in:ro" \
  -v "$PWD/../incident-lab:/repos/incident-lab:ro" \
  incident-agent-457 sh -c "git config --global --add safe.directory '*' && node src/cli.ts /in/search-dry-run.input.json --dry-run"
```

3. Живой проход с issue и PR: тот же запуск с входом `runs/baseline/search-live.input.json` и переменной `GITHUB_TOKEN`.

## Эвалы

Операции `POST /check`: `grade`, `judge`, `calibrate`, `suite`, `compare` (контракт в `docs/contracts.md`). Код лежит в `src/evals/`, командная утилита — `src/eval-cli.ts`.

| Что | Где |
| --- | --- |
| Корпус, разметка, разделение | `evals/` (описание в `evals/README.md`) |
| Грейдер и независимая проверка поведения | `src/evals/grade.ts`, `src/evals/probe.ts` |
| Таблица принятия грейдера | `reports/grader-acceptance/table.md` |
| Судья и калибровка | `src/evals/judge.ts`, `reports/judge-calibration.md` |
| Конфигурации экспериментов | `evals/configs/` |
| План и итоговый отчёт | `reports/experiment-plan.md`, `reports/final-report.md` |
| Результаты прогонов | `runs/suites/<config>/result.json` |

Команды выполняются в образе агента (`docker build -t incident-agent-457 .`), с примонтированными репозиторием приложения и каталогом результатов:

```bash
RUN="docker run --rm -e MODEL_API_KEY=not-needed -v $PWD/runs/suites:/app/runs/suites -v $PWD/../incident-lab:/repos/incident-lab:ro incident-agent-457"

# таблица принятия грейдера на правильных и испорченных результатах
$RUN node src/eval-cli.ts acceptance --out reports/grader-acceptance

# повторные попытки: 3 повтора на случай, только рабочая часть корпуса
$RUN node src/eval-cli.ts suite --split dev --cases search-base,cart-saved --repeats 3 \
  --config evals/configs/baseline.json --out runs/suites/baseline

# все эксперименты по очереди (чередование конфигураций по номеру повтора)
$RUN sh evals/run-experiments.sh

# парное сравнение
node src/eval-cli.ts compare --left runs/suites/baseline/result.json \
  --right runs/suites/exp1-generic-instructions/result.json --out runs/compare/exp1.json

# отложенная часть, один раз для выбранной конфигурации
$RUN node src/eval-cli.ts suite --split holdout --final --repeats 1 \
  --config evals/configs/baseline.json --out runs/suites/holdout-final
```

После остановки раннера частичный результат лежит в `runs/suites/<name>/checkpoint.json`: он перезаписывается после каждой попытки.

## Базовый проход

Событие поиска `/api/search` (`Missing required search parameter q`) из `evals/events/cd38695.jsonl`.

- Локальный проход: `runs/baseline/search-dry-run.json`. Итог `stop=DRY_RUN`, изменены `public/api.js` и `tests/regression.test.ts`. Регрессионный тест падает на исходной версии, после исправления целевой сценарий и соседние (каталог, корзина, купон) проходят. 14 обращений к модели.
- Живой проход: `runs/baseline/search-live.json`.
  - Issue: https://github.com/sers88/incident-lab/issues/4
  - PR: https://github.com/sers88/incident-lab/pull/5
  - CI: https://github.com/sers88/incident-lab/actions/runs/51974780515 (success на коммите `2392d1411deaa7912c3a99e5c033d1bc54c15f12`, запись в `runs/baseline/search-live.ci.json`)
  - Опубликованные SHA: commit `2392d1411deaa7912c3a99e5c033d1bc54c15f12`, tree `d09db2e7d72d5b9148288d87aac3a3978f918f02`. Результат запуска сохранён со `stop=CI_PENDING`: CI завершился позже окна ожидания агента. Статус можно перечитать без модели командой с `--phase ci` и томом состояния `-v incident-state:/state`.

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.
