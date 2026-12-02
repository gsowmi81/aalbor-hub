-- Round five (George, 2 Dec 2026): who opens what, and installer links sent by WhatsApp.

-- Every screen a signed-in person opens (George, 2 Dec 2026): who, when, which screen and job, phone or
-- computer, how they got there, and each plan or file opened. Bookkeeping, like api_calls: written by the
-- system only, never in the change log. No address, no location. Kept twelve months, then rolled into visit_weeks.
create table visits (
  id        bigserial primary key,
  person_id integer not null references people (id) on delete cascade,
  at        timestamptz not null default now(),
  screen    text not null,
  path      text not null,
  job_id    integer references jobs (id) on delete set null,
  file_id   integer references job_files (id) on delete set null,
  device    text not null default 'computer' check (device in ('phone', 'computer')),
  via       text not null default 'direct' check (via in ('direct', 'whatsapp', 'qr', 'email', 'link'))
);
create index visits_person_at on visits (person_id, at desc);
create index visits_at on visits (at);
create index visits_job on visits (job_id, at) where job_id is not null;
create index visits_file on visits (file_id) where file_id is not null;
-- Written by the system only. The one change anyone else may cause is the unlinking Postgres does when a job or a
-- file is deleted (on delete set null), as for stock moves in migration 014.
create function hub_visits_guard() returns trigger language plpgsql
set search_path = public, pg_temp as $$
begin
  if hub_actor() = 'system' then
    return coalesce(new, old);
  end if;
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - 'job_id' - 'file_id') = (to_jsonb(old) - 'job_id' - 'file_id')
       and (new.job_id is null or new.job_id = old.job_id) and (new.file_id is null or new.file_id = old.file_id) then
      return new;
    end if;
  end if;
  raise exception 'Visits are written by the hub itself' using errcode = '42501';
end $$;
create trigger visits_guard before insert or update or delete on visits for each row execute function hub_visits_guard();

-- The weekly totals, kept for good once the detail has gone.
create table visit_weeks (
  week      date not null,
  person_id integer not null references people (id) on delete cascade,
  opens     integer not null default 0,
  days      integer not null default 0,
  primary key (week, person_id)
);
create trigger visit_weeks_guard before insert or update or delete on visit_weeks for each row execute function hub_system_only();

-- When the office last sent an installer's link from the hub (Send to WhatsApp).
alter table site_links add column shared_at timestamptz;
