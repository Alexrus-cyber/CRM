alter table tasks add column if not exists assigned_at timestamptz;
create table if not exists notification_reads (
  id serial primary key,
  user_id integer not null references users(id) on delete cascade,
  event_key text not null,
  read_at timestamptz not null default now()
);
create unique index if not exists notification_reads_user_event_uq on notification_reads(user_id, event_key);
