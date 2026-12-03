import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crm-launcher-team-"));
process.env.SQLITE_PATH = path.join(dir, "crm.sqlite");
process.env.DATABASE_URL = "";

let db: typeof import("@/db");
let repo: typeof import("@/db/repo");
let auth: typeof import("@/lib/auth");
let teamRoute: typeof import("@/app/api/launcher/team/route");
let superToken = "";
let managerToken = "";
let employeeToken = "";
let superId = 0;
let managerId = 0;
let employeeId = 0;

beforeAll(async () => {
  db = await import("@/db");
  repo = await import("@/db/repo");
  auth = await import("@/lib/auth");
  teamRoute = await import("@/app/api/launcher/team/route");
  await db.getDb();
  await db.q(sql`
    insert into users (email, password_hash, name, role, is_bot, can_use_agent, can_use_operator, created_at, updated_at)
    values
      ('launcher-team-super@example.com', 'x', 'Главный администратор', 'super_admin', 0, 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      ('launcher-team-manager@example.com', 'x', 'Менеджер', 'manager', 0, 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      ('launcher-team-employee@example.com', 'x', 'Сотрудник', 'user', 0, 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `);
  superId = Number((await db.q1<{ id: number }>(sql`select id from users where email = 'launcher-team-super@example.com'`))?.id);
  managerId = Number((await db.q1<{ id: number }>(sql`select id from users where email = 'launcher-team-manager@example.com'`))?.id);
  employeeId = Number((await db.q1<{ id: number }>(sql`select id from users where email = 'launcher-team-employee@example.com'`))?.id);
  superToken = (await auth.createLauncherSession(superId, { label: "Team route test" })).token;
  managerToken = (await auth.createLauncherSession(managerId, { label: "Team route test" })).token;
  employeeToken = (await auth.createLauncherSession(employeeId, { label: "Team route test" })).token;
});

afterAll(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function request(token: string, method = "GET", body?: unknown) {
  return new Request("https://crm.example.com/api/launcher/team", {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("launcher team API", () => {
  it("returns the same team directory with the caller's create permission", async () => {
    const response = await teamRoute.GET(request(managerToken));
    expect(response.status).toBe(200);
    const data = await response.json() as { users: Array<{ id: number }>; me: { id: number; role: string }; canCreate: boolean };
    expect(data.me).toEqual({ id: managerId, role: "manager" });
    expect(data.canCreate).toBe(true);
    expect(data.users.map((user) => user.id)).toContain(superId);
    expect(data.users.map((user) => user.id)).toContain(employeeId);
  });

  it("creates users with the website's role rules and rejects users without team-management permission", async () => {
    const createResponse = await teamRoute.POST(request(superToken, "POST", {
      name: "Новый коллега",
      email: "launcher-new-colleague@example.com",
      password: "SecureTestPass2026!",
      role: "developer",
      position: "Разработчик",
      phone: "+7 900 000-00-00",
    }));
    expect(createResponse.status).toBe(201);
    const created = await createResponse.json() as { ok: boolean; id: number };
    expect(created.ok).toBe(true);
    expect((await repo.getUser(created.id))?.role).toBe("developer");

    const denied = await teamRoute.POST(request(employeeToken, "POST", {
      name: "Не должен создаться",
      email: "launcher-denied@example.com",
      password: "SecureTestPass2026!",
      role: "user",
    }));
    expect(denied.status).toBe(403);

    const managerRestricted = await teamRoute.POST(request(managerToken, "POST", {
      name: "Неподходящая роль",
      email: "launcher-manager-denied@example.com",
      password: "SecureTestPass2026!",
      role: "admin",
    }));
    expect(managerRestricted.status).toBe(403);
  });
});
