import { listTaskAssignments } from "@/db/repos/tasks";
import { getCurrentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Требуется авторизация" }, { status: 401 });
  return Response.json(
    { userId: user.id, assignments: await listTaskAssignments(user.id) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
