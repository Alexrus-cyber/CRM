import { z } from "zod";
import { listClosedTasksForExport } from "@/db/repos/tasks";
import { hashOpaqueToken, safeEqualText } from "@/lib/crypto";
import { toTaskExportRow } from "@/lib/taskExport";

export const dynamic = "force-dynamic";

const responseInit = { headers: { "Cache-Control": "no-store" } };
const querySchema = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  afterId: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()).default(0),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1).max(500)).default(100),
});

export async function GET(req: Request) {
  const expectedToken = process.env.CRM_1C_EXPORT_TOKEN?.trim();
  if (!expectedToken) {
    return Response.json({ error: "integration_disabled" }, { ...responseInit, status: 503 });
  }

  const token = req.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token || !safeEqualText(hashOpaqueToken(token), hashOpaqueToken(expectedToken))) {
    return Response.json({ error: "unauthorized" }, {
      status: 401,
      headers: { ...responseInit.headers, "WWW-Authenticate": "Bearer" },
    });
  }

  const params = new URL(req.url).searchParams;
  const query = querySchema.safeParse({
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
    afterId: params.get("afterId") ?? undefined,
    limit: params.get("limit") ?? undefined,
  });
  if (!query.success) {
    return Response.json({ error: "invalid_query" }, { ...responseInit, status: 400 });
  }

  const { from, to, afterId, limit } = query.data;
  if (from && to && from > to) {
    return Response.json({ error: "invalid_date_range" }, { ...responseInit, status: 400 });
  }

  const rows = await listClosedTasksForExport({ from, to, afterId, limit: limit + 1 });
  const items = rows.slice(0, limit).map(toTaskExportRow);
  const nextAfterId = rows.length > limit ? items[items.length - 1].id : null;
  return Response.json({ items, nextAfterId }, responseInit);
}
