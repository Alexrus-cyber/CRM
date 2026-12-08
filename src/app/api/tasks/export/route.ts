import writeXlsxFile from "write-excel-file/node";
import type { SheetData } from "write-excel-file/node";
import { getCurrentUser } from "@/lib/auth";
import { getVisibleTasks } from "@/lib/data";
import { listExportedTaskIds, markTasksExported } from "@/db/repo";
import { toTaskExportRow } from "@/lib/taskExport";
import { dateToStr, formatDate, formatDateTime, canManageData } from "@/lib/utils";

export const dynamic = "force-dynamic";

const EXPORT_HEADERS = [
  "Название",
  "Исполнитель",
  "Создатель",
  "Контрагент",
  "ИНН",
  "КПП",
  "Срок",
  "Срок, ч",
  "План по дням",
  "Дата выполнения",
  "Дата закрытия",
  "Дедлайн (план)",
  "Выполнена в срок",
];

const COL_WIDTHS = [36, 22, 22, 26, 14, 12, 12, 9, 13, 18, 18, 15, 16];

export async function GET(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return Response.json({ error: "Требуется авторизация" }, { status: 401 });
  }
  if (!canManageData(user.role)) {
    return Response.json(
      { error: "Выгрузка доступна только администраторам" },
      { status: 403 },
    );
  }

  const url = new URL(req.url);
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const includeAll = url.searchParams.get("all") === "1";

  const all = await getVisibleTasks(user);
  const closed = all.filter((t) => {
    if (t.status !== "closed") return false;
    if (from && t.deadline < from) return false;
    if (to && t.deadline > to) return false;
    return true;
  });

  const exportedIds = new Set(await listExportedTaskIds(user.id));
  const fresh = closed.filter((t) => !exportedIds.has(t.id));
  const selected = includeAll ? closed : fresh;

  if (selected.length === 0) {
    return Response.json(
      {
        error: closed.length === 0
          ? "Нет закрытых задач за выбранный период"
          : "Все закрытые задачи уже были выгружены вами. Отметьте «Выгрузить все», чтобы скачать их повторно.",
        exported: closed.length,
        fresh: 0,
      },
      { status: 409 },
    );
  }

  const headerRow = EXPORT_HEADERS.map((title) => ({
    value: title,
    fontWeight: "bold" as const,
  }));

  const bodyRows = selected.map(toTaskExportRow).map((row) => [
    { value: row.title, type: String },
    { value: row.assigneeName, type: String },
    { value: row.authorName, type: String },
    { value: row.counterpartyName ?? "", type: String },
    { value: row.counterpartyInn ?? "", type: String },
    { value: row.counterpartyKpp ?? "", type: String },
    { value: formatDate(row.deadline), type: String },
    { value: row.hours, type: Number },
    { value: row.planDays, type: Number },
    { value: row.completedAt ? formatDateTime(row.completedAt) : "", type: String },
    { value: row.closedAt ? formatDateTime(row.closedAt) : "", type: String },
    { value: formatDate(row.plannedDeadline), type: String },
    { value: row.onTime ? "Да" : "Нет", type: String },
  ]);

  const sheetData: SheetData = [headerRow, ...bodyRows];
  const generated = await writeXlsxFile(sheetData, {
    columns: COL_WIDTHS.map((width) => ({ width })),
    sheet: "Закрытые задачи",
  });
  const buf = await generated.toBuffer();
  const payload = new Uint8Array(buf);
  const selectedIds = selected.map((t) => t.id);

  const suffix = [from, to].filter(Boolean).join("_");
  const stamp = dateToStr(new Date());
  const filename = `closed-tasks_${suffix ? suffix + "_" : ""}${stamp}.xlsx`;

  // Помечаем задачи как выгруженные только после фактической выдачи байтов в поток ответа
  // (если клиент оборвал соединение до передачи, cancel() не вызовет отметку).
  let offset = 0;
  let marked = false;
  const CHUNK_SIZE = 64 * 1024;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset < payload.byteLength) {
        const end = Math.min(offset + CHUNK_SIZE, payload.byteLength);
        controller.enqueue(payload.subarray(offset, end));
        offset = end;
        return;
      }
      if (!marked && selectedIds.length > 0) {
        marked = true;
        await markTasksExported(user.id, selectedIds);
      }
      controller.close();
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(payload.byteLength),
      "X-Exported-Count": String(selected.length),
      "X-Skipped-Count": String(closed.length - fresh.length),
      "X-Export-Mode": includeAll ? "all" : "new",
      "Cache-Control": "no-store",
    },
  });
}
