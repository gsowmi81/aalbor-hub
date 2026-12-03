// The writes behind every edit. The screens and accepted suggestions (suggestions.ts) both use
// these, so the same checks run whichever way a change arrives. Each takes a client from
// withPerson(), so Postgres still checks the role and records who made the change.
import type { Db } from './pool.js';
import { syncStepSet } from './queries.js';
import type { Iso } from '../domain/dates.js';
import { FLOW, KINDS, ORDER_PARTS, OrderPart, StepKind } from '../domain/steps.js';

/** A mistake in what someone typed (or the bot sent). Shown back to them, not logged as a fault. */
export class UserError extends Error {}

export const JOB_STATUSES = ['live', 'on_hold', 'complete', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Checks a from/to pair; returns the "to" date to store (null when it's the same day). */
export function checkDates(start: Iso | null, end: Iso | null, label: string): Iso | null {
  if (!start && end) throw new UserError(`${label}: give a "from" date as well as a "to" date.`);
  if (start && end && end < start) throw new UserError(`${label}: the "to" date is before the "from" date.`);
  return end && end !== start ? end : null;
}

export async function setStepDates(db: Db, stepId: number, start: Iso | null, end: Iso | null, label: string): Promise<void> {
  await db.query('update steps set start_date = $2, end_date = $3 where id = $1', [stepId, start, checkDates(start, end, label)]);
}

/** Confirmed only means something on a dated step. */
export async function setStepConfirmed(db: Db, stepId: number, confirmed: boolean): Promise<void> {
  await db.query('update steps set confirmed = ($2 and start_date is not null) where id = $1', [stepId, confirmed]);
}

export async function setStepDone(db: Db, stepId: number, done: boolean, answers?: { gaps_adjusted: boolean | null; site_clean: boolean | null }): Promise<void> {
  if (answers) {
    await db.query(`update steps set done_at = ${done ? 'coalesce(done_at, now())' : 'null'}, gaps_adjusted = $2, site_clean = $3 where id = $1`, [stepId, done ? answers.gaps_adjusted : null, done ? answers.site_clean : null]);
    return;
  }
  // Materials ordered is the sum of its orders (George, 3 Dec 2026). Ticking the step says everything is ordered, so
  // the orders still open are marked ordered with it. It can't be unticked while every order is settled: undo one.
  // Only Editors record an order, so only an Editor's tick gets this far (the database refuses the rest).
  const mo = (await db.query(`select job_id from steps where id = $1 and kind = 'materials_ordered' and label = ''`, [stepId])).rows[0];
  if (mo && !done && (await orderPartsSettled(db, mo.job_id))) throw new UserError('Every order on this job is ticked or N/A. Undo the one that is wrong under Materials ordered, and the step unticks itself.');
  if (mo && done) await fillOrderParts(db, mo.job_id, true);
  await db.query(`update steps set done_at = ${done ? 'coalesce(done_at, now())' : 'null'}${done ? '' : ', gaps_adjusted = null, site_clean = null'} where id = $1`, [stepId]);
}

/** Every standard part without a row becomes ordered; with extras, the extra orders still open do too. */
async function fillOrderParts(db: Db, jobId: number, extras: boolean): Promise<void> {
  await db.query(`insert into order_checks (job_id, part, state) select $1, p, 'ordered' from unnest($2::text[]) as p
    where not exists (select 1 from order_checks c where c.job_id = $1 and c.part = p)`, [jobId, ORDER_PARTS.map((p) => p.key)]);
  if (extras) await db.query(`update order_checks set state = 'ordered', set_at = now() where job_id = $1 and part = 'extra' and state = 'todo'`, [jobId]);
}

/** All six standard orders are ordered or N/A, and no extra order is still open. */
async function orderPartsSettled(db: Db, jobId: number): Promise<boolean> {
  const r = (await db.query(`select count(*) filter (where part <> 'extra')::int as std, count(*) filter (where state = 'todo')::int as open from order_checks where job_id = $1`, [jobId])).rows[0];
  return r.std >= ORDER_PARTS.length && r.open === 0;
}

/** The step follows its orders: ticked once every one is settled, unticked when one is open. */
async function syncOrderedStep(db: Db, jobId: number, wasDone: boolean, stepId: number | undefined): Promise<{ stepDone: boolean; changed: boolean }> {
  const settled = await orderPartsSettled(db, jobId);
  if (!stepId) return { stepDone: false, changed: false };
  if (settled !== wasDone) await db.query(`update steps set done_at = ${settled ? 'now()' : 'null'} where id = $1`, [stepId]);
  return { stepDone: settled, changed: settled !== wasDone };
}

const orderedStep = async (db: Db, jobId: number) => (await db.query(`select id, done_at from steps where job_id = $1 and kind = 'materials_ordered' and label = '' and not not_needed`, [jobId])).rows[0] as { id: number; done_at: string | null } | undefined;

/**
 * One order under Materials ordered (George, 3 Dec 2026): ordered, N/A, or back to still to order. `which` is one
 * of the six standard parts, or the id of an extra order on this job. Returns whether the step is now ticked.
 */
export async function setOrderPart(db: Db, jobId: number, which: OrderPart | number, state: 'ordered' | 'na' | 'todo'): Promise<{ stepDone: boolean; changed: boolean; label: string }> {
  const step = await orderedStep(db, jobId);
  // A step ticked without its orders on record (before the checklist, or by an import) had everything ordered.
  if (step?.done_at) await fillOrderParts(db, jobId, false);
  let label: string;
  if (typeof which === 'number') {
    const r = await db.query(`update order_checks set state = $3, set_at = now() where id = $1 and job_id = $2 and part = 'extra' returning label`, [which, jobId, state]);
    if (!r.rowCount) throw new UserError('That extra order has gone.');
    label = r.rows[0].label;
  } else {
    label = ORDER_PARTS.find((p) => p.key === which)!.label;
    if (state === 'todo') await db.query('delete from order_checks where job_id = $1 and part = $2', [jobId, which]);
    else {
      const up = await db.query(`update order_checks set state = $3, set_at = now() where job_id = $1 and part = $2 and state <> $3`, [jobId, which, state]);
      if (!up.rowCount) await db.query(`insert into order_checks (job_id, part, state) select $1, $2, $3 where not exists (select 1 from order_checks where job_id = $1 and part = $2)`, [jobId, which, state]);
    }
  }
  return { ...(await syncOrderedStep(db, jobId, !!step?.done_at, step?.id)), label };
}

/** An extra order on one job (George, 3 Dec 2026): something outside the six, to order like the rest. */
export async function addOrderExtra(db: Db, jobId: number, label: string): Promise<{ stepDone: boolean; changed: boolean }> {
  const step = await orderedStep(db, jobId);
  if (step?.done_at) await fillOrderParts(db, jobId, false);
  if ((await db.query(`select 1 from order_checks where job_id = $1 and part = 'extra' and lower(label) = lower($2)`, [jobId, label])).rowCount) throw new UserError(`"${label}" is already on this job's list.`);
  if (ORDER_PARTS.some((p) => p.label.toLowerCase() === label.toLowerCase())) throw new UserError(`${label} is one of the six already on the list.`);
  await db.query(`insert into order_checks (job_id, part, label, state) values ($1, 'extra', $2, 'todo')`, [jobId, label]);
  return syncOrderedStep(db, jobId, !!step?.done_at, step?.id);
}

export async function removeOrderExtra(db: Db, jobId: number, id: number): Promise<{ stepDone: boolean; changed: boolean; label: string }> {
  const step = await orderedStep(db, jobId);
  const r = await db.query(`delete from order_checks where id = $1 and job_id = $2 and part = 'extra' returning label`, [id, jobId]);
  if (!r.rowCount) throw new UserError('That extra order has gone.');
  return { ...(await syncOrderedStep(db, jobId, !!step?.done_at, step?.id)), label: r.rows[0].label };
}

export async function setJobStatus(db: Db, jobId: number, status: string): Promise<void> {
  if (!(JOB_STATUSES as readonly string[]).includes(status)) throw new UserError(`"${status}" isn't a job status. Use one of: ${JOB_STATUSES.join(', ')}.`);
  await db.query('update jobs set status = $2 where id = $1', [jobId, status]);
}

export interface NewJob {
  job_number: string | null;
  brand: string;
  client_name: string;
  suburb: string;
  scope: string;
  door_finish: 'melamine' | 'polyurethane';
  has_painting: boolean;
  has_stone: boolean;
  site_start: Iso | null;
  factory_days: number;
  install_days: number;
  notes: string;
  template: string | null;
  drawings_url?: string;
}

/** A web address for the drawings folder, or '' (George, 7 Nov 2026). Never a file, never anything but http(s). */
export function checkUrl(v: unknown, what: string): string {
  const s = String(v ?? '').trim();
  if (!s) return '';
  let u: URL;
  try { u = new URL(s); } catch { throw new UserError(`${what}: paste the full web address, starting with https://`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new UserError(`${what}: paste a web address, starting with https://`);
  return s.slice(0, 500);
}

/** Adds a job with the given step dates; every other step the job needs is created with no date. */
export async function createJob(
  db: Db,
  v: NewJob,
  steps: { kind: StepKind; start_date: Iso | null; end_date: Iso | null }[],
  addedOn: Iso,
  confirmed = false,
): Promise<number> {
  if (!v.client_name.trim()) throw new UserError('Add the client name.');
  const job = await db.query(
    `insert into jobs (job_number, brand, client_name, suburb, scope, door_finish, has_painting, has_stone, site_start, factory_days, install_days, notes, added_on, template, drawings_url)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning id`,
    [v.job_number, v.brand, v.client_name, v.suburb, v.scope, v.door_finish, v.has_painting, v.has_stone, v.site_start, v.factory_days, v.install_days, v.notes, addedOn, v.template, v.drawings_url ?? '']);
  const jobId = job.rows[0].id as number;
  for (const p of steps) {
    const end = checkDates(p.start_date, p.end_date, KINDS[p.kind].label);
    await db.query(`insert into steps (job_id, kind, start_date, end_date, owner, sort, confirmed) values ($1,$2,$3,$4,$5,$6,$7)`,
      [jobId, p.kind, p.start_date, end, KINDS[p.kind].owner, FLOW.indexOf(p.kind) * 10, confirmed && !!p.start_date]);
  }
  await syncStepSet(db, jobId);
  return jobId;
}
