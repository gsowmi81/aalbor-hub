// Usage (George, 2 Dec 2026): who opens the hub, how often, on what, and what they do there. Owners only.
import { html, Html } from '../web/html.js';
import { fmtLong, fmtShort, fmtWhen, sydneyDate, addDays } from '../domain/dates.js';
import type { Usage, UsagePerson } from '../db/usage.js';

const ROLE = { editor: 'Office', doer: 'Floor and site', viewer: 'Viewer' } as const;
const VIA: Record<string, string> = { direct: 'Opened the hub themselves', whatsapp: 'From a WhatsApp link', qr: 'Scanned a QR code', email: 'From an email', link: 'An installer link' };

function strip(p: UsagePerson, from: string): Html {
  return html`<span class="ustrip" role="img" aria-label="${p.days.filter(Boolean).length} of ${p.days.length} days">${p.days.map((n, i) => html`<i class="${n ? (n >= 10 ? 'd3' : n >= 3 ? 'd2' : 'd1') : ''}" title="${fmtShort(addDays(from, i))}: ${n ? `${n} ${n === 1 ? 'screen' : 'screens'}` : 'nothing'}"></i>`)}</span>`;
}

function row(p: UsagePerson, u: Usage): Html {
  const active = p.days.filter(Boolean).length;
  const quiet = !p.last_seen ? 'Never seen' : sydneyDate(p.last_seen) < addDays(u.to, -6) ? 'Quiet for a week' : '';
  const site = p.role === 'doer';
  return html`<tr${quiet ? html` class="quiet"` : ''}>
    <td class="full"><strong>${p.name}</strong> <span class="muted small">${p.link_only ? 'Installer (link)' : ROLE[p.role]}</span>${quiet ? html` <span class="spill over">${quiet}</span>` : ''}</td>
    <td data-l="Last seen">${p.last_seen ? fmtWhen(p.last_seen) : 'Never'}</td>
    <td data-l="Days">${strip(p, u.from)} <span class="muted small">${active} of ${p.days.length}</span></td>
    <td data-l="Visits" class="num">${p.visits || ''}${p.visits ? html` <span class="muted small">· ${p.minutes} min</span>` : ''}</td>
    <td data-l="On a phone" class="num">${p.opens ? `${p.phone}%` : ''}</td>
    <td data-l="Mostly">${p.top.length ? p.top.map((t) => `${t.screen} ${t.n}`).join(' · ') : html`<span class="muted">Nothing opened</span>`}</td>
    <td data-l="Their steps ticked" class="num">${site && (p.ticked || p.tickedByOthers) ? html`<strong>${p.ticked}</strong> by them · <span class="${p.tickedByOthers > p.ticked ? 'nodate' : 'muted'}">${p.tickedByOthers} by someone else</span>` : p.ticked || ''}</td>
    <td data-l="Flags" class="num">${p.flags || ''}</td>
    <td data-l="Photos" class="num">${p.photos || ''}</td>
  </tr>`;
}

export function usagePage(u: Usage): Html {
  const staff = u.people.filter((p) => !p.link_only);
  const installers = u.people.filter((p) => p.link_only);
  const used = u.screens.filter((s) => s.opens);
  const unused = u.screens.filter((s) => !s.opens);
  const head = html`<thead><tr><th>Who</th><th>Last seen</th><th>Days active</th><th class="num">Visits</th><th class="num">On a phone</th><th>Mostly</th><th class="num">Their steps ticked</th><th class="num">Flags</th><th class="num">Photos</th></tr></thead>`;
  const total = u.via.reduce((a, v) => a + v.opens, 0);
  return html`
  <p class="muted">${fmtLong(u.from)} to ${fmtLong(u.to)}. A visit is a run of activity with no gap over 30 minutes. "Their steps" are the steps in a person's areas or with their name on them.
    ${u.since ? html`Recording started ${fmtLong(sydneyDate(u.since))}.` : html`<strong>Nothing has been recorded yet.</strong>`} <a href="/usage?days=${u.people[0]?.days.length === 28 ? 14 : 28}">${u.people[0]?.days.length === 28 ? 'Show 14 days' : 'Show 28 days'}</a></p>
  <section class="panel"><h2>People</h2>
    <div class="tl-box sm-flow"><table class="list smc usage">${head}<tbody>${staff.map((p) => row(p, u))}</tbody></table></div>
  </section>
  ${installers.length ? html`<section class="panel"><h2>Installers on a job link</h2>
    <div class="tl-box sm-flow"><table class="list smc usage">${head}<tbody>${installers.map((p) => row(p, u))}</tbody></table></div></section>` : ''}
  <section class="panel"><h2>Screens</h2>
    <p class="muted small">How often each screen was opened and by how many people. The ones nobody opened are candidates to fix or cut.</p>
    <div class="tl-box sm-flow"><table class="list smc"><thead><tr><th>Screen</th><th class="num">Opened</th><th class="num">People</th></tr></thead>
      <tbody>${used.map((s) => html`<tr><td class="full">${s.screen}</td><td data-l="Opened" class="num">${s.opens}</td><td data-l="People" class="num">${s.people}</td></tr>`)}</tbody></table></div>
    ${unused.length ? html`<p><strong>Not opened by anyone:</strong> ${unused.map((s) => s.screen).join(', ')}.</p>` : ''}
  </section>
  ${total ? html`<section class="panel"><h2>How people get here</h2>
    <div class="pills">${u.via.map((v) => html`<span class="pill">${VIA[v.via] ?? v.via}: <strong>${v.opens}</strong> (${Math.round((v.opens / total) * 100)}%)</span>`)}</div></section>` : ''}
  <p class="muted small">What is recorded: who opened which screen and job, when, on a phone or a computer, how they got there, and each plan or file opened. Nothing outside the hub, and no location. Kept twelve months; weekly totals after that. Only owners see this screen.</p>`;
}
