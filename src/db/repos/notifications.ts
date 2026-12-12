import { sql } from "drizzle-orm";
import { q, toBool, toIso, toNum, toYmd } from "../dialect";

const HISTORY_LIMIT = 100;

// Resolve permissions from the source rows on every read, including after
// reassignment, message deletion or removal from a private room.
export async function notificationHistory(userId: number) {
  const [tasks, messages] = await Promise.all([
    q(sql`select t.id, t.title, t.deadline, t.deadline_time,
        coalesce(t.assigned_at, t.created_at) as at_time,
        'task:' || coalesce(t.assignment_key, cast(t.id as text)) as event_key,
        (r.id is not null or (t.assignment_key is null and t.status <> 'new')) as is_read
      from tasks t
      left join notification_reads r on r.user_id = ${userId}
        and r.event_key = 'task:' || coalesce(t.assignment_key, cast(t.id as text))
      where t.assignee_id = ${userId}
      order by at_time desc, t.id desc limit ${HISTORY_LIMIT}`),
    q(sql`select m.id, m.sender_id, m.recipient_id, m.room_id, m.created_at,
        u.name as sender_name, cr.name as room_name, substr(m.content, 1, 180) as preview,
        (n.id is not null or m.id <= coalesce(rr.last_read_id, dr.last_read_id, 0)) as is_read
      from messages m join users u on u.id = m.sender_id
      left join chat_rooms cr on cr.id = m.room_id
      left join chat_room_reads rr on rr.room_id = m.room_id and rr.user_id = ${userId}
      left join chat_reads dr on m.room_id is null and dr.user_id = ${userId}
        and dr.peer_id = case when m.recipient_id is null then 0 else m.sender_id end
      left join notification_reads n on n.user_id = ${userId} and n.event_key = 'chat:' || cast(m.id as text)
      where m.sender_id <> ${userId} and (
        (m.room_id is null and (m.recipient_id is null or m.recipient_id = ${userId}))
        or (m.room_id is not null and (cr.kind = 'shared' or exists (
          select 1 from chat_room_members cm where cm.room_id = m.room_id and cm.user_id = ${userId}
        )))
      ) order by m.id desc limit ${HISTORY_LIMIT}`),
  ]);
  return [
    ...tasks.map((row) => ({
      key: String(row.event_key),
      taskId: toNum(row.id),
      title: `Назначена задача #${row.id}`,
      preview: String(row.title),
      detail: [toYmd(row.deadline).split("-").reverse().join("."), row.deadline_time].filter(Boolean).join(" "),
      at: toIso(row.at_time) ?? "",
      read: toBool(row.is_read),
    })),
    ...messages.map((row) => ({
      key: `chat:${row.id}`,
      senderId: toNum(row.sender_id),
      roomId: row.room_id == null ? null : toNum(row.room_id),
      recipientId: row.recipient_id == null ? null : userId,
      title: String(row.sender_name),
      preview: String(row.preview ?? "").replace(/\s+/g, " ").trim() || "Вложение",
      detail: String(row.room_name ?? (row.recipient_id == null ? "Общий чат" : "Личное сообщение")),
      at: toIso(row.created_at) ?? "",
      read: toBool(row.is_read),
    })),
  ].sort((a, b) => b.at.localeCompare(a.at));
}

export async function markNotificationsRead(userId: number, keys: string[]) {
  const requested = new Set(keys);
  const history = await notificationHistory(userId);
  const rows = history.filter((item) => !item.read && requested.has(item.key));
  if (!rows.length) return;
  const values = rows.map((item) => sql`(${userId}, ${item.key})`);
  await q(sql`insert into notification_reads (user_id, event_key)
    values ${sql.join(values, sql`, `)} on conflict (user_id, event_key) do nothing`);
}
