// What the office should know about the sites coming up (George, 2 Dec 2026): for each install in the next week,
// are the plans in the hub, is an installer named, has their link been sent and opened, and have they opened the
// plans. Also the tidy-up lists: rework with every item ticked, and jobs with every step done. Pure.
import { Calendar, Iso, addDays } from './dates.js';
import type { JobRow, ReworkRow, StepRow } from './checks.js';
import { lastDate } from './checks.js';
import { rowOf } from './steps.js';

export interface WatchLink { id: number; job_id: number; person_id: number; person_name: string; token: string; last_used_at: string | null; shared_at: string | null }
export interface WatchData {
  /** Live installer links. */
  links: WatchLink[];
  /** The current production plans of each job. */
  plans: Map<number, { file_id: number; version: number }>;
  /** Who has opened each file. */
  opened: Map<number, Set<number>>;
}

export interface SiteWatch {
  job: JobRow;
  install: StepRow;
  /** Working days until it starts; 0 or less when it's today or under way. */
  inDays: number;
  links: (WatchLink & { openedPlans: boolean })[];
  plans: { file_id: number; version: number } | null;
  /** What needs doing, in the office's words. Empty when the site is set. */
  warn: string[];
}

const GENERIC = new Set(['', 'installer', 'installers', 'install', 'tbc', 'tba']);
/** Is the "who" on an install step a named installer, rather than the stand-in word. */
export const namedInstaller = (owner: string): boolean => !GENERIC.has(owner.trim().toLowerCase());

export function siteWatch(jobs: JobRow[], steps: StepRow[], today: Iso, cal: Calendar, data: WatchData): SiteWatch[] {
  const out: SiteWatch[] = [];
  const horizon = addDays(today, 7);
  for (const job of jobs.filter((j) => j.status === 'live')) {
    const install = steps.find((s) => s.job_id === job.id && s.kind === 'install' && !s.label && !s.done_at && s.start_date);
    if (!install || install.start_date! > horizon) continue;
    const inDays = install.start_date! <= today ? 0 : cal.workingDaysBetween(today, install.start_date!);
    const plans = data.plans.get(job.id) ?? null;
    const links = data.links.filter((l) => l.job_id === job.id).map((l) => ({ ...l, openedPlans: !!plans && !!data.opened.get(plans.file_id)?.has(l.person_id) }));
    const warn: string[] = [];
    if (!plans) warn.push('No production plans in the hub');
    if (!links.length) warn.push(namedInstaller(install.owner) ? `No link yet for ${install.owner}` : 'No installer named');
    for (const l of links) {
      const first = l.person_name.split(' ')[0];
      if (!l.shared_at && !l.last_used_at) warn.push(`${first}'s link hasn't been sent`);
      else if (!l.last_used_at && inDays <= 1) warn.push(`${first} hasn't opened the link`);
      else if (l.last_used_at && plans && !l.openedPlans && inDays <= 1) warn.push(`${first} hasn't opened the plans (v${plans.version})`);
    }
    out.push({ job, install, inDays, links, plans, warn });
  }
  return out.sort((a, b) => a.install.start_date!.localeCompare(b.install.start_date!));
}

/** Every site step (check measure, install, stone) on a day: the "On site tomorrow" message. */
export function onSite(jobs: JobRow[], steps: StepRow[], day: Iso): { step: StepRow; job: JobRow }[] {
  const live = new Map(jobs.filter((j) => j.status === 'live').map((j) => [j.id, j]));
  return steps.filter((s) => live.has(s.job_id) && !s.done_at && s.start_date && s.start_date <= day && lastDate(s)! >= day && ['measure', 'install', 'stone'].includes(rowOf(s)))
    .map((s) => ({ step: s, job: live.get(s.job_id)! }));
}

/** Open rework with every item ticked: ready to close. */
export function readyToClose<R extends ReworkRow>(rework: R[], steps: StepRow[]): R[] {
  return rework.filter((r) => {
    if (r.closed_on) return false;
    const items = steps.filter((s) => s.rework_id === r.id);
    return items.length > 0 && items.every((s) => s.done_at);
  });
}

/** Live jobs with every standard step done and no rework open: ready to mark complete. */
export function readyJobs(jobs: JobRow[], steps: StepRow[], rework: ReworkRow[]): JobRow[] {
  return jobs.filter((j) => {
    if (j.status !== 'live') return false;
    const std = steps.filter((s) => s.job_id === j.id && s.kind !== 'rework' && !s.label);
    return std.length > 0 && std.every((s) => s.done_at) && !rework.some((r) => r.job_id === j.id && !r.closed_on);
  });
}
