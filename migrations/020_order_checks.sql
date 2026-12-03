-- Materials ordered is a checklist (George, 3 Dec 2026): the orders for a job go to different suppliers, so the
-- step breaks out into board, edge tape, hinges, runners, handles and special hardware, each ordered or not
-- needed on this job. A row is a part that is settled; no row means still to order. The step is ticked when all
-- six are settled.
create table order_checks (
  id      serial primary key,
  job_id  integer not null references jobs (id) on delete cascade,
  part    text not null check (part in ('board', 'edge_tape', 'hinges', 'runners', 'handles', 'special_hardware')),
  state   text not null check (state in ('ordered', 'na')),
  set_by  integer references people (id),
  set_at  timestamptz not null default now(),
  unique (job_id, part)
);

-- Whoever may tick the step may tick its parts: Editors and Doers. Viewers look.
create function hub_order_checks_guard() returns trigger language plpgsql
set search_path = public, pg_temp as $$
declare
  actor text := hub_actor();
  r     text;
begin
  if actor is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if actor = 'system' then
    return coalesce(new, old);
  end if;
  select role into r from people where id = actor::integer and active;
  if r in ('editor', 'doer') then
    if tg_op <> 'DELETE' then
      new.set_by := actor::integer;
    end if;
    return coalesce(new, old);
  end if;
  raise exception 'Viewers can''t change anything' using errcode = '42501';
end $$;
create trigger order_checks_guard before insert or update or delete on order_checks for each row execute function hub_order_checks_guard();
create trigger order_checks_log after insert or update or delete on order_checks for each row execute function hub_log();

-- Jobs whose Materials ordered is already ticked: every part counts as ordered, so the tick and the list agree.
insert into order_checks (job_id, part, state, set_at)
select s.job_id, p.part, 'ordered', s.done_at
  from steps s cross join (values ('board'), ('edge_tape'), ('hinges'), ('runners'), ('handles'), ('special_hardware')) as p (part)
 where s.kind = 'materials_ordered' and s.label = '' and s.done_at is not null and not s.not_needed;
