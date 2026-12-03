import { revalidatePath } from "next/cache";
import { findUserIdByEmail, insertUser } from "@/db/repo";
import { getRequestUser, hashPasswordAsync } from "@/lib/auth";
import { getUsers } from "@/lib/data";
import { canManageRole } from "@/lib/permissions";
import { canManageTeam } from "@/lib/utils";
import { publishLiveEvent } from "@/lib/events";
import { checkApiRateLimit, extractClientIp, rateLimitErrorResponse } from "@/lib/rateLimit";
import { createUserSchema, readValidatedJson } from "@/lib/validation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** User directory for the authenticated desktop client; mirrors the /team page. */
export async function GET(req: Request) {
  const me = await getRequestUser(req);
  if (!me) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const users = await getUsers();
  return Response.json(
    { users, me: { id: me.id, role: me.role }, canCreate: canManageTeam(me.role) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * Create a teammate using the same validation and role restrictions as TeamList.
 * Chat and room permissions remain enforced by their existing API routes.
 */
export async function POST(req: Request) {
  const me = await getRequestUser(req);
  if (!me) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!canManageTeam(me.role)) return Response.json({ error: "Нет прав" }, { status: 403 });

  const rl = checkApiRateLimit({
    scope: "launcher_team_create",
    userId: me.id,
    ip: extractClientIp(req.headers),
    maxRequests: 20,
    windowMs: 60_000,
  });
  if (!rl.allowed) return rateLimitErrorResponse(rl);

  const parsed = await readValidatedJson(req, createUserSchema, "Некорректные данные пользователя");
  if (!parsed.ok) return parsed.response;
  const { name, email, password, role, position, phone } = parsed.data;
  if (role === "super_admin") return Response.json({ error: "Главный админ только один" }, { status: 400 });
  if (!canManageRole(me.role, role)) {
    return Response.json({ error: "Вы не можете создавать пользователей с такой ролью" }, { status: 403 });
  }
  if (await findUserIdByEmail(email)) {
    return Response.json({ error: "Пользователь с таким email уже существует" }, { status: 409 });
  }

  const colors = ["#7c5cff", "#ec4899", "#f97316", "#22c55e", "#06b6d4", "#3b82f6", "#f59e0b"];
  const id = await insertUser({
    name,
    email,
    passwordHash: await hashPasswordAsync(password),
    role,
    position: position?.trim() || null,
    phone: phone?.trim() || null,
    avatarColor: colors[Math.floor(Math.random() * colors.length)],
    mustChangePassword: true,
  });
  revalidatePath("/", "layout");
  publishLiveEvent("users", me.id);
  return Response.json({ ok: true, id }, { status: 201 });
}
