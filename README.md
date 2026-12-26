# Оценка и улучшение агента

[![hexlet-check](https://github.com/sers88/agent-engineering-project-457/actions/workflows/hexlet-check.yml/badge.svg)](https://github.com/sers88/agent-engineering-project-457/actions)

Соберите корпус инцидентов, независимые грейдеры и раннер эвалов своего агента. Сопоставьте модельного судью с ручными оценками и проверьте два изменения агента в воспроизводимых экспериментах.

Учебный проект Хекслета: https://ru.hexlet.io/programs/agent-engineering


## Стек

- TypeScript, Node 24+/26, pnpm, Vitest, oxlint, OpenAI Agents SDK

## Происхождение агента

- Источник: https://github.com/sers88/agent-engineering-project-453
- SHA перенесённой версии: `335c03ab8f5c5d4861948af8b310fc3df0fce7dc`
- Способ: `git archive` отслеживаемых файлов, без `.git/`, `node_modules/`, ключей и журналов.
- Конфликты имён: контракт и примеры стартера сохранены. Контракт и README первого проекта лежат в `docs/agent-453/`, вход агента — `examples/run-input-453.json`.
- Приложение: https://github.com/sers88/incident-lab (из шаблона hexlet-components/incident-lab), исходный SHA с ошибкой `cd38695ed7383f3c68b64295f33df7f0548693a5`.
- Базовый коммит до изменений агента, разметки и грейдеров: см. `git log` по сообщению `chore: import agent from project 453` (SHA дописывается следующим коммитом).

## Команды

```bash
make setup   # pnpm install --frozen-lockfile
make lint    # tsc --noEmit && oxlint .
make test    # vitest run
make start   # HTTP-сервер POST /check, GET /health на HOST:PORT (0.0.0.0:8080)
make run INPUT=examples/run-local.json   # полный проход агента
```

Модель по умолчанию — локальная Qwen3 8B через Docker Model Runner, подробности в `docs/agent-453/README.md`.

## Установка

<!-- Опишите установку: клонирование, зависимости, переменные окружения -->

```bash
git clone https://github.com/sers88/agent-engineering-project-457.git
cd agent-engineering-project-457
```

## Использование

<!-- Добавьте примеры запуска и запись asciinema — именно это смотрит работодатель -->

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.

