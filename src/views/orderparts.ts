// Materials ordered, order by order (George, 3 Dec 2026): a checklist under the step, because the orders go to
// different suppliers. Six standard orders on every job, plus any extra added to this one. Each is Ordered or
// N/A; the step ticks itself when all are settled. Only Editors (George and Christine) say an order is placed.
import { html, Html } from '../web/html.js';
import { fmtShort, sydneyDate } from '../domain/dates.js';
import { ORDER_PARTS } from '../domain/steps.js';
import type { OrderCheck } from '../db/queries.js';
import { can, Person } from '../web/auth.js';

interface Line { key: string; id?: number; label: string; check?: Pick<OrderCheck, 'state' | 'set_at' | 'set_by_name'>; extra: boolean }

/** The job's orders in list order: the six, then the extras. A ticked step with nothing on record had the six ordered. */
function lines(checks: OrderCheck[], done: boolean): Line[] {
  const std: Line[] = ORDER_PARTS.map((p) => {
    const c = checks.find((x) => x.part === p.key);
    return { key: p.key, label: p.label, extra: false, check: c ?? (done ? { state: 'ordered' as const, set_at: '', set_by_name: null } : undefined) };
  });
  const extras: Line[] = checks.filter((c) => c.part === 'extra').map((c) => ({ key: `x${c.id}`, id: c.id, label: c.label, extra: true, check: c.state === 'todo' ? undefined : c }));
  return [...std, ...extras];
}

/** "4 of 6 ordered or N/A · still to order: Runners, Handles", for a line on My day. */
export function orderProgress(checks: OrderCheck[]): string {
  const all = lines(checks, false);
  const open = all.filter((l) => !l.check);
  return open.length ? `${all.length - open.length} of ${all.length} ordered or N/A · still to order: ${open.map((l) => l.label).join(', ')}` : 'Every order placed';
}

export function orderChecklist(d: { jobId: number; checks: OrderCheck[]; person: Person; back: string; done?: boolean }): Html {
  const edit = can(d.person, 'editor');
  const all = lines(d.checks, !!d.done);
  const settled = all.filter((l) => l.check).length;
  const btn = (l: Line, state: string, label: string, cls = '') => html`<form method="post" action="/jobs/${d.jobId}/order-parts">${l.id ? html`<input type="hidden" name="id" value="${l.id}">` : html`<input type="hidden" name="part" value="${l.key}">`}<input type="hidden" name="state" value="${state}"><input type="hidden" name="back" value="${d.back}"><button class="btn small${cls}" type="submit">${label}</button></form>`;
  return html`<div class="oparts" id="oparts">
    <div class="muted small">${settled} of ${all.length} settled. ${edit ? "Tick each order as it's placed, or N/A when this job doesn't need it. The step ticks itself when all are settled." : 'George or Christine tick each order as it is placed.'}</div>
    ${all.map((l) => {
      const c = l.check;
      return html`<div class="opart${c ? ` ${c.state}` : ''}" id="op-${l.key}">
        <span class="box" aria-hidden="true">${c?.state === 'ordered' ? '✓' : c?.state === 'na' ? '–' : ''}</span>
        <span class="op-what"><strong>${l.label}</strong>${c ? html`<span class="muted small">${c.state === 'ordered' ? 'Ordered' : 'N/A on this job'}${c.set_at ? ` · ${fmtShort(sydneyDate(c.set_at))}` : ''}${c.set_by_name ? ` · ${c.set_by_name.split(' ')[0]}` : ''}</span>` : html`<span class="nodate small">to order</span>`}
          ${l.extra ? html`<span class="muted small">Added for this job${edit && !c ? html` · <form method="post" action="/jobs/${d.jobId}/order-parts/${l.id}/remove" style="display:inline"><input type="hidden" name="back" value="${d.back}"><button class="linkbtn small" type="submit" aria-label="Remove ${l.label} from this job's list">Remove</button></form>` : ''}</span>` : ''}</span>
        ${edit ? html`<span class="op-acts">${c ? btn(l, 'todo', 'Undo') : html`${btn(l, 'ordered', 'Ordered', ' primary')}${btn(l, 'na', 'N/A')}`}</span>` : ''}
      </div>`;
    })}
    ${edit ? html`<form class="opart op-add" method="post" action="/jobs/${d.jobId}/order-parts/add"><input type="hidden" name="back" value="${d.back}">
      <label class="sr-only" for="op-new-${d.jobId}">Another order for this job</label>
      <input id="op-new-${d.jobId}" name="label" maxlength="40" required placeholder="Add an order, e.g. Benchtop brackets">
      <button class="btn small" type="submit">Add</button></form>` : ''}
  </div>`;
}
