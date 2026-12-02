// On Attention (George, 2 Dec 2026): the sites coming up, and the tidy-up lists.
import { html, Html } from '../web/html.js';
import { fmtRange, fmtShort, Iso, sydneyDate } from '../domain/dates.js';
import { JobRow, jobTitle, ReworkRow, StepRow } from '../domain/checks.js';
import type { SiteWatch } from '../domain/sitewatch.js';
import { can, Person } from '../web/auth.js';
import { dayMessage, waButton } from './whatsapp.js';
import { CAUSES } from './job.js';

export interface WatchView {
  person: Person;
  watch: SiteWatch[];
  /** The next working day and what's on site then, for the site group. */
  nextDay: Iso;
  nextSteps: { step: StepRow; job: JobRow }[];
}

export function sitesPanel(d: WatchView): Html {
  if (!d.watch.length && !d.nextSteps.length) return html``;
  const editor = can(d.person, 'editor');
  const warned = d.watch.filter((w) => w.warn.length).length;
  return html`<section class="panel" id="sites" style="gap:6px">
    <div class="row"><h2>Sites coming up</h2><span class="muted small">Installs in the next week: plans, installer, link.${warned ? ` ${warned} to sort.` : ' All set.'}</span></div>
    ${editor && d.nextSteps.length ? html`<div class="acts">${waButton(dayMessage(d.nextDay, d.nextSteps), `Send ${fmtShort(d.nextDay)}'s sites to WhatsApp (${d.nextSteps.length})`)}</div>` : ''}
    ${d.watch.map((w) => html`<div class="item stack" id="w-${w.job.id}">
      <div class="row" style="align-items:flex-start"><div><a href="/jobs/${w.job.id}#site" style="color:inherit;font-weight:700">${jobTitle(w.job)}</a> <span class="muted small">Install ${fmtRange(w.install.start_date ?? null, w.install.end_date ?? null)}${w.inDays <= 0 ? ' · under way' : w.inDays === 1 ? ' · next working day' : ''}</span></div>
        ${w.warn.length ? '' : html`<span class="spill done">Set</span>`}</div>
      ${w.warn.length ? html`<div class="pills">${w.warn.map((x) => html`<span class="spill over">${x}</span>`)}</div>` : ''}
      ${w.links.map((l) => html`<div class="row small"><span>${l.person_name}: ${l.last_used_at ? `opened the link ${fmtShort(sydneyDate(l.last_used_at))}` : l.shared_at ? `link sent ${fmtShort(sydneyDate(l.shared_at))}, not opened` : 'link not sent'}${w.plans ? (l.openedPlans ? ' · has opened the plans' : ' · plans not opened') : ''}</span>
        ${editor ? html`<form method="post" action="/site-links/${l.id}/whatsapp" target="_blank" data-plain><button class="btn small wa" type="submit">${l.shared_at ? 'Send again' : 'Send to WhatsApp'}</button></form>` : ''}</div>`)}
      ${editor && (!w.plans || !w.links.length) ? html`<div class="acts">${!w.plans ? html`<a class="btn small" href="/jobs/${w.job.id}#files">Add the plans</a>` : ''}${!w.links.length ? html`<a class="btn small" href="/jobs/${w.job.id}#site">Name the installer</a>` : ''}</div>` : ''}
    </div>`)}
  </section>`;
}

export interface TidyView {
  person: Person;
  toClose: (ReworkRow & { client_name: string; suburb: string })[];
  toComplete: JobRow[];
}

export function tidyPanel(d: TidyView): Html {
  if (!can(d.person, 'editor') || (!d.toClose.length && !d.toComplete.length)) return html``;
  return html`<section class="panel" id="tidy" style="gap:6px">
    <div class="row"><h2>Ready to close</h2><span class="muted small">Finished work still open. Not counted on the tab.</span></div>
    ${d.toComplete.length ? html`<details class="att"${d.toComplete.length <= 3 ? html` open` : ''}><summary class="att-sum"><span class="att-job"><strong>${d.toComplete.length} ${d.toComplete.length === 1 ? 'job' : 'jobs'} with every step done</strong><span class="muted small">Mark complete and it leaves the Board, the Pipeline and Attention.</span></span></summary>
      <div class="att-body">${d.toComplete.map((j) => html`<div class="item"><div class="what"><a href="/jobs/${j.id}" style="color:inherit">${jobTitle(j)}</a> <span class="muted small">${j.job_number ?? ''}</span></div>
        <form method="post" action="/jobs/${j.id}/complete"><input type="hidden" name="back" value="/attention#tidy"><button class="btn small primary" type="submit">Mark complete</button></form></div>`)}</div></details>` : ''}
    ${d.toClose.length ? html`<details class="att"${d.toClose.length <= 3 ? html` open` : ''}><summary class="att-sum"><span class="att-job"><strong>${d.toClose.length} rework with every item ticked</strong><span class="muted small">Close each with its rough extra hours and material dollars (0 is fine).</span></span></summary>
      <div class="att-body">${d.toClose.map((r) => html`<form class="item stack" method="post" action="/rework/${r.id}/close" id="tc-${r.id}"><input type="hidden" name="back" value="/attention#tidy">
        <div><a href="/jobs/${r.job_id}#rw-${r.id}" style="color:inherit;font-weight:600">${r.client_name}${r.suburb ? ` · ${r.suburb}` : ''}</a>: <span class="rwnote">${r.note.length > 140 ? `${r.note.slice(0, 140)}…` : r.note}</span></div>
        <div class="fixgrid">
          <label class="f">Cause<select name="cause" required>${r.cause ? '' : html`<option value="">Pick one</option>`}${CAUSES.map((c) => html`<option value="${c}"${c === r.cause ? html` selected` : ''}>${c[0].toUpperCase()}${c.slice(1)}</option>`)}</select></label>
          <label class="f">Extra hours<input name="extra_hours" inputmode="decimal" value="0" required></label>
          <label class="f">Extra material $<input name="extra_material_cost" inputmode="decimal" value="0" required></label>
        </div>
        <div class="acts"><button class="btn small primary" type="submit">Close the rework</button></div></form>`)}</div></details>` : ''}
  </section>`;
}

/** Catch-up (George, 2 Dec 2026): everything dated up to today and not ticked, one list, one Save. */
export function catchUpPage(d: { today: Iso; groups: { job: JobRow; steps: StepRow[] }[]; label: (s: StepRow) => string }): Html {
  const n = d.groups.reduce((a, g) => a + g.steps.length, 0);
  if (!n) return html`<section class="panel"><p style="font-weight:600">Nothing to catch up on: every step dated up to today is ticked.</p><p><a href="/attention">Back to Attention</a></p></section>`;
  return html`<form method="post" action="/catch-up" class="stack" style="gap:12px;max-width:760px">
    <p class="muted">${n} ${n === 1 ? 'step is' : 'steps are'} dated today or earlier and not ticked. Tick the ones that are done and save once. A step that isn't done yet needs a new date instead: tap its job.</p>
    ${d.groups.map((g) => html`<section class="panel" style="gap:2px"><div class="row"><h2><a href="/jobs/${g.job.id}" style="color:inherit">${jobTitle(g.job)}</a></h2><span class="muted small">${g.job.job_number ?? ''}</span></div>
      ${g.steps.map((s) => html`<label class="cu-row"><input type="checkbox" name="s" value="${s.id}"><span class="cu-what">${s.kind === 'rework' ? html`<span style="color:var(--rw);font-weight:700">Rework · </span>` : ''}${d.label(s)}</span>
        <span class="muted small">${fmtRange(s.start_date ?? null, s.end_date ?? null)}${s.owner ? ` · ${s.owner}` : ''}</span></label>`)}</section>`)}
    <div class="acts cu-save"><button class="btn primary" type="submit">Tick the ones that are done</button><a class="btn" href="/attention">Cancel</a></div>
  </form>`;
}
