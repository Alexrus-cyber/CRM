import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Role } from "@/db/schema";
import { q } from "@/db/dialect";
import { getTaskAccess, listTaskAssignments } from "@/db/repos/tasks";
import { rescheduleTaskAction, saveTaskAction } from "@/app/actions/tasks";
import { GET } from "@/app/api/tasks/notifications/route";
import { GET as history, POST as markRead } from "@/app/api/notifications/route";
import { notificationHistory } from "@/db/repos/notifications";

let currentUser: { id: number; role: Role } | null = null;
vi.mock("@/lib/auth", () => ({ getCurrentUser: async () => currentUser }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const dir = mkdtempSync(join(tmpdir(), "crm-assignments-"));
beforeAll(async () => {
  vi.stubEnv("DB_DIALECT", "sqlite");
  vi.stubEnv("SQLITE_PATH", join(dir, "crm.sqlite"));
  await q(sql`insert into users (id, email, password_hash, name, role) values
    (1, 'author@example.com', 'x', 'Автор', 'user'),
    (2, 'worker@example.com', 'x', 'Исполнитель', 'consultant'),
    (3, 'other@example.com', 'x', 'Коллега', 'developer')`);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("allows scheduling by the current assignee and isolates assignment notifications", async () => {
  expect((await GET()).status).toBe(401);
  expect((await history()).status).toBe(401);
  const owner = { id: 1, role: "user" } as const;
  const assignee = { id: 2, role: "consultant" } as const;
  currentUser = owner;
  const input = {
    title: "Проверка", assigneeId: 2, deadline: "2026-12-14", deadlineTime: "10:30",
    status: "new", priority: "medium", hours: 1,
  } as const;
  const result = await saveTaskAction(input);
  if (!result.ok || !result.id) throw new Error("Не удалось создать задачу");
  const id = result.id;
  expect((await (await GET()).json()).assignments).toEqual([]);
  currentUser = assignee;
  const first = (await (await GET()).json()).assignments;
  expect(first).toEqual([expect.objectContaining({ id, time: "10:30" })]);
  const key = "task:" + first[0].key;
  expect(await notificationHistory(2)).toMatchObject([{ key, taskId: id, read: false }]);
  const mark = () => markRead(new Request("http://localhost/api/notifications", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keys: [key, key, "chat:999"] }),
  }));
  expect((await mark()).status).toBe(200);
  expect((await mark()).status).toBe(200);
  expect(await q(sql`select event_key from notification_reads`)).toEqual([{ event_key: key }]);
  expect(await notificationHistory(2)).toMatchObject([{ key, read: true }]);
  expect((await saveTaskAction({ ...input, id, deadlineTime: "12:30", assigneeId: 3 })).ok).toBe(true);
  expect(await getTaskAccess(id)).toMatchObject({ deadlineTime: "12:30", assigneeId: 2 });
  expect((await saveTaskAction({ ...input, id, status: "closed" })).ok).toBe(false);
  expect((await rescheduleTaskAction(id, "2026-02-30")).ok).toBe(false);
  expect((await rescheduleTaskAction(id, "2026-12-15")).ok).toBe(true);
  expect(await getTaskAccess(id)).toMatchObject({ deadline: "2026-12-15", deadlineTime: "12:30" });
  expect((await rescheduleTaskAction(id, "2026-12-15", null)).ok).toBe(true);
  expect((await getTaskAccess(id))?.deadlineTime).toBeNull();
  expect((await listTaskAssignments(2))[0].key).toBe(first[0].key);
  currentUser = owner;
  await saveTaskAction({ ...input, id, assigneeId: 3 });
  currentUser = assignee;
  expect(await listTaskAssignments(2)).toEqual([]);
  expect(await notificationHistory(2)).toEqual([]);
  expect((await rescheduleTaskAction(id, "2026-12-16", "09:15")).ok).toBe(false);
  expect((await listTaskAssignments(3))[0].key).not.toBe(first[0].key);
  currentUser = owner;
  await saveTaskAction({ ...input, id });
  expect((await listTaskAssignments(2))[0].key).not.toBe(first[0].key);
  expect(await notificationHistory(2)).toMatchObject([{ taskId: id, read: false }]);
});

it("restricts chat history to incoming messages and current room membership", async () => {
  await q(sql`insert into chat_rooms (id, name) values (10, 'Группа')`);
  await q(sql`insert into chat_room_members (room_id, user_id) values (10, 3)`);
  await q(sql`insert into messages (id, sender_id, recipient_id, room_id, content, content_lower) values
    (10, 1, 3, null, 'direct', 'direct'), (11, 1, 2, null, 'other', 'other'),
    (12, 3, 1, null, 'sent', 'sent'), (13, 1, null, 10, 'room', 'room')`);
  await q(sql`insert into chat_reads (user_id, peer_id, last_read_id) values (3, 1, 10)`);
  expect(await notificationHistory(3)).toMatchObject([
    { key: "chat:13", read: false }, { key: "chat:10", read: true },
  ]);
  await q(sql`delete from chat_room_members where room_id = 10 and user_id = 3`);
  expect(await notificationHistory(3)).toMatchObject([{ key: "chat:10" }]);
});
