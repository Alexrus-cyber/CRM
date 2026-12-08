# Nova CRM

Корпоративная CRM на Next.js 16 (App Router, React 19, TypeScript), Drizzle ORM (SQLite + PostgreSQL), с командным чатом, ИИ-ассистентом, RAG-индексом и локальным десктоп-агентом/оператором.

## Быстрый старт

```bash
cp .env.example .env
# Задайте надёжный CRM_SECRET и при необходимости CRM_ADMIN_PASSWORD
npm ci
node scripts/seed.mjs          # создаст администратора (и сгенерирует пароль, если не задан)
# node scripts/seed.mjs --demo # дополнительно создаст демонстрационную команду и задачи
npm run dev
```

Приложение доступно по адресу `http://localhost:3000`.

## Скрипты

| Команда | Назначение |
| --- | --- |
| `npm run dev` | Запуск dev-сервера Next.js |
| `npm run build` | Production-сборка |
| `npm run start` | Запуск собранного приложения |
| `npm run typecheck` | Проверка типов TypeScript (`tsc --noEmit`) |
| `npm run lint` | Проверка ESLint |
| `npm test` | Запуск Vitest (Node + UI jsdom) |
| `node scripts/seed.mjs` | Инициализация администратора (и `--demo` с тестовыми данными) |
| `node scripts/db-sync.mjs` | Синхронизация между SQLite и PostgreSQL (`status`, `pg2sqlite`, `sqlite2pg`) |

## Архитектура

- `src/db/schema.ts`, `drizzle/` — каноническая схема (32 таблицы) и версионированные SQL-миграции (`0001_baseline.sql`, `0002_audit_security_and_perf.sql`).
- `src/db/migrate.mjs` — единый идемпотентный раннер миграций для PostgreSQL и SQLite (с трансляцией DDL, индексами, FTS5/tsvector и переносом устаревших данных).
- `src/db/repos/*` — доменные репозитории (`users`, `tasks`, `chat`, `ai`, `agent`), экспортируемые через `src/db/repo.ts`.
- `src/lib/crypto.ts` — SHA-256 хэширование токенов сессий и AES-256-GCM шифрование API-ключей, GitHub-токенов и секретов ботов.
- `src/lib/storage.ts` — файловое хранилище вложений чата и скриншотов Оператора (`CRM_STORAGE_DIR`) с защитой от path traversal.
- `src/lib/permissions.ts` — централизованная матрица ролей и возможностей.
- `src/lib/rateLimit.ts` — защита логина и API лаунчера (`429 Retry-After`).
- `src/lib/validation.ts` — централизованные `zod`-схемы входных данных.
- `src/proxy.ts` — пограничная проверка cookie/Bearer-сессий перед страницами и API.
- `agent/` — локальный HTTP-агент (`agent.py`), изолированная песочница (`sandbox.py`), инспектор браузера (`browser_inspector.py`), генератор документов (`fileforge.py`) и десктопный Оператор (`desktop_operator.py`).
- `launcher/` — кроссплатформенный CLI/GUI лаунчер для входа в CRM и запуска локальных агентов.

## Запуск в Docker

```bash
cp .env.example .env
# Заполните CRM_SECRET и CRM_ADMIN_PASSWORD в .env
docker compose up --build -d
# Или вместе с PostgreSQL:
DB_DIALECT=postgres DATABASE_URL=postgres://crm:crm_dev_password@postgres:5432/crm docker compose --profile postgres up --build -d
```

## Выгрузка закрытых задач в 1С

CRM отдаёт данные листа «Закрытые задачи» через `GET /api/integrations/1c/v1/closed-tasks`. На сервере CRM задайте `CRM_1C_EXPORT_TOKEN` в `.env` и перезапустите CRM. Клиент 1С передаёт тот же токен в заголовке `Authorization: Bearer <токен>` и обращается к CRM по HTTPS.

`from` и `to` ограничивают диапазон по полю «Срок» включительно, в формате `YYYY-MM-DD`. Оба параметра необязательны. `limit` задаёт размер страницы от 1 до 500 (по умолчанию 100). В ответе приходят `items` и `nextAfterId`. Для следующей страницы передайте `nextAfterId` как `afterId` с теми же фильтрами. Значение `null` означает конец выборки. При отсутствии записей API возвращает `200` с пустым массивом.

| Колонка Excel | Поле JSON | Тип |
| --- | --- | --- |
| Название | `title` | строка |
| Исполнитель | `assigneeName` | строка |
| Создатель | `authorName` | строка |
| Контрагент | `counterpartyName` | строка или `null` |
| ИНН | `counterpartyInn` | строка или `null` |
| КПП | `counterpartyKpp` | строка или `null` |
| Срок | `deadline` | `YYYY-MM-DD` |
| Срок, ч | `hours` | число |
| План по дням | `planDays` | целое число |
| Дата выполнения | `completedAt` | ISO 8601 или `null` |
| Дата закрытия | `closedAt` | ISO 8601 или `null` |
| Дедлайн (план) | `plannedDeadline` | `YYYY-MM-DD` |
| Выполнена в срок | `onTime` | логическое значение |

Поле `id` содержит числовой ID задачи в CRM. В 1С используйте его как внешний ключ для создания или обновления записи. Каждый плановый запуск начинайте с первой страницы нужного диапазона. Курсор `afterId` действует внутри одной выгрузки. Так в следующий запуск попадут и задачи с меньшими ID, закрытые или исправленные позднее. API возвращает текущий список закрытых задач. Если задачу открыли заново или удалили, она перестаёт появляться в выдаче. Запросы API не помечают задачи как выгруженные в Excel.

## Проверки Python-агента и лаунчера

```bash
python3 -m unittest discover -s agent/tests -v
python3 agent/agent.py --self-test
python3 agent/desktop_operator.py --self-test
python3 -m launcher --self-test
```

Дополнительная документация: [DATABASES.md](./DATABASES.md), [ROLES.md](./ROLES.md), [AI_CHAT.md](./AI_CHAT.md), [CHAT.md](./CHAT.md), [PERFORMANCE.md](./PERFORMANCE.md).
