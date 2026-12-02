// Send to WhatsApp (George, 2 Dec 2026). The hub writes the message; the button opens WhatsApp with it filled
// in, and whoever tapped it picks the group or person. No phone numbers are stored and nothing is sent by the
// hub itself. Links carry ?via=wa so the hub knows a visit came from WhatsApp.
import { html, Html } from '../web/html.js';
import { config } from '../config.js';
import { fmtRange, fmtShort } from '../domain/dates.js';
import { jobTitle, StepRow, stepLabel } from '../domain/checks.js';
import type { IssueRow } from '../db/queries.js';

export const waHref = (text: string): string => `https://wa.me/?text=${encodeURIComponent(text)}`;

export function waButton(text: string, label = 'Send to WhatsApp', cls = 'btn small wa'): Html {
  return html`<a class="${cls}" href="${waHref(text)}" target="_blank" rel="noopener">${label}</a>`;
}

/** A hub address for a message, marked as coming from WhatsApp. */
export function waLink(path: string): string {
  const [p, hash] = path.split('#');
  return `${config.appUrl}${p}${p.includes('?') ? '&' : '?'}via=wa${hash ? `#${hash}` : ''}`;
}

/** The next dated, open step of each rework: what "your fix is booked for…" reads from. */
export type ReworkNext = Map<number, { label: string; start_date: string; end_date: string | null }>;
export function reworkNext(steps: StepRow[]): ReworkNext {
  const out: ReworkNext = new Map();
  for (const s of steps) {
    if (!s.rework_id || s.done_at || !s.start_date) continue;
    const have = out.get(s.rework_id);
    if (!have || s.start_date < have.start_date) out.set(s.rework_id, { label: stepLabel(s), start_date: s.start_date, end_date: s.end_date ?? null });
  }
  return out;
}

/** What became of a flag, in a line: the answer whoever raised it is waiting for. */
export function flagAnswer(i: IssueRow, next?: ReworkNext): string {
  const fix = i.rework_id ? next?.get(i.rework_id) : undefined;
  const bits: string[] = [];
  if (i.status === 'fixed') bits.push(`Answered by ${(i.closed_by_name ?? 'the office').split(' ')[0]}${i.close_note && i.close_note !== 'Already in a rework' ? `: ${i.close_note}` : ''}`);
  else if (i.status === 'looking') bits.push('Being looked at');
  if (i.rework_id) bits.push(fix ? `Fix booked: ${fix.label}, ${fmtRange(fix.start_date, fix.end_date)}` : 'A rework is raised; the date is still to be set');
  return bits.join('. ');
}

export function flagMessage(i: IssueRow): string {
  return [`FLAG: ${i.type_label}`, `${i.client_name}${i.suburb ? ` · ${i.suburb}` : ''}`, `${(i.raised_by_name ?? 'Someone').split(' ')[0]}: ${i.note}`,
    i.photo_ids.length ? `${i.photo_ids.length} ${i.photo_ids.length === 1 ? 'photo' : 'photos'} in the hub` : '', waLink(`/jobs/${i.job_id}#i-${i.id}`)].filter(Boolean).join('\n');
}

export function answerMessage(i: IssueRow, next?: ReworkNext): string {
  const short = i.note.length > 80 ? `${i.note.slice(0, 80)}…` : i.note;
  return [`${(i.raised_by_name ?? '').split(' ')[0] || 'Team'}, your flag on ${i.client_name}${i.suburb ? ` · ${i.suburb}` : ''}:`, `"${short}"`, `${flagAnswer(i, next) || 'Fixed'}.`, waLink('/sites')].join('\n');
}

/** "Tomorrow on site": every site step on a day, for the site group. */
export function dayMessage(day: string, rows: { step: StepRow; job: { client_name: string; suburb: string; job_number?: string | null } }[]): string {
  return [`On site ${fmtShort(day)}:`, ...rows.map((r) => `• ${jobTitle(r.job)}: ${stepLabel(r.step)}${r.step.owner ? ` (${r.step.owner})` : ''}`), waLink('/sites')].join('\n');
}

export function installerMessage(name: string, job: { client_name: string; suburb: string }, install: { start_date: string | null; end_date?: string | null } | undefined, token: string): string {
  return [`${name.split(' ')[0]}, your site page for ${job.client_name}${job.suburb ? `, ${job.suburb}` : ''}${install?.start_date ? ` (install ${fmtRange(install.start_date, install.end_date ?? null)})` : ''}.`,
    'Plans, a daily log with photos, and a button for anything missing. No sign-in needed:', `${config.appUrl}/site/go/${token}?via=wa`].join('\n');
}
