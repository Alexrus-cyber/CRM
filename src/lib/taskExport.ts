import type { TaskRow } from "@/db/repos/tasks";
import { addBusinessDays, dateToStr } from "@/lib/utils";

export function toTaskExportRow(task: TaskRow) {
  const planDays = task.hours > 0 ? Math.max(1, Math.ceil(task.hours / 8)) : 0;
  const startDay = dateToStr(new Date(task.createdAt));
  const plannedDeadline = planDays > 0 ? addBusinessDays(startDay, planDays) : startDay;
  const finished = task.completedAt ?? task.closedAt;
  const finishedDay = finished ? dateToStr(new Date(finished)) : null;

  return {
    id: task.id,
    title: task.title,
    assigneeName: task.assigneeName,
    authorName: task.authorName,
    counterpartyName: task.counterpartyName,
    counterpartyInn: task.counterpartyInn,
    counterpartyKpp: task.counterpartyKpp,
    deadline: task.deadline,
    hours: Number(task.hours),
    planDays,
    completedAt: task.completedAt,
    closedAt: task.closedAt,
    plannedDeadline,
    onTime: finishedDay !== null && finishedDay <= task.deadline,
  };
}
