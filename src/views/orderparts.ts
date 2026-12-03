// Materials ordered, part by part (George, 3 Dec 2026): a checklist under the step, because the orders go to
// different suppliers. Each part is Ordered or N/A; the step ticks itself when all six are settled.
import { html, Html } from '../web/html.js';
import { fmtShort, sydneyDate } from '../domain/dates.js';
import { ORDER_PARTS } from '../domain/steps.js';
import type { OrderCheck } from '../db/queries.js';
import { can, Person } from '../web/auth.js';

/** "4 of 6 settled", for a line on My day and the like. */
export function orderProgress(checks: OrderCheck[]): string {
  const open = ORDER_PARTS.filter((p) => !checks.some((c) => c.part === p.key));
  return open.length ? `${ORDER_PARTS.length - open.length} of ${ORDER_PARTS.length} ordered or N/A · still to order: ${open.map((p) => p.label).join(', ')}` : 'Every order placed';
}

export function orderChecklist(d: { jobId: number; checks: OrderCheck[]; person: Person; back: string; done?: boolean }): Html {
  const edit = can(d.person, 'doer');
  const btn = (part: string, state: string, label: string, cls = '') => html`<form method="post" action="/jobs/${d.jobId}/order-parts"><input type="hidden" name="part" value="${part}"><input type="hidden" name="state" value="${state}"><input type="hidden" name="back" value="${d.back}"><button class="btn small${cls}" type="submit">${label}</button></form>`;
  // A step ticked with no parts on record (before the checklist existed) had everything ordered.
  const implied = (key: string) => (d.done && !d.checks.some((c) => c.part === key) ? { part: key, state: 'ordered' as const, set_by_name: null, set_at: '', job_id: d.jobId } : undefined);
  const settled = ORDER_PARTS.filter((p) => d.checks.some((c) => c.part === p.key) || implied(p.key)).length;
  return html`<div class="oparts" id="oparts">
    <div class="muted small">${settled} of ${ORDER_PARTS.length} settled. Tick each order as it's placed, or N/A when this job doesn't need it. The step ticks itself when all six are settled.</div>
    ${ORDER_PARTS.map((p) => {
      const c = d.checks.find((x) => x.part === p.key) ?? implied(p.key);
      return html`<div class="opart${c ? ` ${c.state}` : ''}" id="op-${p.key}">
        <span class="box" aria-hidden="true">${c?.state === 'ordered' ? '✓' : c?.state === 'na' ? '–' : ''}</span>
        <span class="op-what"><strong>${p.label}</strong>${c ? html` <span class="muted small">${c.state === 'ordered' ? 'Ordered' : 'N/A on this job'}${c.set_at ? ` · ${fmtShort(sydneyDate(c.set_at))}` : ''}${c.set_by_name ? ` · ${c.set_by_name.split(' ')[0]}` : ''}</span>` : html` <span class="nodate small">to order</span>`}</span>
        ${edit ? html`<span class="op-acts">${c ? btn(p.key, 'todo', 'Undo') : html`${btn(p.key, 'ordered', 'Ordered', ' primary')}${btn(p.key, 'na', 'N/A')}`}</span>` : ''}
      </div>`;
    })}
  </div>`;
}
