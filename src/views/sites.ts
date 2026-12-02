// My sites (George, 2 Dec 2026): what a site manager lands on. One card per job they have on site this week, with
// the plans and three buttons: Photos, Problem, Finished. Flags work because a photo and a line get an answer the
// same day; this screen is built on that habit. My day is still under More.
import { html, Html } from '../web/html.js';
import { addDays, fmtRange, fmtShort, Iso, mondayOf, sydneyDate } from '../domain/dates.js';
import { rowOf } from '../domain/steps.js';
import { jobTitle, lastDate, StepRow, stepLabel } from '../domain/checks.js';
import type { FullJob, IssueRow, IssueType, JobFile } from '../db/queries.js';
import { can, Person } from '../web/auth.js';
import { fileLink } from './files.js';
import { flagForm, issueItem } from './issues.js';
import { asksOnDone, installDoneForm } from './install.js';
import { isMine } from './me.js';
import { photoInput } from './photos.js';
import { flagAnswer, ReworkNext } from './whatsapp.js';

const SITE_ROWS = ['measure', 'install', 'stone'];

/** Someone who works on site and not in the factory: they land on My sites. */
export function isSitePerson(p: Pick<Person, 'role' | 'areas' | 'job_scope'>): boolean {
  return p.role === 'doer' && !p.job_scope && (p.areas.includes('install') || p.areas.includes('measure')) && !p.areas.includes('factory');
}

/** An install the office ticked without the site answers (George, 2 Dec 2026): a site manager confirms it. */
export function needsConfirm(s: StepRow): boolean {
  return asksOnDone(s) && !!s.done_at && s.gaps_adjusted == null && s.site_clean == null;
}

export interface SitesData {
  person: Person;
  today: Iso;
  jobs: FullJob[];
  steps: StepRow[];
  files: Map<number, JobFile[]>;
  types: IssueType[];
  /** Flags this person raised or looks after: open ones, and ones answered in the last week. */
  issues: IssueRow[];
  next: ReworkNext;
  message: string;
  undo?: StepRow;
  saturdays?: boolean;
}

function finish(s: StepRow, back: string): Html {
  if (asksOnDone(s)) return installDoneForm(s, back, html`Install finished: sign it off`, 'pop install site-fin');
  return html`<form method="post" action="/steps/${s.id}/done"><input type="hidden" name="done" value="1"><input type="hidden" name="back" value="${back}">
    <button class="btn big primary" type="submit">${stepLabel(s)} done</button></form>`;
}

function card(job: FullJob, steps: StepRow[], d: SitesData): Html {
  const back = `/sites#j-${job.id}`;
  const files = d.files.get(job.id) ?? [];
  const late = steps.some((s) => lastDate(s)! < d.today);
  const waiting = steps.find((s) => s.site_finished_at && asksOnDone(s));
  return html`<section class="panel sitecard${late ? ' sc-late' : ''}" id="j-${job.id}">
    <div class="row" style="align-items:flex-start"><a class="sc-job" href="/jobs/${job.id}">${jobTitle(job)}</a><span class="muted small">${job.job_number ?? ''}</span></div>
    ${steps.map((s) => html`<div class="sc-step lane-${rowOf(s)}" id="c-${s.id}"><strong>${s.kind === 'rework' ? html`<span style="color:var(--rw)">Rework · </span>` : ''}${stepLabel(s)}</strong>
      <span>${fmtRange(s.start_date ?? null, s.end_date ?? null)}${lastDate(s)! < d.today ? html` · <span class="nodate">not ticked yet</span>` : ''}${s.pinned ? ' · pinned' : ''}</span></div>`)}
    ${waiting ? html`<div class="notice" style="padding:6px 10px"><span class="small">The installer says it's finished (${fmtShort(sydneyDate(waiting.site_finished_at!))}). Inspect, then sign it off under Finished. <a href="/jobs/${job.id}#site">Their log and photos</a></span></div>` : ''}
    ${files.length || job.drawings_url ? html`<div class="sc-plans">${files.map((f) => fileLink(f, 'btn small'))}${job.drawings_url ? html`<a class="btn small" href="${job.drawings_url}" target="_blank" rel="noopener">Drawings folder ↗</a>` : ''}</div>`
      : html`<div class="muted small">No plans in the hub for this job yet. Ask the office.</div>`}
    ${can(d.person, 'doer') ? html`<div class="site-acts">
      <details class="pop"><summary class="btn big">Photos</summary>
        <form class="popbody" method="post" action="/jobs/${job.id}/site-log" enctype="multipart/form-data" data-photos><input type="hidden" name="back" value="${back}">
          ${photoInput('Photos from site')}
          <label class="f">A line about them (optional)<input name="note" maxlength="300" placeholder="e.g. Check measure done, walls out 10 mm at the fridge"></label>
          <div class="acts"><button class="btn primary" type="submit">Send the photos</button></div></form></details>
      ${flagForm({ jobId: job.id, stepId: steps[0]?.id, types: d.types, back, label: 'Problem', big: true })}
      <details class="pop"><summary class="btn big primary">Finished</summary>
        <div class="popbody">${steps.map((s) => finish(s, back))}<span class="muted small">Tap the one that's done. The office sees it straight away.</span></div></details>
    </div>` : ''}
  </section>`;
}

/** A flag this person raised, with what became of it. */
function myFlag(i: IssueRow, d: SitesData): Html {
  const answer = flagAnswer(i, d.next);
  return html`<div class="item stack" id="i-${i.id}">
    <div class="row" style="align-items:flex-start"><div><span class="spill ${i.status === 'fixed' ? 'done' : 'over'}">${i.status === 'fixed' ? 'Answered' : i.status === 'looking' ? 'Being looked at' : 'Sent'}</span> <strong>${i.client_name}</strong> <span class="muted small">${i.type_label}</span></div>
      <span class="muted small">${fmtShort(sydneyDate(i.raised_at))}</span></div>
    <div class="rwnote">${i.note.length > 160 ? `${i.note.slice(0, 160)}…` : i.note}</div>
    <div class="${answer ? 'sc-answer' : 'muted small'}">${answer || 'No answer yet. It is on the office\'s Attention list.'}${i.rework_id ? html` <a href="/jobs/${i.job_id}#rw-${i.rework_id}">See the rework</a>` : ''}</div>
  </div>`;
}

export function sitesPage(d: SitesData): Html {
  const jobById = new Map(d.jobs.map((j) => [j.id, j]));
  const live = new Set(d.jobs.filter((j) => j.status === 'live').map((j) => j.id));
  const mon = mondayOf(d.today);
  const weekEnd = addDays(mon, d.saturdays ? 5 : 4);
  const nextEnd = addDays(mon, 11 + (d.saturdays ? 1 : 0));
  const mine = d.steps.filter((s) => live.has(s.job_id) && !s.done_at && s.start_date && s.start_date <= nextEnd && isMine(s, d.person) && SITE_ROWS.includes(rowOf(s)));
  const byJob = new Map<number, StepRow[]>();
  for (const s of mine.sort((a, b) => a.start_date!.localeCompare(b.start_date!))) byJob.set(s.job_id, [...(byJob.get(s.job_id) ?? []), s]);
  const groups = [...byJob.entries()].map(([id, steps]) => ({ job: jobById.get(id)!, steps, first: steps[0].start_date! }));
  const now = groups.filter((g) => g.first <= d.today);
  const week = groups.filter((g) => g.first > d.today && g.first <= weekEnd);
  const later = groups.filter((g) => g.first > weekEnd);
  const confirm = d.steps.filter((s) => needsConfirm(s) && jobById.has(s.job_id) && sydneyDate(s.done_at!) >= addDays(d.today, -14) && d.person.areas.includes('install'));
  const theirs = d.issues.filter((i) => i.raised_by === d.person.id);
  const toLook = d.issues.filter((i) => i.raised_by !== d.person.id && i.status !== 'fixed');
  const section = (title: string, list: typeof groups, empty: string) => html`<h2 class="sc-h">${title}${list.length ? html` <span class="muted small">${list.length}</span>` : ''}</h2>
    ${list.length ? list.map((g) => card(g.job, g.steps, d)) : html`<p class="muted">${empty}</p>`}`;
  return html`<div class="job sites" style="max-width:640px">
    ${d.undo ? html`<div class="notice ok undo" role="status"><span>Ticked ${stepLabel(d.undo)} for ${jobById.get(d.undo.job_id) ? jobTitle(jobById.get(d.undo.job_id)!) : 'the job'}.</span>
      <form method="post" action="/steps/${d.undo.id}/done" style="display:inline"><input type="hidden" name="done" value="0"><input type="hidden" name="back" value="/sites"><button class="btn small" type="submit">Undo</button></form></div>` : ''}
    ${d.message ? html`<div class="me-msg" role="note">${d.message}</div>` : ''}
    ${section('Now', now, 'Nothing on site for you today.')}
    ${toLook.length ? html`<section class="panel" style="gap:4px"><div class="row"><h2>Flags for you to sort</h2><span class="muted small">${toLook.length}</span></div>${toLook.slice(0, 5).map((i) => issueItem(i, d.person, '/sites'))}</section>` : ''}
    ${theirs.length ? html`<section class="panel" style="gap:4px"><div class="row"><h2>Your flags</h2><span class="muted small">What became of them</span></div>${theirs.slice(0, 8).map((i) => myFlag(i, d))}</section>` : ''}
    ${confirm.length ? html`<section class="panel" style="gap:6px"><div class="row"><h2>Installs to confirm</h2><span class="muted small">${confirm.length}</span></div>
      <p class="muted small">The office ticked these as installed. You were there: say how it was left and add the finished photos.</p>
      ${confirm.map((s) => html`<details class="pop item stack" id="c-${s.id}"><summary class="btn">${jobById.get(s.job_id) ? jobTitle(jobById.get(s.job_id)!) : 'Install'} · confirm</summary>
        <form class="popbody" method="post" action="/steps/${s.id}/confirm" enctype="multipart/form-data" data-photos><input type="hidden" name="back" value="/sites">
        <div class="fixgrid">
          <fieldset class="f yn"><legend>Gaps adjusted?</legend><label><input type="radio" name="gaps" value="1" required> Yes</label><label><input type="radio" name="gaps" value="0"> No</label></fieldset>
          <fieldset class="f yn"><legend>Site left clean?</legend><label><input type="radio" name="clean" value="1" required> Yes</label><label><input type="radio" name="clean" value="0"> No</label></fieldset>
        </div>
        ${photoInput('Finished photos')}
        <div class="acts"><button class="btn primary" type="submit">Confirm the install</button></div></form></details>`)}</section>` : ''}
    ${section('Later this week', week, 'Nothing more this week.')}
    ${later.length ? html`<details class="sc-later"><summary><h2 class="sc-h" style="display:inline">Next week</h2> <span class="muted small">${later.length}</span></summary>${later.map((g) => card(g.job, g.steps, d))}</details>` : ''}
    <p class="muted small">Looking for a job that isn't here? Use Find a job at the top, or <a href="/me">My day</a> for every step with your name on it.</p>
  </div>`;
}
