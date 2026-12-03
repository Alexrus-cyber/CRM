import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const headerState = vi.hoisted(() => ({ authorization: "", cookieToken: "" }));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => name === "crm_session" && headerState.cookieToken ? { value: headerState.cookieToken } : undefined,
    set: vi.fn(),
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Headers(headerState.authorization ? { authorization: headerState.authorization } : {})),
}));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crm-chat-delete-"));
process.env.SQLITE_PATH = path.join(dir, "crm.sqlite");
process.env.DATABASE_URL = "";
process.env.DB_DIALECT = "sqlite";
process.env.CRM_STORAGE_DIR = "";

let db: typeof import("@/db");
let repo: typeof import("@/db/repo");
let auth: typeof import("@/lib/auth");
let events: typeof import("@/lib/events");
let chatRoute: typeof import("@/app/api/chat/route");
let authorId = 0;
let otherId = 0;
let authorToken = "";
let otherToken = "";

beforeAll(async () => {
  db = await import("@/db");
  repo = await import("@/db/repo");
  auth = await import("@/lib/auth");
  events = await import("@/lib/events");
  chatRoute = await import("@/app/api/chat/route");
  await db.getDb();

  authorId = await repo.insertUser({
    name: "Автор",
    email: "chat-delete-author@example.com",
    passwordHash: auth.hashPassword("StrongPass123!"),
    role: "user",
    avatarColor: "#7c5cff",
  });
  otherId = await repo.insertUser({
    name: "Другой сотрудник",
    email: "chat-delete-other@example.com",
    passwordHash: auth.hashPassword("StrongPass123!"),
    role: "user",
    avatarColor: "#06b6d4",
  });
  authorToken = (await auth.createLauncherSession(authorId, { label: "Chat delete test" })).token;
  otherToken = (await auth.createLauncherSession(otherId, { label: "Chat delete test" })).token;
});

beforeEach(() => {
  headerState.authorization = "";
  headerState.cookieToken = "";
});

afterAll(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function request(body?: unknown) {
  return new Request("https://crm.example.com/api/chat", {
    method: "DELETE",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("DELETE /api/chat", () => {
  it("requires authentication, hides messages from non-authors, and deletes the author's message and stored attachment", async () => {
    const messageId = await repo.insertMessage(authorId, otherId, "Удаляемое сообщение");
    const attachmentId = await repo.insertMessageAttachment(messageId, {
      name: "вложение.txt",
      mime: "text/plain",
      size: 12,
      data: Buffer.from("hello world!").toString("base64"),
    });
    const storageRow = await db.q1<{ storage_key: string }>(sql`
      select storage_key from message_attachments where id = ${attachmentId}`);
    const storedPath = path.join(path.dirname(process.env.SQLITE_PATH!), "storage", String(storageRow?.storage_key || ""));
    expect(fs.existsSync(storedPath)).toBe(true);

    const unauthenticated = await chatRoute.DELETE(request({ messageId }));
    expect(unauthenticated.status).toBe(401);

    headerState.authorization = `Bearer ${otherToken}`;
    const notAuthor = await chatRoute.DELETE(request({ messageId }));
    expect(notAuthor.status).toBe(404);
    expect(await repo.getMessageAttachment(attachmentId)).not.toBeNull();
    expect(fs.existsSync(storedPath)).toBe(true);

    const receivedEvents: Array<{ scope: string; actorId?: number; chatDeleted?: boolean }> = [];
    const unsubscribe = events.subscribeLiveEvents((event) => receivedEvents.push(event));
    try {
      headerState.authorization = `Bearer ${authorToken}`;
      const deleted = await chatRoute.DELETE(request({ messageId }));
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ ok: true, id: messageId });
    } finally {
      unsubscribe();
    }

    expect(await db.q1(sql`select id from messages where id = ${messageId}`)).toBeNull();
    expect(await repo.getMessageAttachment(attachmentId)).toBeNull();
    expect(fs.existsSync(storedPath)).toBe(false);
    expect(receivedEvents).toContainEqual(expect.objectContaining({
      scope: "chat",
      actorId: authorId,
      chatDeleted: true,
    }));
  });

  it("rejects malformed or non-positive message IDs", async () => {
    headerState.authorization = `Bearer ${authorToken}`;
    expect((await chatRoute.DELETE(request({ messageId: 0 }))).status).toBe(400);
    expect((await chatRoute.DELETE(request({ messageId: "not-an-id" }))).status).toBe(400);
  });
});
