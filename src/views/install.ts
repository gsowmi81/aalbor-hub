// Done with photos on install (George, 7 Nov 2026; R13): Jobman's install checklist cut to what
// matters. Ticking Install cabinets done asks whether the gaps were adjusted and the site left
// clean, and takes photos (twelve in one go since 2 Dec 2026, and more after). They sit on the job and in History.
import { html, Html } from '../web/html.js';
import type { StepRow } from '../domain/checks.js';
import { morePhotos, photoInput } from './photos.js';

export type InstallStep = Pick<StepRow, 'id' | 'kind' | 'label' | 'done_at' | 'gaps_adjusted' | 'site_clean'>;

/** Only the standard Install cabinets step asks the questions. */
export function asksOnDone(s: Pick<StepRow, 'kind' | 'label'>): boolean {
  return s.kind === 'install' && !s.label;
}

/** The tick as a small form: the two questions, photos, Done. Posts to the usual done route, multipart. */
/**
 * The office ticking for someone else (George, 2 Dec 2026) doesn't answer for the site: the two questions are
 * optional for an Editor, and left blank they go to the site manager on My sites to confirm.
 */
export function installDoneForm(s: InstallStep, back: string, summary: Html, cls = 'pop install', office = false): Html {
  const req = office ? html`` : html` required`;
  return html`<details class="${cls}"><summary class="check" aria-label="Install cabinets: tap when done" role="button">${summary}</summary>
    <form class="popbody" method="post" action="/steps/${s.id}/done" enctype="multipart/form-data" data-photos>
      <input type="hidden" name="done" value="1"><input type="hidden" name="back" value="${back}">
      <div class="fixgrid">
        <fieldset class="f yn"><legend>Gaps adjusted?</legend><label><input type="radio" name="gaps" value="1"${req}> Yes</label><label><input type="radio" name="gaps" value="0"> No</label></fieldset>
        <fieldset class="f yn"><legend>Site left clean?</legend><label><input type="radio" name="clean" value="1"${req}> Yes</label><label><input type="radio" name="clean" value="0"> No</label></fieldset>
      </div>
      ${office ? html`<span class="muted small">Weren't on site? Leave both blank: the tick is saved and the site manager is asked to confirm the gaps, the clean-up and the photos.</span>` : ''}
      ${photoInput()}
      <div class="acts"><button class="btn primary" type="submit">Install done</button></div>
    </form></details>`;
}

/** After the tick: the answers and the photos, under the step. */
export function installSummary(s: InstallStep, photoIds: number[], add?: { back: string }): Html {
  if (!s.done_at || !asksOnDone(s) && !photoIds.length) return html``;
  const waiting = asksOnDone(s) && s.gaps_adjusted == null && s.site_clean == null;
  const yn = (v: boolean | null | undefined, what: string) => v == null ? '' : html`<span class="spill ${v ? 'done' : 'over'}">${what}: ${v ? 'yes' : 'no'}</span>`;
  return html`<div class="inst-done"><div class="pills">${yn(s.gaps_adjusted, 'Gaps adjusted')}${yn(s.site_clean, 'Site clean')}${waiting ? html`<span class="spill prov">Site manager to confirm gaps, clean and photos</span>` : ''}</div>
    ${photoIds.length ? html`<div class="photos">${photoIds.map((pid) => html`<a href="/steps/${s.id}/photos/${pid}" target="_blank" rel="noopener"><img src="/steps/${s.id}/photos/${pid}" alt="Install photo" loading="lazy"></a>`)}</div>` : ''}
    ${add && asksOnDone(s) ? morePhotos(`/steps/${s.id}/photos`, add.back, photoIds.length) : ''}
  </div>`;
}
