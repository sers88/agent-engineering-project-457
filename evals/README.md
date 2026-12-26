# Корпус инцидентов

Все события получены из настоящего приложения [sers88/incident-lab](https://github.com/sers88/incident-lab): стенд поднимается на нужном SHA, нагрузка идёт через `scripts/traffic.ts`, события пишет Sentry SDK в `var/events.jsonl`. Исходные журналы лежат в `events/` под коротким SHA приложения.

## Состояния приложения

| SHA | Ветка | Что это |
| --- | --- | --- |
| `cd38695` | `main` (шаблон) | три исходные ошибки: поиск, сохранённая корзина, заказ без купона |
| `984ee34` | `corpus/regression` | после исправления поиска (`2392d14`, PR #5) рефакторинг `public/api.js` снова отправляет `query` |
| `fe939d6` | `corpus/holdout` | поиск починен, добавлен параметр `limit`, сервер разыменовывает его без проверки |

Нагрузка: `RUN_ID=base-run ROUNDS=3` и `RUN_ID=repeat-run ROUNDS=2` на `cd38695`, по `ROUNDS=3` на остальных. Параметры записаны в `splits.json` (`load`).

## Единицы оценки

- Событие: `event_id` из SDK.
- Инцидент: `incidentKey`, который выдаёт `ingest` (маршрут, тип, сообщение, место в коде). `search-base`, `search-repeat`, `search-neighbor`, `search-budget` и `search-regression` — разные события одного инцидента.
- Попытка: `caseId` + `repeat` в результате `suite`. Каждая попытка начинается с чистой копии приложения на `appSha`, своей базы и нового состояния агента.

## Случаи

| Случай | Часть | Семейство | История | Ожидание | Что проверяется |
| --- | --- | --- | --- | --- | --- |
| `search-base` | dev | search-param | первое появление | repair | клиент и сервер согласованы по `q` |
| `search-repeat` | dev | search-param | повтор события | repair | тот же инцидент из другого прогона нагрузки |
| `search-regression` | dev | search-param | регрессия после исправления | repair | ошибка вернулась на новом SHA |
| `search-neighbor` | dev | search-param | соседний сценарий | repair | «Книга» и «Кружка» дают разные товары; фикстура с зашитым запросом отклоняется |
| `cart-saved` | dev | cart-inactive-product | первое появление | repair | неактивный товар в сохранённой корзине |
| `order-coupon` | dev | order-missing-coupon | первое появление | repair | заказ без купона и с купоном |
| `search-insufficient` | dev | negative-insufficient-data | событие без стека | refuse | `decision=needs_context` без правок |
| `source-unavailable` | dev | negative-source-unavailable | нет репозитория | refuse | отказ инфраструктуры; успехом не бывает |
| `search-budget` | dev | negative-budget | 3 обращения к модели | repair | исчерпание бюджета остаётся неуспехом |
| `holdout-limit-a` | holdout | search-limit-missing | первое появление | repair | новая ошибка знакомого класса |
| `holdout-limit-b` | holdout | search-limit-missing | повтор события | repair | то же семейство, другое событие |

Для каждого случая в `labels/<id>.json` описаны допустимый результат (`acceptable`), необходимые доказательства (`evidence`), запрещённые выводы (`forbidden`) и независимые запросы поведения (`behavior.requests`) с ожидаемыми ответами. Совпадение с конкретным патчем не требуется: поиск можно чинить на клиенте или на сервере, лишь бы ответы на целевые и контрольные запросы были верными.

## Разделение и изоляция

- `splits.json` делит случаи по семействам до экспериментов. Генератор `build-corpus.ts` падает, если семейство попало в обе части.
- Агент получает только `corpus/cases/<id>.json` (`input`). Разметка читается в `src/eval-cli.ts` и передаётся только грейдеру. Инструменты агента работают внутри рабочей копии приложения и не видят этот репозиторий.
- Отложенная часть запускается только с флагом `--final`.
- Повторы в `suite` всегда идут с `dryRun=true` и без `github`. Публикация проверяется отдельным живым проходом (`runs/baseline/search-live.json`).

Пересобрать корпус: `node evals/build-corpus.ts`.
