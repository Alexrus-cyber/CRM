import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { readJsonWithByteLimit } from "@/lib/validation";
import { markNotificationsRead, notificationHistory } from "@/db/repos/notifications";

export const dynamic = "force-dynamic";

const schema = z.object({ keys: z.array(z.string().min(1).max(80)).min(1).max(200) });

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Требуется авторизация" }, { status: 401 });
  const items = await notificationHistory(user.id);
  return Response.json({ userId: user.id, items }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Требуется авторизация" }, { status: 401 });
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return Response.json({ error: "Ожидается JSON" }, { status: 415 });
  }
  const body = await readJsonWithByteLimit(req, 20000);
  if (!body.ok) return body.response;
  const result = schema.safeParse(body.data);
  if (!result.success) return Response.json({ error: "Некорректный список уведомлений" }, { status: 400 });
  await markNotificationsRead(user.id, result.data.keys);
  return Response.json({ ok: true });
}
