// Flag a problem (George, 7 Nov 2026): Jobman's job alert. A type with someone responsible, one
// line, photos. Shown on Attention, the job and My day.
import { html, Html } from '../web/html.js';
import { fmtLong, fmtWhen, sydneyDate } from '../domain/dates.js';
import { KINDS, NOTE_MAX, StepKind } from '../domain/steps.js';
import type { IssueRow, IssueType } from '../db/queries.js';
import { can, Person } from '../web/auth.js';
import { morePhotos, photoInput } from './photos.js';
import { answerMessage, flagMessage, ReworkNext, waButton } from './whatsapp.js';

/** The form, in a details box. Multipart, so photos come along; the page shrinks them first. */
export function flagForm(opts: { jobId: number; stepId?: number | null; types: IssueType[]; back: string; label?: string; open?: boolean; big?: boolean }): Html {
  const id = `flag-${opts.jobId}-${opts.stepId ?? 'job'}`;
  return html`<details class="pop flag"${opts.open ? html` open` : ''}><summary class="btn ${opts.big ? 'big' : 'small'}">${opts.label ?? 'Flag a problem'}</summary>
    <form class="popbody" method="post" action="/issues" enctype="multipart/form-data" data-photos>
      <input type="hidden" name="job_id" value="${opts.jobId}">${opts.stepId ? html`<input type="hidden" name="step_id" value="${opts.stepId}">` : ''}
      <input type="hidden" name="back" value="${opts.back}">
      <div class="fixgrid">
        <label class="f">What's wrong<select name="type" required><option value="">Pick one</option>${opts.types.filter((t) => t.active).map((t) => html`<option value="${t.key}">${t.label}${t.responsible_name ? ` (${t.responsible_name})` : ''}</option>`)}</select></label>
      </div>
      <label class="f">What you found (a line, or a list)<textarea class="note" name="note" required maxlength="${NOTE_MAX}" placeholder="e.g. Short 2 sheets of Classic White" id="${id}-note"></textarea></label>
      ${photoInput()}
      <span class="muted small">It goes to whoever looks after that kind of problem, and to George and Christine, and shows on Attention until it's fixed.</span>
      <div class="acts"><button class="btn primary" type="submit">Send the flag</button></div>
    </form></details>`;
}

const STATUS: Record<IssueRow['status'], string> = { open: 'Open', looking: 'Looking at it', fixed: 'Fixed' };

/** Who may move a flag along: Editors, the person responsible for its type, and whoever raised it. */
export function canAct(i: IssueRow, p: Person): boolean {
  return can(p, 'editor') || i.responsible === p.id || i.raised_by === p.id;
}

/** Seen by (George, 2 Dec 2026): has the person responsible opened it, and has whoever raised it seen the answer. For the office. */
function seenLine(i: IssueRow): Html {
  if (i.status !== 'fixed') {
    if (!i.responsible || i.responsible === i.raised_by) return html``;
    const who = (i.responsible_name ?? '').split(' ')[0];
    return i.seen_at ? html`<div class="muted small seenby">Seen by ${who} ${fmtWhen(i.seen_at)}.</div>` : html`<div class="small seenby"><span class="nodate">Not seen by ${who} yet.</span></div>`;
  }
  if (!i.raised_by || !i.closed_at) return html``;
  const who = (i.raised_by_name ?? '').split(' ')[0];
  return i.answer_seen_at ? html`<div class="muted small seenby">${who} saw the answer ${fmtWhen(i.answer_seen_at)}.</div>` : html`<div class="muted small seenby">${who} hasn't seen the answer yet.</div>`;
}

/** An open rework on the flag's job, to close the flag against (George, 27 Nov 2026). */
export interface OpenRework { id: number; cause: string | null; note: string }

export function issueItem(i: IssueRow, person: Person, back: string, showJob = true, reworks?: OpenRework[], next?: ReworkNext): Html {
  const act = canAct(i, person) && i.status !== 'fixed';
  const step = i.step_label || (i.step_kind ? KINDS[i.step_kind as StepKind]?.label : '');
  return html`<div class="item stack issue st-${i.status}" id="i-${i.id}">
    <div class="row" style="align-items:flex-start">
      <div><span class="spill ${i.status === 'fixed' ? 'done' : 'over'}">${STATUS[i.status]}</span> <strong>${i.type_label}</strong>${i.responsible_name ? html` <span class="muted small">· ${i.responsible_name} looks after these</span>` : ''}</div>
      <span class="muted small">${i.raised_by_name ?? 'Unknown'} · ${fmtLong(sydneyDate(i.raised_at))}</span>
    </div>
    <div>${showJob ? html`<a href="/jobs/${i.job_id}${i.step_id ? `#s-${i.step_id}` : ''}" style="color:inherit;font-weight:600">${i.client_name}${i.suburb ? ` · ${i.suburb}` : ''}</a>${step ? ` · ${step}` : ''}: ` : step ? html`<span class="muted">${step}: </span>` : ''}<span class="rwnote">${i.note}</span></div>
    ${i.photo_ids.length ? html`<div class="photos">${i.photo_ids.map((pid) => html`<a href="/issues/${i.id}/photos/${pid}" target="_blank" rel="noopener"><img src="/issues/${i.id}/photos/${pid}" alt="Photo on the flag" loading="lazy"></a>`)}</div>` : ''}
    ${can(person, 'editor') ? seenLine(i) : ''}
    ${can(person, 'editor') && i.status === 'fixed' && i.raised_by && i.raised_by !== person.id ? html`<div class="acts">${waButton(answerMessage(i, next), `Tell ${(i.raised_by_name ?? 'them').split(' ')[0]} on WhatsApp`)}</div>` : ''}
    ${i.status !== 'fixed' && (i.raised_by === person.id || can(person, 'editor')) ? morePhotos(`/issues/${i.id}/photos`, back, i.photo_ids.length) : ''}
    ${i.status === 'fixed' ? html`<div class="muted small">Fixed by ${i.closed_by_name ?? 'someone'}${i.closed_at ? ` on ${fmtLong(sydneyDate(i.closed_at))}` : ''}${i.close_note ? `: ${i.close_note}` : ''}${i.rework_id ? html` · <a href="/jobs/${i.job_id}#rw-${i.rework_id}">see the rework</a>` : ''}</div>` : ''}
    ${act ? html`<div class="acts">
      ${i.status === 'open' ? html`<form method="post" action="/issues/${i.id}/status"><input type="hidden" name="status" value="looking"><input type="hidden" name="back" value="${back}"><button class="btn small" type="submit">Looking at it</button></form>` : ''}
      <details class="pop" style="display:contents"><summary class="btn small primary">Fixed</summary>
        <form class="popbody" method="post" action="/issues/${i.id}/status"><input type="hidden" name="status" value="fixed"><input type="hidden" name="back" value="${back}">
          <label class="f">What was done (optional)<input name="note" maxlength="300"></label>
          <div class="acts"><button class="btn primary small" type="submit">Mark fixed</button></div></form></details>
      ${can(person, 'editor') && !i.rework_id ? html`<a class="btn small" href="/jobs/${i.job_id}?flag=${i.id}#rework">Raise rework for this</a>` : ''}
      ${can(person, 'editor') ? waButton(flagMessage(i)) : ''}
      ${can(person, 'editor') && !i.rework_id ? reworks === undefined
        ? html`<a class="btn small" href="/jobs/${i.job_id}#i-${i.id}">Already in a rework…</a>`
        : reworks.length ? html`<details class="pop" style="display:contents"><summary class="btn small">Already in a rework</summary>
          <form class="popbody" method="post" action="/issues/${i.id}/rework"><input type="hidden" name="back" value="${back}">
            <label class="f">Which rework covers it<select name="rework_id" required>${reworks.map((r) => html`<option value="${r.id}">${r.cause ? `${r.cause[0].toUpperCase()}${r.cause.slice(1)}: ` : ''}${r.note.length > 70 ? `${r.note.slice(0, 70)}…` : r.note}</option>`)}</select></label>
            <span class="muted small">Closes the flag as already raised, linked to that rework.</span>
            <div class="acts"><button class="btn primary small" type="submit">Close the flag</button></div></form></details>` : '' : ''}
    </div>` : ''}
  </div>`;
}

/** The job's panel: open flags, then the form. */
export function issuesPanel(d: { jobId: number; issues: IssueRow[]; person: Person; types: IssueType[]; back: string; reworks?: OpenRework[]; next?: ReworkNext }): Html {
  const open = d.issues.filter((i) => i.status !== 'fixed');
  const fixed = d.issues.filter((i) => i.status === 'fixed').slice(0, 5);
  return html`<section class="panel" id="flags" style="gap:8px">
    <div class="row"><h2>Flagged problems</h2><span class="muted small">${open.length ? `${open.length} open` : 'None open'}</span></div>
    ${open.map((i) => issueItem(i, d.person, d.back, false, d.reworks ?? []))}
    ${fixed.length ? html`<details><summary class="muted small" style="cursor:pointer">${fixed.length} fixed</summary>${fixed.map((i) => issueItem(i, d.person, d.back, false, undefined, d.next))}</details>` : ''}
    ${can(d.person, 'doer') ? flagForm({ jobId: d.jobId, types: d.types, back: d.back }) : ''}
  </section>`;
}
