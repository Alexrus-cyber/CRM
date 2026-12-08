import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { readSheet } from "read-excel-file/node";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getCurrentUser: async () => ({ id: 1, role: "super_admin" }) }));

const dir = mkdtempSync(join(tmpdir(), "crm-one-c-export-"));
const token = "test-only-integration-token";
let api: typeof import("@/app/api/integrations/1c/v1/closed-tasks/route");
let excel: typeof import("@/app/api/tasks/export/route");
let db: typeof import("@/db");

beforeAll(async () => {
  vi.stubEnv("DB_DIALECT", "sqlite");
  vi.stubEnv("SQLITE_PATH", join(dir, "crm.sqlite"));
  vi.stubEnv("CRM_1C_EXPORT_TOKEN", token);
  db = await import("@/db");
  api = await import("@/app/api/integrations/1c/v1/closed-tasks/route");
  excel = await import("@/app/api/tasks/export/route");
  await db.q(sql`insert into users (id, email, password_hash, name) values
    (1, 'author@example.com', 'x', 'Автор'), (2, 'assignee@example.com', 'x', 'Исполнитель')`);
  await db.q(sql`insert into counterparties (id, name, inn, kpp) values (1, 'Компания', '0102030405', '001020304')`);
  await db.q(sql`insert into tasks (id, title, assignee_id, author_id, counterparty_id, deadline,
      hours, status, created_at, completed_at, closed_at) values
    (1, 'Первая', 2, 1, 1, '2026-12-07', 9, 'closed', '2026-12-04T17:00:00Z',
      '2026-12-07T20:30:00Z', '2026-12-08T00:00:00Z'),
    (2, 'Открытая', 2, 1, null, '2026-12-07', 0, 'new', '2026-12-04T17:00:00Z', null, null),
    (3, 'Вторая', 2, 1, null, '2026-12-07', 0, 'closed', '2026-12-04T17:00:00Z', null,
      '2026-12-07T20:00:00Z'),
    (4, 'За пределами периода', 2, 1, null, '2026-12-08', 0, 'closed', '2026-12-04T17:00:00Z', null,
      '2026-12-08T18:00:00Z')`);
});

afterAll(() => {
  vi.unstubAllEnvs();
  const sqlite = (globalThis as { __crmSqlite?: { close(): void } }).__crmSqlite;
  sqlite?.close();
  rmSync(dir, { recursive: true, force: true });
});

function readApi(query = "", bearer = token) {
  return api.GET(new Request(`https://crm.example.com/api/integrations/1c/v1/closed-tasks${query}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  }));
}

it("requires the integration token and validates dates and pagination", async () => {
  expect((await readApi("", "wrong-token")).status).toBe(401);
  for (const query of ["?from=2026-02-30", "?from=2026-12-08&to=2026-12-07", "?limit=501", "?afterId=-1"]) {
    expect((await readApi(query)).status).toBe(400);
  }
});

it("exports the Excel fields, pages by ID, and leaves the manual export available", async () => {
  const range = "?from=2026-12-07&to=2026-12-07";
  const first = await readApi(`${range}&limit=1`);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ items: [{
    id: 1,
    title: "Первая",
    assigneeName: "Исполнитель",
    authorName: "Автор",
    counterpartyName: "Компания",
    counterpartyInn: "0102030405",
    counterpartyKpp: "001020304",
    deadline: "2026-12-07",
    hours: 9,
    planDays: 2,
    completedAt: "2026-12-07T20:30:00.000Z",
    closedAt: "2026-12-08T00:00:00.000Z",
    plannedDeadline: "2026-12-08",
    onTime: true,
  }], nextAfterId: 1 });

  const second = await readApi(`${range}&limit=1&afterId=1`);
  expect(await second.json()).toEqual({ items: [expect.objectContaining({
    id: 3, completedAt: null, counterpartyInn: null, onTime: true,
  })], nextAfterId: null });
  expect(await (await readApi(`${range}&afterId=3`)).json()).toEqual({ items: [], nextAfterId: null });

  const workbook = await excel.GET(new Request(`https://crm.example.com/api/tasks/export${range}`));
  expect(workbook.status).toBe(200);
  const [headers, , firstTask] = await readSheet(Buffer.from(await workbook.arrayBuffer()), "Закрытые задачи");
  expect(headers).toHaveLength(13);
  expect(firstTask).toEqual([
    "Первая", "Исполнитель", "Автор", "Компания", "0102030405", "001020304", "07.12.2026", 9, 2,
    expect.stringContaining("23:30"), expect.stringContaining("03:00"), "08.12.2026", "Да",
  ]);
});
