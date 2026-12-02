// Who is using the hub (George, 2 Dec 2026): reads over visits and the records people leave behind.
// For the Usage screen (owners), "seen by" on a job's plans and flags, and the Monday usage email.
import { pool } from './pool.js';
import { addDays, Iso } from '../domain/dates.js';
import { rowOf } from '../domain/steps.js';
import type { StepRow } from '../domain/checks.js';
import { SCREENS } from '../web/visits.js';

const SYD = `at time zone 'Australia/Sydney'`;

export interface UsagePerson {
  id: number;
  name: string;
  role: 'editor' | 'doer' | 'viewer';
  link_only: boolean;
  areas: string[];
  last_seen: string | null;
  /** One entry per day of the window, oldest first: screens opened that day. */
  days: number[];
  visits: number;
  minutes: number;
  opens: number;
  phone: number;
  top: { screen: string; n: number }[];
  /** Steps in their areas (or with their name on) ticked in the window: by them, and by someone else. */
  ticked: number;
  tickedByOthers: number;
  flags: number;
  photos: number;
}

export interface Usage {
  from: Iso;
  to: Iso;
  people: UsagePerson[];
  /** Every screen with how often it was opened and by how many people, most used first; unopened ones last. */
  screens: { screen: string; opens: number; people: number }[];
  via: { via: string; opens: number }[];
  since: string | null;
}

/** Is this step in the person's areas, or theirs by name (the same rule as My day). */
function theirs(s: Pick<StepRow, 'kind' | 'rework_area' | 'owner' | 'label'>, p: { name: string; areas: string[] }): boolean {
  const first = p.name.split(' ')[0].toLowerCase();
  if (s.owner && s.owner.toLowerCase() === first) return true;
  if (s.owner && !p.areas.includes(rowOf(s as StepRow))) return false;
  return p.areas.includes(rowOf(s as StepRow));
}

export async function loadUsage(today: Iso, days = 14): Promise<Usage> {
  const from = addDays(today, -(days - 1));
  const [people, perDay, sessions, screens, last, ticks, flags, photos, via, since] = await Promise.all([
    pool.query(`select id, name, role, link_only, areas from people where active order by link_only, role = 'editor' desc, role = 'doer' desc, name`),
    pool.query(`select person_id, (at ${SYD})::date::text as day, count(*)::int as n, count(*) filter (where device = 'phone')::int as phone from visits where (at ${SYD})::date >= $1 group by 1, 2`, [from]),
    // A visit is a run of activity with no gap over 30 minutes; its length is first open to last, at least a minute.
    pool.query(`with v as (select person_id, at, case when at - lag(at) over w > interval '30 minutes' or lag(at) over w is null then 1 else 0 end as fresh
                    from visits where (at ${SYD})::date >= $1 window w as (partition by person_id order by at)),
                  g as (select person_id, at, sum(fresh) over (partition by person_id order by at) as run from v),
                  runs as (select person_id, run, greatest(1, ceil(extract(epoch from max(at) - min(at)) / 60.0))::int as mins from g group by 1, 2)
                select person_id, count(*)::int as visits, sum(mins)::int as minutes from runs group by 1`, [from]),
    pool.query(`select person_id, screen, count(*)::int as n from visits where (at ${SYD})::date >= $1 group by 1, 2`, [from]),
    pool.query(`select person_id, max(at) as at from visits group by 1`),
    pool.query(`select s.kind, s.rework_area, s.owner, s.label, s.done_by from steps s where s.done_at is not null and (s.done_at ${SYD})::date >= $1`, [from]),
    pool.query(`select raised_by as person_id, count(*)::int as n from issues where (raised_at ${SYD})::date >= $1 group by 1`, [from]),
    pool.query(`select person_id, sum(n)::int as n from (
        select added_by as person_id, count(*) as n from issue_photos where (added_at ${SYD})::date >= $1 group by 1
        union all select added_by, count(*) from step_photos where (added_at ${SYD})::date >= $1 group by 1
        union all select added_by, count(*) from site_log_photos where (added_at ${SYD})::date >= $1 group by 1) x group by 1`, [from]),
    pool.query(`select via, count(*)::int as opens from visits where (at ${SYD})::date >= $1 group by 1 order by 2 desc`, [from]),
    pool.query(`select min(at) as at from visits`),
  ]);
  const dayList = Array.from({ length: days }, (_, i) => addDays(from, i));
  const out: UsagePerson[] = people.rows.map((p) => {
    const mine = perDay.rows.filter((r) => r.person_id === p.id);
    const opens = mine.reduce((a, r) => a + r.n, 0);
    const done = ticks.rows.filter((s) => theirs(s, p));
    const top = screens.rows.filter((r) => r.person_id === p.id).sort((a, b) => b.n - a.n).slice(0, 3).map((r) => ({ screen: r.screen as string, n: r.n as number }));
    const s = sessions.rows.find((r) => r.person_id === p.id);
    return {
      ...p, last_seen: last.rows.find((r) => r.person_id === p.id)?.at ?? null,
      days: dayList.map((d) => mine.find((r) => r.day === d)?.n ?? 0),
      visits: s?.visits ?? 0, minutes: s?.minutes ?? 0, opens, phone: opens ? Math.round((mine.reduce((a, r) => a + r.phone, 0) / opens) * 100) : 0, top,
      ticked: done.filter((x) => x.done_by === p.id).length, tickedByOthers: done.filter((x) => x.done_by !== p.id).length,
      flags: flags.rows.find((r) => r.person_id === p.id)?.n ?? 0, photos: photos.rows.find((r) => r.person_id === p.id)?.n ?? 0,
    };
  });
  const byScreen = new Map<string, { opens: number; people: Set<number> }>();
  for (const r of screens.rows) {
    const e = byScreen.get(r.screen) ?? byScreen.set(r.screen, { opens: 0, people: new Set() }).get(r.screen)!;
    e.opens += r.n; e.people.add(r.person_id);
  }
  const allScreens = [...new Set<string>([...SCREENS, ...byScreen.keys()])].map((screen) => ({ screen, opens: byScreen.get(screen)?.opens ?? 0, people: byScreen.get(screen)?.people.size ?? 0 }))
    .sort((a, b) => b.opens - a.opens || a.screen.localeCompare(b.screen));
  return { from, to: today, people: out, screens: allScreens, via: via.rows, since: since.rows[0]?.at ?? null };
}

export interface Seen { person_id: number; name: string; at: string }

/** Who has opened each file on a job, and when they first did. */
export async function loadFileSeen(jobId: number): Promise<Map<number, Seen[]>> {
  const rows = (await pool.query(`select v.file_id, v.person_id, p.name, min(v.at) as at from visits v join people p on p.id = v.person_id
    where v.job_id = $1 and v.file_id is not null group by 1, 2, 3 order by 4`, [jobId])).rows;
  const out = new Map<number, Seen[]>();
  for (const r of rows) out.set(r.file_id, [...(out.get(r.file_id) ?? []), { person_id: r.person_id, name: r.name, at: r.at }]);
  return out;
}

/** For the office's "Sites coming up" (siteWatch()): live installer links, each job's current production plans, and who has opened them. */
export async function loadWatchData(): Promise<import('../domain/sitewatch.js').WatchData> {
  const [links, plans, opened] = await Promise.all([
    pool.query(`select l.id, l.job_id, l.person_id, p.name as person_name, l.token, l.last_used_at, l.shared_at
      from site_links l join people p on p.id = l.person_id where l.revoked_at is null and p.active order by l.id`),
    pool.query(`select distinct on (job_id) job_id, id as file_id, version from job_files where kind = 'production_plans' order by job_id, version desc`),
    pool.query(`select distinct file_id, person_id from visits where file_id is not null`),
  ]);
  const seen = new Map<number, Set<number>>();
  for (const r of opened.rows) seen.set(r.file_id, (seen.get(r.file_id) ?? new Set<number>()).add(r.person_id));
  return { links: links.rows, plans: new Map(plans.rows.map((r) => [r.job_id, { file_id: r.file_id, version: r.version }])), opened: seen };
}
