// Who opens what (George, 2 Dec 2026). Every screen a signed-in person opens is recorded: who, when, which
// screen and job, phone or computer, how they got there (a WhatsApp link, a QR code, an email), and each plan
// or file opened. Ticks, flags and photos are already in the change log; together they show who is using
// the hub. Bookkeeping, written by the system like the API's call log. Kept twelve months (purgeVisits()).
import type { NextFunction, Request, Response } from 'express';
import { withSystem } from '../db/pool.js';

export type Via = 'direct' | 'whatsapp' | 'qr' | 'email' | 'link';
const VIA: Record<string, Via> = { wa: 'whatsapp', qr: 'qr', email: 'email', link: 'link' };

/** Every screen the hub has, by the name on its tab or heading. The Usage screen lists the ones nobody opens. */
export const SCREENS = ['Board', 'Pipeline', 'Attention', 'My day', 'My sites', 'One job', 'Job from the sheet', 'All jobs', 'File', 'Site page', 'Catch-up', 'Rework', 'Load',
  'Suggestions', 'New job', 'Reschedule', 'Job sheet', 'Stock', 'Stock items', 'Order list', 'Count', 'Offcuts', 'Bin', 'Settings', 'Usage', 'Manual', 'More', 'Find', 'Spreadsheet'] as const;
export type Screen = typeof SCREENS[number];

/** The screen a GET path is, or null for things that aren't a screen (photos, redirects). */
export function screenOf(path: string, query: Record<string, unknown> = {}): { screen: Screen; jobId?: number; fileId?: number } | null {
  let m: RegExpMatchArray | null;
  if (path === '/' || path === '/board') return { screen: 'Board' };
  if (path === '/me') return Number(query.job) > 0 ? { screen: 'Job from the sheet', jobId: Number(query.job) } : { screen: 'My day' };
  if ((m = path.match(/^\/jobs\/(\d+)\/files\/(\d+)$/))) return { screen: 'File', jobId: Number(m[1]), fileId: Number(m[2]) };
  if ((m = path.match(/^\/jobs\/(\d+)\/sheet$/))) return { screen: 'Job sheet', jobId: Number(m[1]) };
  if ((m = path.match(/^\/jobs\/(\d+)\/reschedule$/))) return { screen: 'Reschedule', jobId: Number(m[1]) };
  if ((m = path.match(/^\/jobs\/(\d+)$/))) return { screen: 'One job', jobId: Number(m[1]) };
  if (path === '/jobs/new') return { screen: 'New job' };
  if (path.startsWith('/stock/items') || path === '/stock/labels') return { screen: 'Stock items' };
  if (path.startsWith('/stock/orders')) return { screen: 'Order list' };
  if (path.startsWith('/stock/count')) return { screen: 'Count' };
  if (path.startsWith('/stock/offcuts')) return { screen: 'Offcuts' };
  if (path.startsWith('/stock/bin')) return { screen: 'Bin' };
  if (path === '/stock' || path.startsWith('/stock/')) return { screen: 'Stock' };
  if (path === '/settings' || path.startsWith('/settings/')) return { screen: 'Settings' };
  if (path === '/help' || path.startsWith('/help/')) return { screen: 'Manual' };
  const plain: Record<string, Screen> = { '/pipeline': 'Pipeline', '/attention': 'Attention', '/sites': 'My sites', '/jobs': 'All jobs', '/site': 'Site page', '/catch-up': 'Catch-up',
    '/rework': 'Rework', '/load': 'Load', '/suggestions': 'Suggestions', '/usage': 'Usage', '/more': 'More', '/find': 'Find', '/export.xlsx': 'Spreadsheet' };
  return plain[path] ? { screen: plain[path] } : null;
}

export const deviceOf = (ua: string | undefined): 'phone' | 'computer' => (/Mobi|Android|iPhone|iPad|iPod/i.test(ua ?? '') ? 'phone' : 'computer');
export const viaOf = (v: unknown): Via => VIA[String(v ?? '')] ?? 'direct';

/** Link previews (WhatsApp, Messages, Teams) fetch a pasted link before anyone taps it: never a visit, never a sign-in. */
export const isPreviewBot = (ua: string | undefined): boolean => /WhatsApp|facebookexternalhit|Facebot|TelegramBot|Slackbot|Twitterbot|SkypeUriPreview|Discordbot|LinkedInBot|bingbot|Googlebot|preview/i.test(ua ?? '');

export function recordVisit(v: { personId: number; screen: Screen; path: string; jobId?: number | null; fileId?: number | null; device: 'phone' | 'computer'; via: Via }): Promise<void> {
  return withSystem((db) => db.query(
    `insert into visits (person_id, screen, path, job_id, file_id, device, via)
     select $1, $2, $3, (select id from jobs where id = $4), (select id from job_files where id = $5), $6, $7`,
    [v.personId, v.screen, v.path.slice(0, 200), v.jobId ?? null, v.fileId ?? null, v.device, v.via])).then(() => undefined, (err) => console.error('visits', err));
}

/** Records the screen once the page has gone out. A page fetched to refresh after a tick or a save (hub.js) isn't a visit. */
export function trackVisits(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' && req.person && !req.get('x-hub-live')) {
    const person = req.person;
    res.on('finish', () => {
      if (res.statusCode !== 200) return;
      const s = screenOf(req.path, req.query as Record<string, unknown>);
      if (!s) return;
      void recordVisit({ personId: person.id, screen: s.screen, path: req.path, jobId: s.jobId ?? (s.screen === 'Site page' ? person.job_scope : null), fileId: s.fileId, device: deviceOf(req.get('user-agent')), via: viaOf(req.query.via) });
    });
  }
  next();
}

/** Twelve months of detail (George, 2 Dec 2026); older weeks are kept as totals. Run by the 7 am scheduler. */
export async function purgeVisits(): Promise<number> {
  return withSystem(async (db) => {
    const cut = `now() - interval '12 months'`;
    await db.query(`insert into visit_weeks (week, person_id, opens, days)
      select date_trunc('week', at at time zone 'Australia/Sydney')::date, person_id, count(*)::int, count(distinct (at at time zone 'Australia/Sydney')::date)::int
        from visits where at < ${cut} group by 1, 2
      on conflict (week, person_id) do update set opens = visit_weeks.opens + excluded.opens, days = greatest(visit_weeks.days, excluded.days)`);
    return (await db.query(`delete from visits where at < ${cut}`)).rowCount ?? 0;
  });
}
