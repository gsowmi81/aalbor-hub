// End to end: the real app over HTTP, against a fresh test database loaded with the Notion snapshot.
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const { appDatabaseUrl } = await import('./db-setup.js');
process.env.DATABASE_URL = await appDatabaseUrl();
process.env.RESEND_API_KEY = '';
const { pool, withSystem, withPerson } = await import('../src/db/pool.js');
const { migrate } = await import('../src/db/migrate.js');
const { importNotion } = await import('../scripts/import-notion.js');
const { createApp } = await import('../src/server.js');
const { addDays, mondayOf, todaySydney } = await import('../src/domain/dates.js');

let server: Server;
let base = '';
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};

beforeAll(async () => {
  await migrate(() => {});
  await importNotion(() => {});
  await withSystem(async (db) => {
    const christine = (await db.query(`select id from people where email = 'design@aalborkitchens.com.au'`)).rows[0].id;
    for (const [name, role, owner] of [['George', 'editor', true], ['Phil', 'doer', false], ['Angela', 'viewer', false], ['Gus', 'doer', true], ['Christine', 'editor', false]] as const) {
      const id = name === 'Christine' ? christine
        : (await db.query(`insert into people (name, email, role, is_owner) values ($1, $2, $3, $4) returning id`, [name, `${name.toLowerCase()}@test.au`, role, owner])).rows[0].id;
      const t = crypto.randomBytes(16).toString('hex');
      await db.query(`insert into sessions (token_hash, person_id, expires_at) values ($1, $2, now() + interval '1 day')`, [crypto.createHash('sha256').update(t).digest('hex'), id]);
      tokens[name] = t;
      ids[name] = id;
    }
  });
  server = createApp().listen(0);
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server?.close();
  await pool.end();
});

async function req(method: string, path: string, who?: string, body?: Record<string, string>, origin = base) {
  const headers: Record<string, string> = { Origin: origin };
  if (who) headers.Cookie = `hub_session=${tokens[who]}`;
  if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(base + path, { method, headers, body: body ? new URLSearchParams(body).toString() : undefined, redirect: 'manual' });
  const set = res.headers.getSetCookie?.() ?? [];
  const f = set.find((c) => c.startsWith('hub_flash='));
  const flash = f ? decodeURIComponent(f.slice('hub_flash='.length).split(';')[0]) : null;
  return { status: res.status, location: res.headers.get('location'), text: await res.text(), type: res.headers.get('content-type'), flash };
}
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];

describe('sign-in', () => {
  it('sends people who are not signed in to the sign-in page', async () => {
    const r = await req('GET', '/');
    expect(r.status).toBe(302);
    expect(r.location).toBe('/login?next=%2F');
  });

  it('gives an unknown address the same answer and no link', async () => {
    const r = await req('POST', '/login', undefined, { email: 'stranger@example.com' });
    expect(r.text).toContain('a sign-in link is on its way');
    expect(r.text).not.toContain('open the sign-in link');
  });

  it('signs in with the emailed link once, through the button', async () => {
    const r = await req('POST', '/login', undefined, { email: 'GEORGE@test.au', next: '/jobs' });
    const link = r.text.match(/href="(http[^"]+auth\/verify[^"]+)"/)![1].replace(/&amp;/g, '&');
    const t = new URL(link).searchParams.get('t')!;
    const page = await req('GET', `/auth/verify?t=${t}`);
    expect(page.text).toContain('Sign in to the Aalbor Hub');
    const ok = await req('POST', '/auth/verify', undefined, { t, next: '/jobs' });
    expect(ok.status).toBe(302);
    expect(ok.location).toBe('/jobs');
    const again = await req('POST', '/auth/verify', undefined, { t, next: '/' });
    expect(again.status).toBe(400);
  });

  it('refuses a form posted from another site', async () => {
    const r = await req('POST', '/rework', 'Phil', { job_id: '1', cause: 'factory', note: 'x' }, 'https://evil.example');
    expect(r.status).toBe(403);
  });
});

describe('every screen renders', () => {
  it('for an Editor', async () => {
    const jobs = (await pool.query('select id from jobs')).rows;
    for (const p of ['/', '/?week=1', '/?brand=Origin', '/jobs', '/rework', '/suggestions', '/suggestions?status=all', '/settings', '/jobs/new', ...jobs.map((j) => `/jobs/${j.id}`)]) {
      const r = await req('GET', p, 'George');
      expect(r.status, p).toBe(200);
    }
  });

  it('for a Viewer, without Settings or New job', async () => {
    const r = await req('GET', '/', 'Angela');
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('href="/settings"');
    expect((await req('GET', '/settings', 'Angela')).status).toBe(403);
  });

  it('shows the imported jobs on the board', async () => {
    const r = await req('GET', '/jobs', 'George');
    for (const name of ['Sean McGing', 'Nick Tesoriero', 'Bathroom Products Australia P/L', 'Wissam, Stage 3 Master wardrobe']) expect(r.text).toContain(name);
  });

  it('imports painting only on the 2-pac jobs, not on Polytec melamine', async () => {
    const painted = (await pool.query(`select client_name from jobs where has_painting order by client_name`)).rows.map((x) => x.client_name);
    expect(painted).toEqual(['Jonathan Sheridan', 'Malcolm Patch', 'Melissa Sharpe', 'Nick Tesoriero']);
  });
});

describe('Doers and Viewers', () => {
  it('lets a Doer tick a step, recorded against them', async () => {
    const s = await one(`select s.id from steps s join jobs j on j.id = s.job_id where j.client_name = 'Peter Jones' and s.kind = 'check_measure'`);
    const r = await req('POST', `/steps/${s.id}/done`, 'Phil', { done: '1', back: '/' });
    expect(r.status).toBe(302);
    expect((await one('select done_by from steps where id = $1', [s.id])).done_by).toBe(ids.Phil);
  });

  it("stops a Viewer ticking and a Doer changing dates", async () => {
    const s = await one(`select s.id, s.job_id from steps s join jobs j on j.id = s.job_id where j.client_name = 'Peter Jones' and s.kind = 'factory'`);
    expect((await req('POST', `/steps/${s.id}/done`, 'Angela', { done: '1' })).status).toBe(403);
    expect((await req('POST', `/jobs/${s.job_id}/dates`, 'Phil', { [`start_${s.id}`]: '2026-12-01' })).status).toBe(403);
  });
});

describe('Editors', () => {
  it('add a job with proposed, provisional dates', async () => {
    const r = await req('POST', '/jobs/new', 'George', {
      action: 'save', job_number: '270201', client_name: 'Test Client', suburb: 'Botany', brand: 'Origin',
      door_finish: 'melamine', has_stone: '1', factory_days: '2', install_days: '3', site_start: '',
    });
    expect(r.status).toBe(302);
    const job = await one(`select id, site_start, brand from jobs where job_number = '270201'`);
    expect(job.site_start).toBe('2027-02-01');
    expect(job.brand).toBe('Origin');
    const install = await one(`select start_date, end_date, confirmed from steps where job_id = $1 and kind = 'install'`, [job.id]);
    expect(install).toEqual({ start_date: '2027-03-01', end_date: '2027-03-03', confirmed: false });
    const dup = await req('POST', '/jobs/new', 'George', { action: 'save', job_number: '270201', client_name: 'Again', factory_days: '2', install_days: '3' });
    expect(dup.text).toContain('already in the hub');
  });

  it('move every open step a week with one tap', async () => {
    const job = await one(`select id from jobs where job_number = '270201'`);
    await req('POST', `/jobs/${job.id}/shift`, 'George', { n: '5' });
    const install = await one(`select start_date from steps where job_id = $1 and kind = 'install'`, [job.id]);
    expect(install.start_date).toBe('2027-03-08');
  });

  it('confirm a date and keep a history of the change', async () => {
    const job = await one(`select id from jobs where job_number = '270201'`);
    const s = await one(`select id, start_date from steps where job_id = $1 and kind = 'check_measure'`, [job.id]);
    await req('POST', `/jobs/${job.id}/dates`, 'George', { [`start_${s.id}`]: s.start_date, [`confirmed_${s.id}`]: '1' });
    expect(await one('select confirmed from steps where id = $1', [s.id])).toEqual({ confirmed: true });
    const page = await req('GET', `/jobs/${job.id}`, 'George');
    expect(page.text).toContain('Check measure: confirmed no → yes');
  });

  it('send a single date change with later steps to the Reschedule screen', async () => {
    const job = await one(`select id from jobs where job_number = '270201'`);
    const s = await one(`select id from steps where job_id = $1 and kind = 'check_measure'`, [job.id]);
    const r = await req('POST', `/jobs/${job.id}/dates`, 'George', { [`start_${s.id}`]: '2027-02-12' });
    expect(r.location).toBe(`/jobs/${job.id}/reschedule?step=${s.id}&start=2027-02-12`);
    expect((await one('select start_date from steps where id = $1', [s.id])).start_date).toBe('2027-02-11');
  });

  it('refuse a "to" date before the "from" date', async () => {
    const job = await one(`select id from jobs where job_number = '270201'`);
    const s = await one(`select id, start_date from steps where job_id = $1 and kind = 'contract_drafting'`, [job.id]);
    const r = await req('POST', `/jobs/${job.id}/dates`, 'George', { [`start_${s.id}`]: '2026-11-10', [`end_${s.id}`]: '2026-11-02' });
    expect(r.status).toBe(302);
    expect(decodeURIComponent(r.location ?? '')).toBe('/');
    expect((await one('select start_date from steps where id = $1', [s.id])).start_date).toBe(s.start_date);
  });

  it('clear a Needs a decision item with OK as is, and undo it', async () => {
    const home = await req('GET', '/attention', 'George');
    const m = home.text.match(/name="key" value="([^"]+)"><input type="hidden" name="fingerprint" value="([^"]+)">/)!;
    const key = m[1];
    const fingerprint = m[2].replace(/&quot;/g, '"');
    await req('POST', '/decisions/ok', 'George', { key, fingerprint, note: 'Kept' });
    expect((await one('select note from decisions where key = $1', [key])).note).toBe('Kept');
    await req('POST', '/decisions/undo', 'George', { key });
    expect(await one('select 1 from decisions where key = $1', [key])).toBeUndefined();
  });

  it('add blocked days, skipping weekends', async () => {
    await req('POST', '/settings/blocked', 'George', { from: '2026-12-24', to: '2027-01-05', scope: 'all', reason: 'Christmas shutdown' });
    const n = (await one(`select count(*)::int as n from blocked_days where reason = 'Christmas shutdown'`)).n;
    // Weekdays 24 Dec to 5 Jan are 24, 25, 28, 29, 30, 31 Dec, 1, 4, 5 Jan; 25 and 28 Dec and 1 Jan are already public holidays.
    expect(n).toBe(6);
  });
});

describe('rework', () => {
  it('is raised and closed by an Editor; a Doer flags a problem instead (George, 27 Nov 2026)', async () => {
    const job = await one(`select id from jobs where client_name = 'Malcolm Patch'`);
    expect((await req('POST', '/rework', 'Phil', { job_id: String(job.id), cause: 'factory', note: 'Doer tries' })).status).toBe(403);
    expect(await one(`select 1 from rework where note = 'Doer tries'`)).toBeUndefined();
    const doersJob = await req('GET', `/jobs/${job.id}`, 'Phil');
    expect(doersJob.text).not.toContain('action="/rework"');
    expect(doersJob.text).toContain('Flag a problem');
    await req('POST', '/rework', 'Christine', { job_id: String(job.id), cause: 'factory', note: 'Door chipped in the factory' });
    const rw = await one(`select id, raised_by from rework where note = 'Door chipped in the factory'`);
    expect(rw.raised_by).toBe(ids.Christine);
    expect((await req('POST', `/rework/${rw.id}/close`, 'Phil', { extra_hours: '2', extra_material_cost: '80', cause: 'factory' })).status).toBe(403);
    await req('POST', `/rework/${rw.id}/close`, 'George', { extra_hours: '2.5', extra_material_cost: '80', cause: 'factory' });
    expect(await one('select extra_hours, extra_material_cost from rework where id = $1', [rw.id])).toEqual({ extra_hours: 2.5, extra_material_cost: 80 });
    const page = await req('GET', '/rework', 'Angela');
    expect(page.text).toContain('Door chipped in the factory');
  });
});

describe('rescheduling (George, 30 Oct 2026)', () => {
  const stepsOf = async (jobId: number) => Object.fromEntries((await pool.query(
    `select kind, start_date, end_date, confirmed from steps where job_id = $1 and label = '' and kind <> 'rework'`, [jobId])).rows.map((r) => [r.kind, r]));

  it('suggests moving everything after a step by the same working days, and saves it confirmed (George, 6 Nov 2026)', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const before = await stepsOf(job.id);
    const dr = await one(`select id from steps where job_id = $1 and kind = 'production_drawings'`, [job.id]);
    const page = await req('GET', `/jobs/${job.id}/reschedule?step=${dr.id}&start=2026-11-16`, 'George');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Move everything after it');
    // Save what the screen suggests: post every date input it shows.
    const fields = Object.fromEntries([...page.text.matchAll(/name="((?:start|end)_\d+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const r = await req('POST', `/jobs/${job.id}/reschedule`, 'George', { step: String(dr.id), mode: 'shift', ...fields });
    expect(r.location).toBe(`/jobs/${job.id}`);
    const after = await stepsOf(job.id);
    expect(after.production_drawings.start_date).toBe('2026-11-16');
    expect(after.install.start_date).toBe('2026-12-01'); // was Mon 30 Nov, one working day later
    expect(after.install.confirmed).toBe(true);
    expect(after.check_measure.start_date).toBe(before.check_measure.start_date);
  });

  it('can keep the install date and squeeze the steps before it', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const before = await stepsOf(job.id);
    const dr = await one(`select id from steps where job_id = $1 and kind = 'production_drawings'`, [job.id]);
    const page = await req('GET', `/jobs/${job.id}/reschedule?step=${dr.id}&start=2026-11-17&mode=squeeze`, 'George');
    const fields = Object.fromEntries([...page.text.matchAll(/name="((?:start|end)_\d+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    await req('POST', `/jobs/${job.id}/reschedule`, 'George', { step: String(dr.id), mode: 'squeeze', ...fields });
    const after = await stepsOf(job.id);
    expect(after.production_drawings.start_date).toBe('2026-11-17');
    expect(after.install.start_date).toBe(before.install.start_date);
  });

  it('stops a step moving before what it waits for, unless you Move anyway, and then flags it', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const del = await one(`select id from steps where job_id = $1 and kind = 'delivery'`, [job.id]);
    const body = { step: String(del.id), mode: 'only', [`start_${del.id}`]: '2026-11-10' };
    const blocked = await req('POST', `/jobs/${job.id}/reschedule`, 'George', body);
    expect(blocked.status).toBe(200);
    expect(blocked.text).toContain('Move anyway');
    expect((await one('select start_date from steps where id = $1', [del.id])).start_date).not.toBe('2026-11-10');
    await req('POST', `/jobs/${job.id}/reschedule`, 'George', { ...body, override: '1' });
    expect((await one('select start_date from steps where id = $1', [del.id])).start_date).toBe('2026-11-10');
    const home = await req('GET', '/attention', 'George');
    expect(home.text).toContain("Delivery can&#39;t start before");
  });

  it('lets Editors drag cards on the Coming up board, by working days (George, 31 Oct 2026)', async () => {
    const board = await req('GET', '/?week=0', 'George');
    expect(board.text).toContain('data-dragdays');
    expect(board.text).toMatch(/class="chip [^"]*drag"/);
    for (const who of ['Phil', 'Angela']) {
      const r = await req('GET', '/', who);
      expect(r.text).not.toContain('data-dragdays');
      expect(r.text).not.toMatch(/class="chip [^"]*drag"/);
    }
    // Dragging Steven's check measure (Thu 12 Nov) two columns right means two working days: Mon 16 Nov.
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const cm = await one(`select id, start_date from steps where job_id = $1 and kind = 'check_measure'`, [job.id]);
    expect(cm.start_date).toBe('2026-11-12');
    const page = await req('GET', `/jobs/${job.id}/reschedule?step=${cm.id}&wd=2`, 'George');
    expect(page.text).toContain(`name="start" value="2026-11-16"`);
  });

  it('is for Editors only', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const del = await one(`select id from steps where job_id = $1 and kind = 'delivery'`, [job.id]);
    expect((await req('GET', `/jobs/${job.id}/reschedule?step=${del.id}`, 'Phil')).status).toBe(403);
  });
});

describe('round two revisions (George, 6 Nov 2026)', () => {
  const nextMonday = addDays(mondayOf(todaySydney()), 7);

  it('lists jobs in job-number order, oldest first, live jobs first', async () => {
    const job = await one(`select id from jobs where status = 'live' limit 1`);
    const page = await req('GET', `/jobs/${job.id}`, 'Angela');
    const picker = page.text.slice(page.text.indexOf('id="job-pick"'), page.text.indexOf('</select>', page.text.indexOf('id="job-pick"')));
    const nums = [...picker.matchAll(/<option value="\d+"[^>]*>(\d{6}) · [^<]*<\/option>/g)].filter((m) => !m[0].includes('(')).map((m) => m[1]);
    expect(nums.length).toBeGreaterThan(5);
    expect(nums).toEqual([...nums].sort());
    const rw = await req('GET', '/rework', 'Christine');
    expect(rw.text).toMatch(/<option value="\d+">\d{6} · /);
  });

  it('adds a task to one job, in an area, that moves with that area and saves confirmed', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const install = await one(`select id, start_date from steps where job_id = $1 and kind = 'install' and label = ''`, [job.id]);
    const r = await req('POST', `/jobs/${job.id}/tasks`, 'George', { label: 'Install painted doors', area: 'install', start: install.start_date });
    expect(r.status).toBe(302);
    const t = await one(`select id, kind, owner, confirmed, start_date from steps where job_id = $1 and label = 'Install painted doors'`, [job.id]);
    expect(t).toMatchObject({ kind: 'install', owner: 'Installer', confirmed: true, start_date: install.start_date });
    expect((await req('POST', `/jobs/${job.id}/tasks`, 'Phil', { label: 'x', area: 'install' })).status).toBe(403);
    const page = await req('GET', `/jobs/${job.id}`, 'George');
    expect(page.text).toContain('Tasks for this job only');
    expect(page.text).toContain('Install painted doors');
    // Dragging install one working day later in the box: the task goes with it, everything confirmed.
    const moved = await req('POST', `/jobs/${job.id}/reschedule/quick`, 'George', { step: String(install.id), wd: '1', mode: 'shift', back: `/jobs?brand=all` });
    expect(moved.location).toBe('/jobs?brand=all');
    const after = await one('select start_date, confirmed from steps where id = $1', [t.id]);
    const inst = await one('select start_date, confirmed from steps where id = $1', [install.id]);
    expect(after.start_date).toBe(inst.start_date);
    expect(after.start_date).not.toBe(install.start_date);
    expect(inst.confirmed).toBe(true);
    // Editing renames it and moves it to the Factory row.
    await req('POST', `/steps/${t.id}/edit`, 'George', { label: 'Spray doors', area: 'factory', owner: 'Phil' });
    expect(await one('select kind, label, owner from steps where id = $1', [t.id])).toEqual({ kind: 'factory', label: 'Spray doors', owner: 'Phil' });
  });

  it('warns on the same page when a dragged move makes a new clash, and saves it on Move anyway (George, 27 Nov 2026)', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const fac = await one(`select id, start_date, end_date from steps where job_id = $1 and kind = 'factory' and label = ''`, [job.id]);
    const del = await one(`select id, start_date from steps where job_id = $1 and kind = 'delivery'`, [job.id]);
    // An earlier test left a clash on this job (Move anyway). Clear it first: that saves.
    const ok = await req('POST', `/jobs/${job.id}/reschedule/quick`, 'George', { step: String(fac.id), start: addDays(del.start_date, -7), mode: 'only', back: '/' });
    expect(ok.location).toBe('/');
    const cleared = await one('select start_date from steps where id = $1', [fac.id]);
    expect(cleared.start_date).toBe(addDays(del.start_date, -7));
    // Factory finishing after delivery is a new clash: nothing saves yet, the page comes back with a warning.
    const late = addDays(del.start_date, 7);
    const r = await req('POST', `/jobs/${job.id}/reschedule/quick`, 'George', { step: String(fac.id), start: late, mode: 'only', back: `/jobs/${job.id}#steps`, was: cleared.start_date });
    expect(r.location).toBe(`/jobs/${job.id}#steps`);
    expect((await one('select start_date from steps where id = $1', [fac.id])).start_date).toBe(cleared.start_date);
    expect(r.flash?.startsWith('~')).toBe(true);
    const w = JSON.parse(r.flash!.slice(1));
    expect(w.text).toMatch(/Not moved yet\. Deliver[^;]* starts before Cut, edge and assemble allows/);
    expect(w.form).toMatchObject({ label: 'Move anyway', fields: { step: String(fac.id), start: late, override: '1' } });
    expect(w.link.href).toContain(`/jobs/${job.id}/reschedule?step=${fac.id}`);
    // The warning is drawn with the two buttons.
    const shown = await fetch(base + `/jobs/${job.id}`, { headers: { Cookie: `hub_session=${tokens.George}; hub_flash=${encodeURIComponent(r.flash!)}` } });
    const page = await shown.text();
    expect(page).toContain('class="notice warn"');
    expect(page).toMatch(/<button class="btn small danger" type="submit">Move anyway<\/button>/);
    // Move anyway saves it, confirmed, and says it shows on Attention.
    const anyway = await req('POST', `/jobs/${job.id}/reschedule/quick`, 'George', w.form.fields);
    expect(anyway.location).toBe(`/jobs/${job.id}#steps`);
    expect(await one('select start_date, confirmed from steps where id = $1', [fac.id])).toMatchObject({ start_date: late, confirmed: true });
    expect(JSON.parse(anyway.flash!.slice(1)).text).toMatch(/moved anyway.*Attention/);
    expect((await req('POST', `/jobs/${job.id}/reschedule/quick`, 'Christine', { step: String(fac.id), wd: '1', mode: 'only' })).status).toBe(302);
    expect((await req('POST', `/jobs/${job.id}/reschedule/quick`, 'Phil', { step: String(fac.id), wd: '1', mode: 'only' })).status).toBe(403);
    // Put it back so later tests start from a clean job.
    await req('POST', `/jobs/${job.id}/reschedule/quick`, 'George', { step: String(fac.id), start: cleared.start_date, mode: 'only' });
  });

  it('can leave the moved dates provisional on the Reschedule screen', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const cm = await one(`select id, start_date from steps where job_id = $1 and kind = 'check_measure'`, [job.id]);
    await req('POST', `/jobs/${job.id}/reschedule`, 'George', { step: String(cm.id), mode: 'only', [`start_${cm.id}`]: addDays(cm.start_date, -1), provisional: '1', override: '1' });
    expect(await one('select start_date, confirmed from steps where id = $1', [cm.id])).toEqual({ start_date: addDays(cm.start_date, -1), confirmed: false });
  });

  it('lets an Editor raise rework with its tasks and hours, undated, and date them in order', async () => {
    const job = await one(`select id from jobs where client_name = 'Malcolm Patch'`);
    const missing = await req('POST', '/rework', 'Christine', { job_id: String(job.id), cause: 'factory', note: 'No hours given', task_factory: '1' });
    expect(missing.status).toBe(302); // the form comes back with the message shown
    const shown = await fetch(base + missing.location, { headers: { Cookie: `hub_session=${tokens.Christine}; hub_flash=x` } });
    expect(shown.status).toBe(200);
    expect(await one(`select count(*)::int as n from rework where note = 'No hours given'`)).toEqual({ n: 0 });

    await req('POST', '/rework', 'Christine', { job_id: String(job.id), cause: 'factory', note: 'Sink cabinet rebuilt', task_factory: '1', hours_factory: '4', task_delivery: '1', task_install: '1', hours_install: '2' });
    const rwk = await one(`select id from rework where note = 'Sink cabinet rebuilt'`);
    const tasks = (await pool.query('select rework_area, label, hours, start_date, confirmed from steps where rework_id = $1 order by sort', [rwk.id])).rows;
    // No start date: the tasks wait undated until Christine dates them.
    expect(tasks).toEqual([
      { rework_area: 'factory', label: 'Rework: factory work', hours: 4, start_date: null, confirmed: false },
      { rework_area: 'delivery', label: 'Rework: delivery', hours: null, start_date: null, confirmed: false },
      { rework_area: 'install', label: 'Rework: install', hours: 2, start_date: null, confirmed: false },
    ]);
    expect((await req('POST', `/rework/${rwk.id}/date`, 'Phil', { start: nextMonday })).status).toBe(403);
    await req('POST', `/rework/${rwk.id}/date`, 'Christine', { start: nextMonday });
    const dated = (await pool.query('select rework_area, start_date, confirmed from steps where rework_id = $1 order by sort', [rwk.id])).rows;
    expect(dated).toEqual([
      { rework_area: 'factory', start_date: nextMonday, confirmed: true },
      { rework_area: 'delivery', start_date: addDays(nextMonday, 1), confirmed: true },
      { rework_area: 'install', start_date: addDays(nextMonday, 1), confirmed: true },
    ]);
    // Next week's board shows them in red in the Factory and Install rows.
    const board = await req('GET', '/?week=1', 'Angela');
    expect(board.text).toMatch(/class="chip lane-factory rw[^"]*"[^>]*>\s*<strong>Malcolm Patch[^<]*<\/strong><span>Rework: factory work/);
    expect(board.text).toMatch(/class="chip lane-install rw[^"]*"[^>]*>\s*<strong>Malcolm Patch[^<]*<\/strong><span>Rework: install/);
  });

  it('moves the later rework tasks with a dragged one, never the main job, and the job slip buttons leave rework alone', async () => {
    const job = await one(`select id from jobs where client_name = 'Malcolm Patch'`);
    const rwk = await one(`select id from rework where note = 'Sink cabinet rebuilt'`);
    const ids2 = Object.fromEntries((await pool.query('select rework_area, id from steps where rework_id = $1', [rwk.id])).rows.map((r) => [r.rework_area, r.id]));
    const mainBefore = (await pool.query(`select id, start_date from steps where job_id = $1 and kind <> 'rework' order by id`, [job.id])).rows;
    await req('POST', `/jobs/${job.id}/reschedule/quick`, 'George', { step: String(ids2.factory), wd: '2', mode: 'shift', back: '/' });
    const after = Object.fromEntries((await pool.query('select rework_area, start_date from steps where rework_id = $1', [rwk.id])).rows.map((r) => [r.rework_area, r.start_date]));
    expect(after).toEqual({ factory: addDays(nextMonday, 2), delivery: addDays(nextMonday, 3), install: addDays(nextMonday, 3) });
    expect((await pool.query(`select id, start_date from steps where job_id = $1 and kind <> 'rework' order by id`, [job.id])).rows).toEqual(mainBefore);
    await req('POST', `/jobs/${job.id}/shift`, 'George', { n: '1' });
    const still = Object.fromEntries((await pool.query('select rework_area, start_date from steps where rework_id = $1', [rwk.id])).rows.map((r) => [r.rework_area, r.start_date]));
    expect(still).toEqual(after);
  });

  it('lets an Editor edit a rework and its tasks, and keeps it in the history', async () => {
    const rwk = await one(`select id, job_id from rework where note = 'Sink cabinet rebuilt'`);
    const t = await one(`select id from steps where rework_id = $1 and rework_area = 'factory'`, [rwk.id]);
    expect((await req('POST', `/rework/${rwk.id}/edit`, 'Phil', { cause: 'drafting', note: 'x' })).status).toBe(403);
    await req('POST', `/rework/${rwk.id}/edit`, 'George', { cause: 'drafting', note: 'Sink cabinet drawn wrong, rebuilt' });
    expect(await one('select cause, note from rework where id = $1', [rwk.id])).toEqual({ cause: 'drafting', note: 'Sink cabinet drawn wrong, rebuilt' });
    await req('POST', `/steps/${t.id}/edit`, 'George', { label: 'Rebuild sink cabinet', owner: 'Phil', area: 'factory', hours: '6' });
    expect(await one('select label, owner, rework_area, hours from steps where id = $1', [t.id])).toEqual({ label: 'Rebuild sink cabinet', owner: 'Phil', rework_area: 'factory', hours: 6 });
    const page = await req('GET', `/jobs/${rwk.job_id}`, 'George');
    expect(page.text).toContain('Rebuild sink cabinet');
    expect(page.text).toContain('name Rework: factory work → Rebuild sink cabinet, hours 4 → 6');
  });

  it('files each added rework item under a category, not a person, and shows it in red in that row', async () => {
    const rwk = await one(`select id, job_id from rework where note like 'Sink cabinet%'`);
    const page = await req('GET', `/jobs/${rwk.job_id}`, 'George');
    expect(page.text).toContain('Add a rework item');
    const form = page.text.slice(page.text.indexOf(`action="/rework/${rwk.id}/steps"`));
    expect(form.slice(0, form.indexOf('</form>'))).not.toContain('name="owner"');
    // No category: refused, nothing added.
    await req('POST', `/rework/${rwk.id}/steps`, 'George', { label: 'Reorder 2 white boards', start: nextMonday });
    expect(await one(`select count(*)::int as n from steps where rework_id = $1 and label = 'Reorder 2 white boards'`, [rwk.id])).toEqual({ n: 0 });
    await req('POST', `/rework/${rwk.id}/steps`, 'George', { label: 'Reorder 2 white boards', area: 'materials_ordered', start: nextMonday });
    expect(await one(`select rework_area, owner, hours, confirmed from steps where rework_id = $1 and label = 'Reorder 2 white boards'`, [rwk.id]))
      .toEqual({ rework_area: 'materials_ordered', owner: 'Christine', hours: null, confirmed: true });
    const board = await req('GET', '/?week=1', 'Angela');
    expect(board.text).toMatch(/class="chip lane-orders rw[^"]*"[^>]*>\s*<strong>Malcolm Patch[^<]*<\/strong><span>Reorder 2 white boards/);
  });

  it('lets an Editor raise a dated rework in one go', async () => {
    const job = await one(`select id from jobs where client_name = 'Malcolm Patch'`);
    await req('POST', '/rework', 'Christine', { job_id: String(job.id), cause: 'drafting', note: 'Pantry redrawn', task_production_drawings: '1', task_factory: '1', hours_factory: '12', start: nextMonday });
    const rwk = await one(`select id from rework where note = 'Pantry redrawn'`);
    const tasks = (await pool.query('select rework_area, start_date, end_date, confirmed from steps where rework_id = $1 order by sort', [rwk.id])).rows;
    expect(tasks).toEqual([
      { rework_area: 'production_drawings', start_date: nextMonday, end_date: null, confirmed: true },
      { rework_area: 'factory', start_date: addDays(nextMonday, 1), end_date: addDays(nextMonday, 2), confirmed: true },
    ]);
  });
});

describe('templates (George, 30 Oct 2026)', () => {
  it('adds a job from its install date with the melamine kitchen template', async () => {
    const r = await req('POST', '/jobs/new', 'George', {
      action: 'save', client_name: 'Template Test', suburb: 'Mascot', template: 'kitchen_melamine', anchor: 'install', anchor_date: '2027-03-10',
      door_finish: 'melamine', has_stone: '1', factory_days: '2', install_days: '3', site_start: '',
    });
    expect(r.status).toBe(302);
    const job = await one(`select id, site_start, template from jobs where client_name = 'Template Test'`);
    expect(job.template).toBe('kitchen_melamine');
    expect(job.site_start).toBeTruthy();
    const install = await one(`select start_date, end_date from steps where job_id = $1 and kind = 'install'`, [job.id]);
    expect(install).toEqual({ start_date: '2027-03-10', end_date: '2027-03-12' });
  });
});

describe('round 1 changes (George, 30 Oct 2026)', () => {
  it('sends a checklist tick back to the same item, not the top of the page', async () => {
    const s = await one(`select s.id, s.job_id from steps s join jobs j on j.id = s.job_id where j.client_name = 'Greg Steven' and s.kind = 'check_measure'`);
    const page = await req('GET', `/jobs/${s.job_id}`, 'Phil');
    expect(page.text).toContain(`value="/jobs/${s.job_id}#c-${s.id}"`);
    const r = await req('POST', `/steps/${s.id}/done`, 'Phil', { done: '1', back: `/jobs/${s.job_id}#c-${s.id}` });
    expect(r.location).toBe(`/jobs/${s.job_id}#c-${s.id}`);
  });

  it('makes painting a choice when adding a job', async () => {
    const base = { action: 'save', suburb: 'Botany', door_finish: 'polyurethane', has_stone: '1', factory_days: '2', install_days: '3', site_start: '2027-02-01' };
    await req('POST', '/jobs/new', 'George', { ...base, client_name: 'Poly No Paint' });
    await req('POST', '/jobs/new', 'George', { ...base, client_name: 'Poly With Paint', has_painting: '1' });
    const kinds = async (name: string) => (await pool.query(
      `select s.kind from steps s join jobs j on j.id = s.job_id where j.client_name = $1 and s.kind like 'doors%' order by s.kind`, [name])).rows.map((x) => x.kind);
    expect(await kinds('Poly No Paint')).toEqual([]);
    expect(await kinds('Poly With Paint')).toEqual(['doors_back', 'doors_to_painting']);
  });

  it('adds or removes the painting steps when painting is ticked or unticked on a job', async () => {
    const job = await one(`select * from jobs where client_name = 'Poly No Paint'`);
    const form = { client_name: job.client_name, suburb: job.suburb, brand: job.brand, door_finish: job.door_finish, has_stone: '1', site_start: job.site_start, factory_days: '2', install_days: '3', status: 'live' };
    await req('POST', `/jobs/${job.id}/details`, 'George', { ...form, has_painting: '1' });
    expect((await one(`select count(*)::int as n from steps where job_id = $1 and kind like 'doors%'`, [job.id])).n).toBe(2);
    await req('POST', `/jobs/${job.id}/details`, 'George', form);
    expect((await one(`select count(*)::int as n from steps where job_id = $1 and kind like 'doors%'`, [job.id])).n).toBe(0);
  });

  it('lets an Editor delete a rework raised by mistake, with its steps, and keeps a record', async () => {
    const job = await one(`select id from jobs where client_name = 'Peter Jones'`);
    await req('POST', '/rework', 'Christine', { job_id: String(job.id), cause: 'install', note: 'Raised on the wrong job' });
    const rw = await one(`select id from rework where note = 'Raised on the wrong job'`);
    await req('POST', `/rework/${rw.id}/steps`, 'George', { label: 'Refit door', start: '2026-11-20' });
    expect((await req('POST', `/rework/${rw.id}/delete`, 'Phil', {})).status).toBe(403);
    await req('POST', `/rework/${rw.id}/delete`, 'George', { back: `/jobs/${job.id}#rework` });
    expect(await one('select 1 from rework where id = $1', [rw.id])).toBeUndefined();
    expect(await one(`select 1 from steps where rework_id = $1`, [rw.id])).toBeUndefined();
    const log = await one(`select person_name from change_log where table_name = 'rework' and record_id = $1 and action = 'delete'`, [String(rw.id)]);
    expect(log.person_name).toBe('George');
  });

  it("won't delete a standard step, but will delete a job added by mistake", async () => {
    const s = await one(`select s.id from steps s join jobs j on j.id = s.job_id where j.client_name = 'Poly With Paint' and s.kind = 'install'`);
    await req('POST', `/steps/${s.id}/delete`, 'George', {});
    expect(await one('select 1 from steps where id = $1', [s.id])).toBeTruthy();
    const job = await one(`select id from jobs where client_name = 'Poly With Paint'`);
    expect((await req('POST', `/jobs/${job.id}/delete`, 'Phil', {})).status).toBe(403);
    const r = await req('POST', `/jobs/${job.id}/delete`, 'George', {});
    expect(r.location).toBe('/jobs');
    expect(await one('select 1 from jobs where id = $1', [job.id])).toBeUndefined();
    expect((await one(`select count(*)::int as n from change_log where table_name = 'jobs' and record_id = $1 and action = 'delete'`, [String(job.id)])).n).toBe(1);
  });
});

describe('who was responsible: owners only (George, 30 Oct 2026)', () => {
  let reworkId = 0;
  let jobId = 0;

  it('lets an owner record it when raising a rework', async () => {
    jobId = (await one(`select id from jobs where client_name = 'Malcolm Patch'`)).id;
    await req('POST', '/rework', 'George', { job_id: String(jobId), cause: 'factory', note: 'Wrong hinge holes', responsible: 'Phil', responsible_note: 'Drilled to the old drawing' });
    reworkId = (await one(`select id from rework where note = 'Wrong hinge holes'`)).id;
    const page = await req('GET', `/jobs/${jobId}`, 'George');
    expect(page.text).toContain('Responsible: Phil');
  });

  it('shows nothing of it to Christine or anyone else who is not an owner', async () => {
    for (const who of ['Christine', 'Phil', 'Angela']) {
      for (const path of [`/jobs/${jobId}`, '/rework']) {
        const r = await req('GET', path, who);
        expect(r.text, `${who} ${path}`).not.toContain('Responsible: Phil');
        expect(r.text, `${who} ${path}`).not.toContain('Owners only');
        expect(r.text, `${who} ${path}`).not.toContain('Drilled to the old drawing');
      }
    }
    const history = await req('GET', `/jobs/${jobId}`, 'Christine');
    expect(history.text).not.toContain('Phil · Drilled');
  });

  it('is refused by the database itself for non-owners, reading or writing', async () => {
    const { withPerson } = await import('../src/db/pool.js');
    const christine = (await one(`select id from people where email = 'design@aalborkitchens.com.au'`)).id;
    const seen = await withPerson(christine, async (db) => (await db.query('select * from rework_responsible')).rows);
    expect(seen).toEqual([]);
    await expect(withPerson(christine, (db) => db.query(`insert into rework_responsible (rework_id, responsible) values ($1, 'Gus')`, [reworkId]))).rejects.toThrow(/row-level security/);
    const r = await req('POST', `/rework/${reworkId}/responsible`, 'Christine', { responsible: 'Gus' });
    expect(r.status).toBe(302);
    expect((await withPerson(ids.George, async (db) => (await db.query('select responsible from rework_responsible where rework_id = $1', [reworkId])).rows[0])).responsible).toBe('Phil');
  });

  it("stops a non-owner making themselves an owner, or taking over an owner's sign-in", async () => {
    const { withPerson, isPermissionError } = await import('../src/db/pool.js');
    const christine = (await one(`select id from people where email = 'design@aalborkitchens.com.au'`)).id;
    const refused = async (sql: string, params: unknown[]) => {
      try { await withPerson(christine, (db) => db.query(sql, params)); } catch (e) { return isPermissionError(e); }
      return false;
    };
    expect(await refused('update people set is_owner = true where id = $1', [christine])).toBe(true);
    expect(await refused(`update people set email = 'design@aalborkitchens.com.au.x' where id = $1`, [ids.George])).toBe(true);
    expect(await refused('update people set active = false where id = $1', [ids.Gus])).toBe(true);
    const settings = await req('GET', '/settings/people', 'Christine');
    expect(settings.text).not.toContain('name="is_owner"');
    expect(settings.text).toContain('Only an owner can change this person.');
  });

  it('gives owners a tally by person, and keeps an owners-only log even when an Editor deletes the rework', async () => {
    const tally = await req('GET', '/rework', 'George');
    expect(tally.text).toContain('Who was responsible');
    await req('POST', `/rework/${reworkId}/delete`, 'Christine', {});
    expect(await one('select 1 from rework where id = $1', [reworkId])).toBeUndefined();
    const { withPerson } = await import('../src/db/pool.js');
    const log = await withPerson(ids.George, async (db) => (await db.query(`select action, person_name from owners_log where rework_id = $1 order by id`, [reworkId])).rows);
    expect(log).toEqual([{ action: 'insert', person_name: 'George' }, { action: 'delete', person_name: 'Christine' }]);
    expect(await withPerson(ids.Phil, async (db) => (await db.query('select * from owners_log')).rows)).toEqual([]);
  });
});

describe('the preview round (George, 7 Nov 2026)', () => {
  it('sends a Doer to My day and everyone else to the Board', async () => {
    const phil = await req('GET', '/', 'Phil');
    expect(phil.status).toBe(302);
    expect(phil.location).toBe('/me');
    expect((await req('GET', '/', 'George')).text).toContain('aria-current="page">Board');
    expect((await req('GET', '/board?week=1', 'Angela')).status).toBe(200);
  });

  it('shows a person their own steps on My day once their areas are set in Settings', async () => {
    const before = await req('GET', '/me', 'Phil');
    expect(before.text).toContain("Your areas aren't set yet");
    await req('POST', `/settings/people/${ids.Phil}`, 'George', { name: 'Phil', email: 'phil@test.au', role: 'doer', active: '1', areas: 'factory' });
    expect((await one('select areas from people where id = $1', [ids.Phil])).areas).toEqual(['factory']);
    const after = await req('GET', '/me', 'Phil');
    expect(after.text).toContain('your areas: Factory');
    expect(after.text).toContain('class="me-row lane-factory');
    expect(after.text).toContain('Cut, edge and assemble');
    expect(after.text).not.toContain('Check measure</div>');
  });

  it('pins a date so nothing moves it: not the job buttons, not a shift from an earlier step', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const install = await one(`select id, start_date from steps where job_id = $1 and kind = 'install'`, [job.id]);
    const dr = await one(`select id, start_date from steps where job_id = $1 and kind = 'production_drawings'`, [job.id]);
    expect((await req('POST', `/steps/${install.id}/pin`, 'George', { pinned: '1' })).status).toBe(302);
    expect(await one('select pinned, confirmed from steps where id = $1', [install.id])).toEqual({ pinned: true, confirmed: true });
    await req('POST', `/jobs/${job.id}/shift`, 'George', { n: '5' });
    expect((await one('select start_date from steps where id = $1', [install.id])).start_date).toBe(install.start_date);
    const page = await req('GET', `/jobs/${job.id}/reschedule?step=${dr.id}&wd=3`, 'George');
    expect(page.status).toBe(200);
    expect(page.text).toMatch(new RegExp(`name="start_${install.id}" value="${install.start_date}"`));
    expect((await req('GET', `/jobs/${job.id}`, 'George')).text).toContain('Pinned');
    expect((await req('POST', `/steps/${install.id}/pin`, 'Phil', { pinned: '0' })).status).toBe(403);
    await req('POST', `/steps/${install.id}/pin`, 'George', { pinned: '0' });
    expect((await one('select pinned from steps where id = $1', [install.id])).pinned).toBe(false);
  });

  it('renders Pipeline, Attention and More, and Find opens a single match', async () => {
    for (const p of ['/pipeline', '/attention', '/more', '/find', '/find?q=zzzz']) expect((await req('GET', p, 'Angela')).status, p).toBe(200);
    const pipe = await req('GET', '/pipeline', 'George');
    expect(pipe.text).toContain('Greg Steven');
    expect(pipe.text).toMatch(/td class="pc st-(now|later|overdue|undated)[^"]*cur"/);
    // Imported jobs never had Drafting for contract ticked: it is skipped, not the current stage.
    expect(pipe.text).toContain('class="pc st-skipped"');
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const found = await req('GET', '/find?q=Greg%20Stev', 'Phil');
    expect(found.location).toBe(`/jobs/${job.id}`);
    expect((await req('GET', '/find?q=zzzz', 'Phil')).text).toContain('No job matches');
    const more = await req('GET', '/more', 'Angela');
    expect(more.text).not.toContain('href="/settings"');
  });

  it('keeps a drawings link on the job, web addresses only, and shows it on My day', async () => {
    const job = await one(`select id, client_name from jobs where client_name = 'Greg Steven'`);
    const base = { client_name: job.client_name, factory_days: '2', install_days: '3', status: 'live' };
    await req('POST', `/jobs/${job.id}/details`, 'George', { ...base, drawings_url: 'https://www.dropbox.com/sh/abc' });
    expect((await one('select drawings_url from jobs where id = $1', [job.id])).drawings_url).toBe('https://www.dropbox.com/sh/abc');
    expect((await req('GET', `/jobs/${job.id}`, 'Phil')).text).toContain('Drawings folder ↗');
    const bad = await req('POST', `/jobs/${job.id}/details`, 'George', { ...base, drawings_url: 'ftp://nope' });
    expect(bad.status).toBe(302);
    expect((await one('select drawings_url from jobs where id = $1', [job.id])).drawings_url).toBe('https://www.dropbox.com/sh/abc');
  });

  it('shows the office message on My day and the board', async () => {
    await req('POST', '/settings/message', 'George', { message: 'Factory clean-out Friday afternoon' });
    expect((await req('GET', '/me', 'Phil')).text).toContain('Factory clean-out Friday afternoon');
    expect((await req('GET', '/board', 'George')).text).toContain('Factory clean-out Friday afternoon');
    await req('POST', '/settings/message', 'George', { message: '' });
    expect((await req('GET', '/me', 'Phil')).text).not.toContain('me-msg');
  });
});

describe('round two of the preview (George, 7 Nov 2026)', () => {
  it('capacity is in hours per area, seeded from the old settings, and the load page renders', async () => {
    const f = await one(`select mon, tue, wed, thu, fri from labour_centres where key = 'factory'`);
    expect(Number(f.mon)).toBe(6.4); // 2 kitchens × 2 days × 8 h over 5 days
    expect(await one(`select 1 from settings where key = 'factory_kitchens_per_week'`)).toBeUndefined();
    expect((await req('GET', '/load', 'Phil')).status).toBe(200);
    await req('POST', '/settings/centres/factory', 'George', { mon: '8', tue: '8', wed: '8', thu: '8', fri: '4' });
    expect(Number((await one(`select fri from labour_centres where key = 'factory'`)).fri)).toBe(4);
    const r = await req('POST', '/settings/adjustments', 'George', { centre: 'factory', from: '2027-01-04', to: '2027-01-08', hours: '0', reason: 'Shutdown' });
    expect(r.status).toBe(302);
    const a = await one(`select id, hours from capacity_adjustments where reason = 'Shutdown'`);
    expect(Number(a.hours)).toBe(0);
    const load = await req('GET', '/load', 'George');
    expect(load.text).toContain('Factory');
    await req('POST', `/settings/adjustments/${a.id}/delete`, 'George', {});
    expect(await one(`select 1 from capacity_adjustments where id = $1`, [a.id])).toBeUndefined();
  });

  it('lets a Doer flag a problem with a photo; it reaches Attention, the job and the person responsible', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const step = await one(`select id from steps where job_id = $1 and kind = 'factory'`, [job.id]);
    await req('POST', '/settings/flag-types/materials_short', 'George', { responsible: String(ids.Gus), active: '1' });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const boundary = 'hubtest';
    const part = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const body = Buffer.concat([
      Buffer.from(part('job_id', String(job.id)) + part('step_id', String(step.id)) + part('type', 'materials_short') + part('note', 'Short two sheets of Classic White') + part('back', `/jobs/${job.id}#flags`)),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await fetch(base + '/issues', { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Phil}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body, redirect: 'manual' });
    expect(res.status).toBe(302);
    const i = await one(`select id, raised_by, status, type_key from issues where note = 'Short two sheets of Classic White'`);
    expect(i.raised_by).toBe(ids.Phil);
    expect(i.status).toBe('open');
    const photo = await one(`select id, size, content_type from issue_photos where issue_id = $1`, [i.id]);
    expect(photo.size).toBe(png.length);
    expect((await req('GET', `/issues/${i.id}/photos/${photo.id}`, 'Angela')).type).toBe('image/png');
    const att = await req('GET', '/attention', 'Christine');
    expect(att.text).toContain('Short two sheets of Classic White');
    expect(att.text).toContain('Gus looks after these');
    expect((await req('GET', `/jobs/${job.id}`, 'Angela')).text).toContain('Short two sheets of Classic White');
    // Gus is responsible, so he can move it along; Angela (Viewer) cannot; the database agrees.
    expect((await req('GET', '/me', 'Gus')).text).toContain('Flags for you');
    expect((await req('POST', `/issues/${i.id}/status`, 'Angela', { status: 'fixed' })).status).toBe(403);
    await req('POST', `/issues/${i.id}/status`, 'Gus', { status: 'looking' });
    expect((await one('select status from issues where id = $1', [i.id])).status).toBe('looking');
    await req('POST', `/issues/${i.id}/status`, 'Gus', { status: 'fixed', note: 'Boards came in' });
    const fixed = await one('select status, close_note, closed_by from issues where id = $1', [i.id]);
    expect(fixed).toEqual({ status: 'fixed', close_note: 'Boards came in', closed_by: ids.Gus });
    expect((await req('GET', '/attention', 'Christine')).text).not.toContain('Short two sheets of Classic White');
  });

  it('refuses a flag without a type or a note, and a Doer changing a flag that is not theirs', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    expect((await req('POST', '/issues', 'Phil', { job_id: String(job.id), type: 'other', note: '' })).status).toBe(302);
    expect(await one(`select 1 from issues where job_id = $1 and type_key = 'other'`, [job.id])).toBeUndefined();
    await req('POST', '/issues', 'Gus', { job_id: String(job.id), type: 'site_not_ready', note: 'Tiler still on site' });
    const i = await one(`select id from issues where note = 'Tiler still on site'`);
    // Phil neither raised it nor looks after site problems.
    const r = await req('POST', `/issues/${i.id}/status`, 'Phil', { status: 'fixed' });
    expect(r.status).toBe(302);
    expect((await one('select status from issues where id = $1', [i.id])).status).toBe('open');
    // Raising rework for it (Editor) answers the flag.
    await req('POST', '/rework', 'George', { job_id: String(job.id), cause: 'install', note: 'Tiler still on site', flag_id: String(i.id) });
    const after = await one('select status, close_note, rework_id from issues where id = $1', [i.id]);
    expect(after.status).toBe('fixed');
    expect(after.close_note).toBe('Rework raised');
    expect(after.rework_id).not.toBeNull();
  });

  it('shows what the 7 am emails would be, sends them once a day, and leaves people who opted out', async () => {
    const preview = await req('GET', '/settings/emails', 'George');
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('What the 7 am run would send today');
    await req('POST', `/settings/people/${ids.Phil}`, 'George', { name: 'Phil', email: 'phil@test.au', role: 'doer', active: '1', areas: 'factory', email_digest: '0' });
    expect((await one('select email_digest from people where id = $1', [ids.Phil])).email_digest).toBe(false);
    const run = await req('POST', '/settings/emails/run', 'George', {});
    expect(run.status).toBe(302);
    const today = todaySydney();
    expect(await one(`select kind from digest_runs where day = $1`, [today])).toEqual({ kind: 'daily' });
    await req('POST', `/settings/people/${ids.Phil}`, 'George', { name: 'Phil', email: 'phil@test.au', role: 'doer', active: '1', areas: 'factory', email_digest: '1' });
  });

  it('ticking Materials in tells the factory without breaking the tick', async () => {
    const s = await one(`select s.id from steps s join jobs j on j.id = s.job_id where j.client_name = 'Jenny Vassiniotis' and s.kind = 'materials_in'`);
    const r = await req('POST', `/steps/${s.id}/done`, 'Christine', { done: '1', back: '/board' });
    expect(r.status).toBe(302);
    expect((await one('select done_at from steps where id = $1', [s.id])).done_at).not.toBeNull();
    await req('POST', `/steps/${s.id}/done`, 'Christine', { done: '0', back: '/board' });
  });
});

describe('round three of the preview (George, 7 Nov 2026)', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const multipart = (fields: Record<string, string>, photos = 0) => {
    const boundary = 'hubtest3';
    const part = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const parts = [Buffer.from(Object.entries(fields).map(([k, v]) => part(k, v)).join(''))];
    for (let i = 0; i < photos; i++) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="p${i}.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
  };
  const post = async (path: string, who: string, m: { body: Buffer; type: string }) =>
    fetch(base + path, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens[who]}`, 'Content-Type': m.type }, body: m.body, redirect: 'manual' });

  it('ticking Install cabinets asks about gaps and the site and keeps the photos on the job and in History', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const s = await one(`select id from steps where job_id = $1 and kind = 'install' and label = ''`, [job.id]);
    const r = await post(`/steps/${s.id}/done`, 'Phil', multipart({ done: '1', gaps: '1', clean: '0', back: `/jobs/${job.id}` }, 4));
    expect(r.status).toBe(302);
    const row = await one('select done_at, done_by, gaps_adjusted, site_clean from steps where id = $1', [s.id]);
    expect(row.done_by).toBe(ids.Phil);
    expect(row.gaps_adjusted).toBe(true);
    expect(row.site_clean).toBe(false);
    const photos = (await pool.query('select id, added_by from step_photos where step_id = $1 order by id', [s.id])).rows;
    expect(photos).toHaveLength(4); // twelve in one go since 2 Dec 2026
    expect(photos[0].added_by).toBe(ids.Phil);
    expect((await req('GET', `/steps/${s.id}/photos/${photos[0].id}`, 'Angela')).type).toBe('image/png');
    const page = (await req('GET', `/jobs/${job.id}`, 'Angela')).text;
    expect(page).toContain('Gaps adjusted: yes');
    expect(page).toContain('Site clean: no');
    expect(page).toContain(`/steps/${s.id}/photos/${photos[0].id}`);
    expect(page).toContain('ticked done (gaps adjusted yes, site left clean no)');
    expect(page).toContain(`/jobs/${job.id}/sheet`);
    // The Monday email lists it for Editors.
    const { installsDone } = await import('../src/db/queries.js');
    const today = todaySydney();
    expect((await installsDone(today, today)).map((i) => [i.id, i.photos, i.done_by_name])).toEqual([[s.id, 4, 'Phil']]);
    // Untick: the answers go too, the photos stay with the step.
    await req('POST', `/steps/${s.id}/done`, 'Christine', { done: '0', back: '/board' });
    expect(await one('select done_at, gaps_adjusted, site_clean from steps where id = $1', [s.id])).toEqual({ done_at: null, gaps_adjusted: null, site_clean: null });
  });

  it('prints a job sheet with a QR code that opens the job on My day', async () => {
    const job = await one(`select id, job_number from jobs where job_number is not null and status = 'live' order by job_number limit 1`);
    const sheet = await req('GET', `/jobs/${job.id}/sheet`, 'Phil');
    expect(sheet.status).toBe(200);
    expect(sheet.text).toContain('<svg');
    expect(sheet.text).toContain(`/me?job=${job.id}`);
    expect(sheet.text).toContain(job.job_number);
    expect(sheet.text).toContain('Scan to tick steps');
    const day = await req('GET', `/me?job=${job.id}`, 'Phil');
    expect(day.status).toBe(200);
    expect(day.text).toContain('from the job sheet');
    expect(day.text).toContain('Back to My day');
    expect(day.text).toContain('Install cabinets');
    expect((day.text.match(/action="\/steps\/\d+\/done"/g) ?? []).length).toBeGreaterThan(1);
    expect((await req('GET', '/me?job=999999', 'Phil')).status).toBe(400);
  });

  it('shows a new job the weeks it lands in and offers the next week with room when they are full', async () => {
    // Shut the factory for March 2027, then propose a job whose factory week lands in it.
    await req('POST', '/settings/adjustments', 'George', { centre: 'factory', from: '2027-03-01', to: '2027-03-31', hours: '0', reason: 'Test shutdown' });
    const values = { client_name: 'Room Test', suburb: 'Botany', template: 'melamine', door_finish: 'melamine', has_stone: '1', factory_days: '2', install_days: '3', anchor: 'install', anchor_date: '2027-03-22' };
    const preview = await req('POST', '/jobs/preview', 'George', values);
    expect(preview.text).toContain('Where it lands');
    expect(preview.text).toMatch(/Factory week of \d\d Mar/);
    expect(preview.text).toContain('Use the next week with room');
    const m = preview.text.match(/name="use_week" value="(\d{4}-\d{2}-\d{2})"/);
    expect(m).not.toBeNull();
    expect(m![1] > '2027-03-31').toBe(true);
    // Tapping it re-proposes from that week; nothing is saved.
    const page = await req('POST', '/jobs/new', 'George', { ...values, use_week: m![1], action: 'save' });
    expect(page.status).toBe(200);
    expect(page.text).toContain(`value="${m![1]}"`);
    expect(page.text).not.toContain('Use the next week with room');
    expect(await one(`select 1 from jobs where client_name = 'Room Test'`)).toBeUndefined();
    const a = await one(`select id from capacity_adjustments where reason = 'Test shutdown'`);
    await req('POST', `/settings/adjustments/${a.id}/delete`, 'George', {});
  });
});

describe('files on a job (George, 7 Nov 2026)', () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
  const upload = (jobId: number, who: string, fields: Record<string, string>, name = 'plans.pdf', type = 'application/pdf', bytes: Buffer = pdf) => {
    const boundary = 'hubfiles';
    const part = (n: string, v: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
    const body = Buffer.concat([Buffer.from(Object.entries(fields).map(([k, v]) => part(k, v)).join('')),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return fetch(base + `/jobs/${jobId}/files`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens[who]}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body, redirect: 'manual' });
  };

  it('lets an Editor add classed files; a second of the same class becomes v2 and the first is superseded', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    expect((await upload(job.id, 'Christine', { kind: 'contract_plans', note: 'Signed 02 Oct' })).status).toBe(302);
    expect((await upload(job.id, 'Christine', { kind: 'production_plans', note: 'Rev B' })).status).toBe(302);
    expect((await upload(job.id, 'Christine', { kind: 'production_plans', note: 'Rev C, after check measure' }, 'plans-revC.pdf')).status).toBe(302);
    const rows = (await pool.query('select kind, version, name, note, added_by, size from job_files where job_id = $1 order by kind, version', [job.id])).rows;
    expect(rows.map((r) => [r.kind, r.version, r.name])).toEqual([['contract_plans', 1, 'plans.pdf'], ['production_plans', 1, 'plans.pdf'], ['production_plans', 2, 'plans-revC.pdf']]);
    expect(rows[0].added_by).toBe(ids.Christine);
    expect(rows[0].size).toBe(pdf.length);
    const page = (await req('GET', `/jobs/${job.id}`, 'Angela')).text;
    expect(page).toContain('Production plans v2 ↗');
    expect(page).toContain('Contract plans v1 ↗');
    expect(page).toContain('Earlier versions (1)');
    expect(page).toContain('v1 · superseded');
    expect(page).toContain('File added, Production plans v2: plans-revC.pdf (Rev C, after check measure)');
    // Everyone opens them, inline for a PDF
    const v2 = rows[2];
    const f = await one('select id from job_files where job_id = $1 and kind = $2 and version = 2', [job.id, 'production_plans']);
    const dl = await fetch(base + `/jobs/${job.id}/files/${f.id}`, { headers: { Cookie: `hub_session=${tokens.Angela}` } });
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-type')).toBe('application/pdf');
    expect(dl.headers.get('content-disposition')).toContain('inline');
    expect(Buffer.from(await dl.arrayBuffer()).equals(pdf)).toBe(true);
    expect(v2.note).toBe('Rev C, after check measure');
    // My day and the sheet point at the current plans
    expect((await req('GET', `/me?job=${job.id}`, 'Phil')).text).toContain(`/jobs/${job.id}/files/${f.id}`);
    expect((await req('GET', `/jobs/${job.id}/sheet`, 'Phil')).text).toContain('Production plans v2');
  });

  it('refuses files from Doers and Viewers, needs a class, and lets an Editor remove one (kept in History)', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    expect((await upload(job.id, 'Phil', { kind: 'other' })).status).toBe(403);
    expect((await upload(job.id, 'Angela', { kind: 'other' })).status).toBe(403);
    const bad = await upload(job.id, 'Christine', { kind: '' });
    expect(bad.status).toBe(302); // sent back with the message, nothing added
    expect(Number((await one('select count(*) from job_files where job_id = $1', [job.id])).count)).toBe(3);
    const f = await one('select id from job_files where job_id = $1 and kind = $2 and version = 2', [job.id, 'production_plans']);
    const r = await req('POST', `/jobs/${job.id}/files/${f.id}/delete`, 'Christine', { back: `/jobs/${job.id}#files` });
    expect(r.status).toBe(302);
    expect(await one('select 1 from job_files where id = $1', [f.id])).toBeUndefined();
    expect(await one('select 1 from job_file_blobs where file_id = $1', [f.id])).toBeUndefined();
    const page = (await req('GET', `/jobs/${job.id}`, 'Christine')).text;
    expect(page).toContain('Production plans v1 ↗'); // v1 is current again
    expect(page).toContain('File removed, Production plans v2: plans-revC.pdf');
    expect((await req('GET', `/jobs/${job.id}/files/${f.id}`, 'Christine')).status).toBe(404);
  });
});

describe('stock and the factory TV (George, 7 Nov 2026)', () => {
  const csvUpload = (path: string, who: string, fields: Record<string, string>, name: string, text: string) => {
    const boundary = 'hubstock';
    const part = (n: string, v: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
    const body = Buffer.concat([Buffer.from(Object.entries(fields).map(([k, v]) => part(k, v)).join('')),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/csv\r\n\r\n`), Buffer.from(text), Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return fetch(base + path, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens[who]}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body, redirect: 'manual' });
  };
  const itemId = async (name: string) => (await one('select id from stock_items where name = $1', [name])).id as number;

  it('loads the Notion catalogue with its opening balances, and the Stock tick lets a Viewer change it', async () => {
    expect(Number((await one('select count(*) from stock_items')).count)).toBe(183);
    const page = (await req('GET', '/stock/items', 'Angela')).text;
    expect(page).toContain('Classic White Sheen');
    const cws = await itemId('Classic White Sheen');
    expect((await req('GET', `/stock/items/${cws}`, 'Angela')).text).toContain('Opening balance');
    expect(Number((await one('select sum(qty) from stock_moves where item_id = $1', [cws])).sum)).toBe(38);
    const edit = { name: 'Classic White Sheen', code: 'CWS-2415', kind: 'board', category: 'Boards – full sheets', unit: 'sheet', supplier: 'Polytec', lead_days: '5', minimum: '10', reorder_qty: '20', bin: 'B1', standing: '1', active: '1' };
    expect((await req('POST', `/stock/items/${cws}`, 'Angela', edit)).status).toBe(403);
    await req('POST', `/settings/people/${ids.Angela}`, 'George', { name: 'Angela', email: 'angela@test.au', role: 'viewer', active: '1', email_digest: '1', can_stock: '1' });
    expect((await req('POST', `/stock/items/${cws}`, 'Angela', edit)).status).toBe(302);
    const row = await one('select code, minimum, reorder_qty, bin, standing from stock_items where id = $1', [cws]);
    expect(row).toEqual({ code: 'CWS-2415', minimum: 10, reorder_qty: 20, bin: 'B1', standing: true });
    // Phil (Doer) can't touch the catalogue, on the page or in the database.
    expect((await req('POST', `/stock/items/${cws}`, 'Phil', edit)).status).toBe(403);
    await expect(withPerson(ids.Phil, (db) => db.query('update stock_items set bin = $2 where id = $1', [cws, 'X']))).rejects.toThrow(/Doers/);
  });

  it('the Friday count logs differences as moves, and the ledger is never edited', async () => {
    const cws = await itemId('Classic White Sheen');
    const r = await req('POST', '/stock/count', 'Phil', { [`c_${cws}`]: '36' });
    expect(r.status).toBe(302);
    const mv = await one(`select kind, qty, moved_by from stock_moves where item_id = $1 and kind = 'counted'`, [cws]);
    expect(mv).toEqual({ kind: 'counted', qty: -2, moved_by: ids.Phil });
    expect(Number((await one('select sum(qty) from stock_moves where item_id = $1', [cws])).sum)).toBe(36);
    await expect(withPerson(ids.George, (db) => db.query('update stock_moves set qty = 0 where item_id = $1', [cws]))).rejects.toThrow(/never changed/);
    expect((await req('GET', '/stock/count', 'Phil')).text).toContain('Classic White Sheen');
  });

  it('loads a cut list: known codes go straight in, unknown ones are matched once and remembered', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const csv = 'Code,Description,Qty\nT90D8,Soft close hinges,24\nCWS-NEW,Classic White Sheen 2415,6\n';
    const r = await csvUpload(`/jobs/${job.id}/materials/upload`, 'Christine', { nested: '1' }, 'greg-cutlist.csv', csv);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("1 code the hub doesn't know");
    expect(html).toContain('CWS-NEW');
    expect(Number((await one('select count(*) from job_materials where job_id = $1', [job.id])).count)).toBe(1);
    const m = await req('POST', `/jobs/${job.id}/materials/match`, 'Christine', { nested: '1', code_0: 'CWS-NEW', qty_0: '6', item_0: 'Classic White Sheen [CWS-2415]' });
    expect(m.status).toBe(302);
    expect((await one(`select item_id from code_aliases where alias = 'CWS-NEW'`)).item_id).toBe(await itemId('Classic White Sheen'));
    const lines = (await pool.query('select i.name, m.qty, m.nested from job_materials m join stock_items i on i.id = m.item_id where m.job_id = $1 order by i.name', [job.id])).rows;
    expect(lines).toEqual([{ name: 'Classic White Sheen', qty: 6, nested: true }, { name: 'Soft close hinges', qty: 24, nested: true }]);
    // Same file again: the alias is known now, so no matching page.
    expect((await csvUpload(`/jobs/${job.id}/materials/upload`, 'Christine', { nested: '1' }, 'greg-cutlist.csv', csv)).status).toBe(302);
    expect((await req('GET', `/jobs/${job.id}`, 'Angela')).text).toContain('from the nested file');
  });

  it('sources stock first and lists the rest; ordered, then in, makes the job ready; picking takes it off the shelf', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    await req('POST', `/jobs/${job.id}/materials`, 'Christine', { item: 'Satin White', qty: '4', back: `/jobs/${job.id}#materials` });
    const r = await req('POST', `/jobs/${job.id}/materials/source`, 'Christine', { hold: '1', back: `/jobs/${job.id}#materials` });
    expect(r.status).toBe(302);
    const lines = (await pool.query('select i.name, m.qty, m.allocated from job_materials m join stock_items i on i.id = m.item_id where m.job_id = $1 order by i.name', [job.id])).rows;
    expect(lines).toEqual([{ name: 'Classic White Sheen', qty: 6, allocated: 6 }, { name: 'Satin White', qty: 4, allocated: 0 }, { name: 'Soft close hinges', qty: 24, allocated: 24 }]);
    const o = await one(`select o.id, o.qty, o.reason, o.status, o.order_by from orders o join stock_items i on i.id = o.item_id where o.job_id = $1 and i.name = 'Satin White'`, [job.id]);
    expect(o).toMatchObject({ qty: 4, reason: 'shortfall', status: 'listed' });
    expect(o.order_by).not.toBeNull();
    let page = (await req('GET', `/jobs/${job.id}`, 'Angela')).text;
    expect(page).toContain('On order');
    expect((await req('GET', '/stock/orders', 'Angela')).text).toContain('Satin White');
    // Angela (Stock tick) marks it ordered; the factory receives it; the job is ready.
    expect((await req('POST', `/stock/orders/${o.id}/ordered`, 'Phil', { expected: '2026-11-20' })).status).toBe(403);
    expect((await req('POST', `/stock/orders/${o.id}/ordered`, 'Angela', { expected: '2026-11-20' })).status).toBe(302);
    expect((await one('select status, expected from orders where id = $1', [o.id])).status).toBe('ordered');
    expect((await req('POST', `/stock/orders/${o.id}/received`, 'Phil', { qty: '4', back: '/stock/orders' })).status).toBe(302);
    expect(await one('select status, received_qty from orders where id = $1', [o.id])).toEqual({ status: 'received', received_qty: 4 });
    const sw = await itemId('Satin White');
    expect(await one(`select kind, qty, job_id, moved_by from stock_moves where item_id = $1 and kind = 'received'`, [sw])).toEqual({ kind: 'received', qty: 4, job_id: job.id, moved_by: ids.Phil });
    page = (await req('GET', `/jobs/${job.id}`, 'Angela')).text;
    expect(page).toContain('Ready to cut');
    // Phil picks everything: the moves are negative and the lines show picked.
    const mids = (await pool.query('select id from job_materials where job_id = $1', [job.id])).rows.map((x) => String(x.id));
    const body = new URLSearchParams(mids.map((id) => ['pick', id]));
    body.set('back', `/jobs/${job.id}#materials`);
    const pick = await fetch(base + `/jobs/${job.id}/materials/pick`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Phil}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), redirect: 'manual' });
    expect(pick.status).toBe(302);
    expect(Number((await one(`select sum(qty) from stock_moves where kind = 'picked' and job_id = $1`, [job.id])).sum)).toBe(-34);
    expect(Number((await one('select sum(qty) from stock_moves where item_id = $1', [sw])).sum)).toBe(0);
    expect((await pool.query('select qty, picked from job_materials where job_id = $1', [job.id])).rows.every((x) => x.qty === x.picked)).toBe(true);
  });

  it('need and supply shows the gap and puts it on the order list; a bin flags running low once', async () => {
    const jenny = await one(`select id from jobs where client_name = 'Jenny Vassiniotis'`);
    await req('POST', `/jobs/${jenny.id}/materials`, 'Christine', { item: 'Satin White', qty: '5' });
    const home = (await req('GET', '/stock', 'Angela')).text;
    expect(home).toContain('Satin White');
    expect(home).toContain('Put the 1 gap on the order list');
    expect((await req('POST', '/stock/orders/from-gaps', 'Angela', {})).status).toBe(302);
    const sw = await itemId('Satin White');
    expect(await one(`select qty, reason, job_id from orders where item_id = $1 and status = 'listed'`, [sw])).toEqual({ qty: 5, reason: 'shortfall', job_id: null });
    // Jenny's line is still short: a stock order doesn't cover a job until the job is sourced from it.
    let att = (await req('GET', '/attention', 'Christine')).text;
    expect(att).toContain('Short for the factory');
    expect(att).toContain('Jenny Vassiniotis');
    expect((await req('GET', '/pipeline', 'Christine')).text).toContain('rdy-short');
    await req('POST', `/jobs/${jenny.id}/materials/source`, 'Christine', { hold: '1' });
    const split = await one(`select qty, job_id, reason, status from orders where item_id = $1 and job_id = $2 and status = 'listed'`, [sw, jenny.id]);
    expect(split).toEqual({ qty: 5, job_id: jenny.id, reason: 'job', status: 'listed' });
    att = (await req('GET', '/attention', 'Christine')).text;
    expect(att).not.toContain('Short for the factory');
    // The bin QR: Phil flags Classic White Sheen (36 on hand, 6 picked... free 30 > min 10, but a flag is a flag) once.
    const cws = await itemId('Classic White Sheen');
    expect((await req('GET', `/stock/bin/${cws}`, 'Phil')).text).toContain('Running low');
    expect((await req('POST', `/stock/bin/${cws}/low`, 'Phil', {})).status).toBe(302);
    expect((await req('POST', `/stock/bin/${cws}/low`, 'Phil', {})).status).toBe(302);
    expect(Number((await one(`select count(*) from orders where item_id = $1 and reason = 'low'`, [cws])).count)).toBe(1);
    expect((await one(`select qty, note from orders where item_id = $1 and reason = 'low'`, [cws])).qty).toBe(20);
    expect((await req('GET', '/stock/labels', 'Phil')).text).toContain('<svg');
    // An offcut, logged by the floor
    expect((await req('POST', '/stock/offcuts', 'Phil', { item_id: String(sw), length_mm: '1800', width_mm: '900', location: 'Rack 2' })).status).toBe(302);
    expect((await req('GET', '/stock/offcuts', 'Angela')).text).toContain('1800 × 900');
  });

  it('a job with picked stock can still be deleted; the ledger keeps the moves without the job', async () => {
    const job = await one(`select id from jobs where client_name = 'Greg Steven'`);
    const moves = Number((await one(`select count(*) from stock_moves where job_id = $1`, [job.id])).count);
    expect(moves).toBeGreaterThan(0);
    const r = await req('POST', `/jobs/${job.id}/delete`, 'George', {});
    expect(r.status).toBe(302);
    expect(r.location).toBe('/jobs');
    expect(await one('select 1 from jobs where id = $1', [job.id])).toBeUndefined();
    expect(Number((await one(`select count(*) from stock_moves where job_id is null and kind in ('picked', 'received')`)).count)).toBeGreaterThanOrEqual(moves);
  });

  it('the factory TV opens with the link key from Settings, and with nothing else', async () => {
    expect((await req('GET', '/tv')).status).toBe(403);
    expect((await req('POST', '/settings/tv', 'George', {})).status).toBe(302);
    const key = (await one(`select value from app_settings where key = 'tv_token'`)).value;
    expect(key.length).toBeGreaterThan(10);
    const tv = await req('GET', `/tv?k=${key}`);
    expect(tv.status).toBe(200);
    expect(tv.text).toContain('Factory · week of');
    expect(tv.text).toContain('http-equiv="refresh"');
    expect((await req('GET', '/tv?k=wrong')).status).toBe(403);
    expect((await req('GET', '/tv', 'Phil')).status).toBe(200);
    expect((await req('GET', '/settings/tv', 'George')).text).toContain(`/tv?k=${key}`);
  });
});

describe('export', () => {
  it('downloads a spreadsheet', async () => {
    const r = await fetch(`${base}/export.xlsx`, { headers: { Cookie: `hub_session=${tokens.Angela}` } });
    expect(r.headers.get('content-type')).toContain('spreadsheetml');
    const buf = Buffer.from(await r.arrayBuffer());
    expect(buf.subarray(0, 2).toString()).toBe('PK');
  });
});

describe('the redesigns (George, 7 Nov 2026)', () => {
  const tabsOf = (text: string) => [...text.matchAll(/<nav class="tabs"[\s\S]*?<\/nav>/g)][0]?.[0] ?? '';
  it('A: tabs by role, and More completes the set', async () => {
    const editor = tabsOf((await req('GET', '/board', 'George')).text);
    expect(editor).toContain('href="/attention"');
    expect(editor).not.toContain('href="/me"');
    const doer = tabsOf((await req('GET', '/me', 'Phil')).text);
    expect(doer).toContain('href="/jobs/last"');
    expect(doer).toContain('href="/stock"');
    expect(doer).not.toContain('href="/board"');
    expect((await req('GET', '/more', 'Phil')).text).toContain('href="/board"');
    const viewer = tabsOf((await req('GET', '/board', 'Angela')).text);
    expect(viewer).toContain('href="/pipeline"');
    expect(viewer).not.toContain('href="/attention"');
    // A screen off the role's row lights More.
    expect(tabsOf((await req('GET', '/rework', 'Phil')).text)).toMatch(/href="\/more" aria-current="page"/);
  });
  it('A: This job is the job last opened on this phone, else Find', async () => {
    expect((await req('GET', '/jobs/last', 'Phil')).location).toBe('/find');
    const job = await one(`select id from jobs where status = 'live' order by id limit 1`);
    const r = await fetch(`${base}/jobs/${job.id}`, { headers: { Cookie: `hub_session=${tokens.Phil}` } });
    const cookie = r.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`hub_lastjob=${job.id}`);
    const again = await fetch(`${base}/jobs/last`, { headers: { Cookie: `hub_session=${tokens.Phil}; hub_lastjob=${job.id}` }, redirect: 'manual' });
    expect(again.headers.get('location')).toBe(`/jobs/${job.id}`);
  });
  it('B: the job page carries a section strip with ids for every part', async () => {
    const job = await one(`select id from jobs where status = 'live' order by id limit 1`);
    const t = (await req('GET', `/jobs/${job.id}`, 'George')).text;
    expect(t).toContain('class="jobnav"');
    for (const id of ['steps', 'materials', 'files', 'flags', 'tasks', 'rework', 'details', 'history']) {
      expect(t).toContain(`data-section="${id}"`);
      expect(t).toContain(`id="${id}"`);
    }
    expect((await req('GET', `/jobs/${job.id}`, 'Phil')).text).not.toContain('data-section="tasks"');
  });
  it('C: Settings is a menu of pages, each with a status line, and the old anchors land on pages', async () => {
    const menu = (await req('GET', '/settings', 'George')).text;
    for (const k of ['people', 'capacity', 'job-types', 'durations', 'blocked-days', 'flag-types', 'emails', 'message', 'tv', 'bot']) {
      expect(menu).toContain(`href="/settings/${k}"`);
      expect((await req('GET', `/settings/${k}`, 'George')).status).toBe(200);
      expect((await req('GET', `/settings/${k}`, 'Phil')).status).toBe(403);
    }
    expect(menu).toContain('can sign in');
    expect((await req('POST', '/settings/message', 'George', { message: 'Hello' })).location).toBe('/settings/message');
    expect((await req('POST', '/settings/message', 'George', { message: '' })).location).toBe('/settings/message');
    expect((await req('GET', '/settings/people', 'George')).text).toContain('class="cards people"');
  });
});

describe('redesigns D and E (George, 7 Nov 2026)', () => {
  it('D: Pipeline, Need and supply and Count carry the phone card markup', async () => {
    const pipe = (await req('GET', '/pipeline', 'George')).text;
    expect(pipe).toContain('class="pipe smc"');
    expect(pipe).toContain('data-l="Factory"');
    expect(pipe).toContain('class="pj full"');
    expect((await req('GET', '/stock/count', 'George')).text).toContain('data-l="On the shelf"');
  });
  it('E: each screen has one guide line with a key and a "?" button', async () => {
    for (const [path, key] of [['/board', 'board'], ['/pipeline', 'pipeline'], ['/jobs', 'jobs'], ['/jobs/new', 'new-job'], ['/stock/count', 'count']]) {
      const t = (await req('GET', path, 'George')).text;
      expect(t).toContain(`data-guide="${key}"`);
      expect(t).toContain('class="guide-q"');
    }
    // My day's line needs areas set (Phil's are, from the People test above); without them the "areas aren't set" notice shows instead.
    for (const [path, key] of [['/me', 'me']]) {
      const t = (await req('GET', path, 'Phil')).text;
      expect(t).toContain(`data-guide="${key}"`);
      expect(t).toContain('class="guide-q"');
    }
    const job = await one(`select id from jobs where status = 'live' order by id limit 1`);
    expect((await req('GET', `/jobs/${job.id}`, 'Phil')).text).toContain('data-guide="job-steps"');
  });
});

describe('the site link and the site log (George, 7 Nov 2026)', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const multipart = (fields: Record<string, string>, photos = 0) => {
    const boundary = 'hubsite';
    const part = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const parts = [Buffer.from(Object.entries(fields).map(([k, v]) => part(k, v)).join(''))];
    for (let i = 0; i < photos; i++) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="p${i}.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
  };
  let jobId = 0; let link = ''; let cookie = '';
  const asInstaller = (method: string, path: string, m?: { body: Buffer; type: string }) =>
    fetch(base + path, { method, headers: { Origin: base, Cookie: cookie, ...(m ? { 'Content-Type': m.type } : {}) }, body: m?.body, redirect: 'manual' });

  it('an Editor makes a link for a named installer; the installer record can never sign in by email', async () => {
    jobId = (await one(`select id from jobs where status = 'live' and exists (select 1 from steps s where s.job_id = jobs.id and s.kind = 'install' and s.label = '' and s.done_at is null) order by id limit 1`)).id;
    const r = await req('POST', `/jobs/${jobId}/site-links`, 'George', { name: 'Mick (ABC Installs)' });
    expect(r.status).toBe(302);
    const l = await one('select l.token, p.email, p.role, p.areas, p.link_only from site_links l join people p on p.id = l.person_id where l.job_id = $1 and l.revoked_at is null', [jobId]);
    expect(l.link_only).toBe(true);
    expect(l.role).toBe('doer');
    expect(l.areas).toEqual(['install']);
    link = `/site/go/${l.token}`;
    const login = await req('POST', '/login', undefined, { email: l.email });
    expect((await one('select count(*)::int as n from sign_in_links where person_id = (select person_id from site_links where token = $1)', [l.token])).n).toBe(0);
    expect(login.status).toBe(200);
    // Doers can't make links.
    expect((await req('POST', `/jobs/${jobId}/site-links`, 'Phil', { name: 'Someone' })).status).toBe(403);
    // The same name on another job reuses the installer.
    const other = (await one(`select id from jobs where id <> $1 and status = 'live' order by id limit 1`, [jobId])).id;
    await req('POST', `/jobs/${other}/site-links`, 'George', { name: 'mick (abc installs)' });
    expect((await one(`select count(*)::int as n from people where link_only`)).n).toBe(1);
    expect((await req('GET', '/settings/people', 'George')).text).toContain('Mick (ABC Installs)');
  });

  it('the link opens one job and nothing else', async () => {
    const r = await fetch(base + link, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/site?via=link');
    cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
    expect(cookie.startsWith('hub_session=')).toBe(true);
    const site = await asInstaller('GET', '/site');
    expect(site.status).toBe(200);
    const t = await site.text();
    expect(t).toContain('action="/site/log"');
    expect(t).toContain('Finished from our side');
    expect(t).not.toContain('class="tabs"');
    for (const p of ['/board', '/me', `/jobs/${jobId}`, '/stock', '/settings', '/jobs/last']) {
      const x = await asInstaller('GET', p);
      expect([p, x.status, x.headers.get('location')]).toEqual([p, 302, '/site']);
    }
    expect((await asInstaller('POST', `/steps/1/done`, multipart({ done: '1' }))).headers.get('location')).toBe('/site');
    expect((await fetch(base + '/site/go/not-a-real-token', { redirect: 'manual' })).status).toBe(404);
  });

  it('a daily log with photos, something missing as a flag to Gus, and finished from their side', async () => {
    const log = await asInstaller('POST', '/site/log', multipart({ note: 'Base cabinets in' }, 2));
    expect(log.headers.get('location')).toBe('/site#log');
    const l = await one(`select l.id, l.kind, l.person_id, (select count(*)::int from site_log_photos p where p.log_id = l.id) as photos from site_logs l where l.job_id = $1 order by l.id desc limit 1`, [jobId]);
    expect(l.kind).toBe('log');
    expect(l.photos).toBe(2);
    // The photo is served to the installer, and to staff, and the scope can't reach another job's.
    const pid = (await one('select id from site_log_photos where log_id = $1 limit 1', [l.id])).id;
    expect((await asInstaller('GET', `/site/logs/${l.id}/photos/${pid}`)).status).toBe(200);
    expect((await req('GET', `/site/logs/${l.id}/photos/${pid}`, 'Christine')).status).toBe(200);

    const miss = await asInstaller('POST', '/site/missing', multipart({ note: 'No handles for the pantry' }, 1));
    expect(miss.status).toBe(302);
    const issue = await one(`select i.type_key, i.status, i.raised_by, t.responsible, (select count(*)::int from issue_photos p where p.issue_id = i.id) as photos from issues i join issue_types t on t.key = i.type_key where i.job_id = $1 order by i.id desc limit 1`, [jobId]);
    expect(issue.type_key).toBe('missing_on_site');
    expect(issue.photos).toBe(1);
    expect(issue.raised_by).toBe(l.person_id);
    expect((await one(`select issue_id from site_logs where job_id = $1 and kind = 'missing' order by id desc limit 1`, [jobId])).issue_id).not.toBeNull();
    expect((await req('GET', `/jobs/${jobId}`, 'George')).text).toContain('Missing on site');

    const fin = await asInstaller('POST', '/site/finished', multipart({ note: 'All done' }, 1));
    expect(fin.headers.get('location')).toBe('/site');
    const s = await one(`select site_finished_at, site_finished_by, done_at from steps where job_id = $1 and kind = 'install' and label = ''`, [jobId]);
    expect(s.site_finished_at).not.toBeNull();
    expect(s.site_finished_by).toBe(l.person_id);
    expect(s.done_at).toBeNull();
    expect(await asInstaller('GET', '/site').then((r) => r.text())).toContain('Waiting on the site manager');
  });

  it('a site manager sees it under Needs your sign-off and signs off with the install tick; the installer sees Signed off', async () => {
    await req('POST', `/settings/people/${ids.Gus}`, 'George', { name: 'Gus', email: 'gus@test.au', role: 'doer', active: '1', areas: 'install', is_owner: '1', email_digest: '1' });
    const me = (await req('GET', '/me', 'Gus')).text;
    expect(me).toContain('Needs your sign-off');
    expect((await req('GET', `/jobs/${jobId}`, 'Gus')).text).toContain('needs sign-off');
    const s = await one(`select id from steps where job_id = $1 and kind = 'install' and label = ''`, [jobId]);
    const r = await fetch(base + `/steps/${s.id}/done`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Gus}`, 'Content-Type': multipart({}).type }, body: multipart({ done: '1', gaps: '1', clean: '1', back: '/me' }, 1).body, redirect: 'manual' });
    expect(r.status).toBe(302);
    expect((await one('select done_at, done_by from steps where id = $1', [s.id])).done_by).toBe(ids.Gus);
    expect((await req('GET', '/me', 'Gus')).text).not.toContain('Needs your sign-off');
    expect(await asInstaller('GET', '/site').then((x) => x.text())).toContain('Install signed off');
  });

  it('stopping the link signs the phone out, and switching the installer off stops every link', async () => {
    const lid = (await one('select id from site_links where job_id = $1 and revoked_at is null', [jobId])).id;
    await req('POST', `/site-links/${lid}/revoke`, 'Christine', {});
    expect((await asInstaller('GET', '/site')).headers.get('location')).toContain('/login');
    expect((await fetch(base + link, { redirect: 'manual' })).status).toBe(404);
    const installer = await one('select id from people where link_only');
    await req('POST', `/settings/installers/${installer.id}`, 'George', { active: '0' });
    expect((await one('select active from people where id = $1', [installer.id])).active).toBe(false);
    expect((await one('select count(*)::int as n from site_links l join people p on p.id = l.person_id where p.active and l.revoked_at is null')).n).toBe(0);
  });
});

describe('fixes 2 and 4 (George, 7 Nov 2026)', () => {
  it('2: a move drawn with a date the step no longer has is refused', async () => {
    const s = await one(`select s.id, s.job_id, s.start_date from steps s join jobs j on j.id = s.job_id where j.status = 'live' and s.kind = 'production_drawings' and s.label = '' and s.done_at is null and s.start_date is not null order by s.id limit 1`);
    const stale = await fetch(base + `/jobs/${s.job_id}/reschedule/quick`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.George}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ step: String(s.id), start: '2027-02-01', mode: 'only', was: '2020-01-01' }).toString(), redirect: 'manual' });
    expect(stale.status).toBe(302);
    expect(decodeURIComponent(stale.headers.get('set-cookie') ?? '')).toContain('has moved since you opened this page');
    expect((await one('select start_date from steps where id = $1', [s.id])).start_date).toBe(s.start_date);
    const fresh = await req('POST', `/jobs/${s.job_id}/reschedule/quick`, 'George', { step: String(s.id), start: '2027-02-01', mode: 'only', was: s.start_date });
    expect(fresh.status).toBe(302);
    expect((await one('select start_date from steps where id = $1', [s.id])).start_date).toBe('2027-02-01');
    expect((await req('GET', `/jobs/${s.job_id}`, 'George')).text).toContain(`data-was="2027-02-01"`);
    expect((await req('GET', `/jobs/${s.job_id}/reschedule?step=${s.id}`, 'George')).text).toContain('name="was" value="2027-02-01"');
  });
  it('4: Done from My day leaves an Undo line once, and Undo unticks', async () => {
    await req('POST', `/settings/people/${ids.Phil}`, 'George', { name: 'Phil', email: 'phil@test.au', role: 'doer', active: '1', areas: 'factory', email_digest: '1' });
    const s = await one(`select s.id from steps s join jobs j on j.id = s.job_id where j.status = 'live' and s.kind = 'factory' and s.label = '' and s.done_at is null and s.start_date is not null order by s.id limit 1`);
    const r = await req('POST', `/steps/${s.id}/done`, 'Phil', { done: '1', back: '/me' });
    const undo = (r as unknown as { headers?: Headers }).headers ? '' : '';
    expect(r.status).toBe(302);
    const res = await fetch(base + `/steps/${s.id}/done`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Phil}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ done: '0', back: '/me' }).toString(), redirect: 'manual' });
    expect(res.status).toBe(302);
    const r2 = await fetch(base + `/steps/${s.id}/done`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Phil}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ done: '1', back: '/me' }).toString(), redirect: 'manual' });
    const set = r2.headers.get('set-cookie') ?? '';
    expect(set).toContain(`hub_undo=${s.id}`);
    const me = await fetch(base + '/me', { headers: { Cookie: `hub_session=${tokens.Phil}; hub_undo=${s.id}` } });
    const t = await me.text();
    expect(t).toContain('class="notice ok undo"');
    expect(t).toContain(`action="/steps/${s.id}/done"`);
    expect(me.headers.get('set-cookie')).toContain('hub_undo=;');
    expect((await req('GET', '/me', 'Phil')).text).not.toContain('class="notice ok undo"');
    expect(undo).toBe('');
  });
});

describe('the manual (George, 7 Nov 2026)', () => {
  it('serves every page in the contents, the whole thing on one page, and links from the screens', async () => {
    const index = (await req('GET', '/help', 'Phil')).text;
    expect(index).toContain('href="/help/factory"');
    const links = [...index.matchAll(/href="\/help\/([a-z-]+)"/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(30);
    for (const s of new Set(links)) {
      if (s === 'all') continue;
      const r = await req('GET', `/help/${s}`, 'Phil');
      expect([s, r.status]).toEqual([s, 200]);
      // Every link inside a page points at a page that exists.
      for (const m of r.text.matchAll(/href="\/help\/([a-z-]+)"/g)) expect(links.concat('all')).toContain(m[1]);
    }
    expect((await req('GET', '/help/all', 'Angela')).text).toContain('id="moving-dates"');
    expect((await req('GET', '/help/nothing-here', 'George')).status).toBe(404);
    expect((await req('GET', '/pipeline', 'George')).text).toContain('href="/help/pipeline"');
    expect((await req('GET', '/more', 'Phil')).text).toContain('href="/help"');
  });
});

describe('Saturdays as working days (George, 7 Nov 2026)', () => {
  it('the switch adds a Saturday column to the Board, Load and the TV, Saturday hours to capacity, and takes Saturdays out of Needs a decision', async () => {
    const satBefore = (await req('GET', '/board', 'George')).text;
    expect(satBefore).not.toContain('class="board six"');
    expect((await req('GET', '/settings/capacity', 'George')).text).not.toContain('name="sat"');
    expect((await req('POST', '/settings/saturday', 'George', { saturday: '1' })).location).toBe('/settings/capacity');
    expect((await one(`select value from settings where key = 'saturday_working'`)).value).toBe(1);
    expect((await req('GET', '/board', 'George')).text).toContain('class="board six"');
    expect((await req('GET', '/load', 'George')).text).toContain('<th>Sat</th>');
    expect((await req('GET', '/tv', 'George')).text).toContain('repeat(6, 1fr)');
    const cap = (await req('GET', '/settings/capacity', 'George')).text;
    expect(cap).toContain('name="sat"');
    expect(cap).toContain('Saturdays are working days');
    await req('POST', '/settings/centres/install', 'George', { mon: '8', tue: '8', wed: '8', thu: '8', fri: '8', sat: '4' });
    expect(Number((await one(`select sat from labour_centres where key = 'install'`)).sat)).toBe(4);
    // A blocked-day run now includes the Saturday.
    await req('POST', '/settings/blocked', 'George', { from: '2027-05-01', to: '2027-05-02', scope: 'all', reason: 'Sat test' });
    expect((await one(`select count(*)::int as n from blocked_days where reason = 'Sat test'`)).n).toBe(1);
    await req('POST', '/settings/saturday', 'George', { saturday: '0' });
    expect((await req('GET', '/board', 'George')).text).not.toContain('class="board six"');
    expect((await req('GET', '/settings/durations', 'George')).text).not.toContain('saturday_working');
  });
});

describe('round four (George, 27 Nov 2026)', () => {
  const nextMon = () => addDays(mondayOf(todaySydney()), 7);
  const pageWith = async (path: string, who: string, flash?: string | null) =>
    (await fetch(base + path, { headers: { Cookie: `hub_session=${tokens[who]}${flash ? `; hub_flash=${encodeURIComponent(flash)}` : ''}` } })).text();

  it('2 and 3: edits a rework and every item\'s dates in the rework, keeps a long note, and comes back to it', async () => {
    const job = await one(`select id from jobs where client_name = 'Callum Wilson'`);
    await req('POST', '/rework', 'Christine', { job_id: String(job.id), cause: 'install', note: 'Panel short', task_factory: '1', hours_factory: '4', task_install: '1', hours_install: '2' });
    const rw = await one(`select id from rework where note = 'Panel short'`);
    const jobPage = await req('GET', `/jobs/${job.id}`, 'Christine');
    expect(jobPage.text).toContain(`id="rw-${rw.id}"`);
    expect(jobPage.text).toMatch(/Edit rework and dates/);
    expect(jobPage.text).toMatch(/<textarea class="note" name="note" required maxlength="1000">Panel short<\/textarea>/);
    const [fac, ins] = (await pool.query('select id from steps where rework_id = $1 order by sort', [rw.id])).rows;
    const long = `1) Shadowline to install for the whole job.\n2) 55 Trafalgar St, Annandale NSW 2038: spice rack and door.\n3) ${'Adjust doors. '.repeat(30)}`;
    const mon = nextMon();
    const r = await req('POST', `/rework/${rw.id}/edit`, 'Christine', {
      back: `/jobs/${job.id}#rw-${rw.id}`, cause: 'install', note: long,
      [`t_${fac.id}`]: '1', [`t_${fac.id}_label`]: 'Cut new panel', [`t_${fac.id}_owner`]: 'Phil', [`t_${fac.id}_area`]: 'factory', [`t_${fac.id}_hours`]: '4', [`t_${fac.id}_start`]: mon, [`t_${fac.id}_end`]: '',
      [`t_${ins.id}`]: '1', [`t_${ins.id}_label`]: 'Fit panel', [`t_${ins.id}_owner`]: 'Muhammad', [`t_${ins.id}_area`]: 'install', [`t_${ins.id}_hours`]: '2', [`t_${ins.id}_start`]: addDays(mon, 1), [`t_${ins.id}_end`]: '',
    });
    expect(r.location).toBe(`/jobs/${job.id}#rw-${rw.id}`);
    expect(r.flash).toBe('Rework saved.');
    const saved = await one('select note from rework where id = $1', [rw.id]);
    expect(saved.note.length).toBeGreaterThan(200);
    expect(saved.note.length).toBeLessThanOrEqual(1000);
    expect(saved.note).toContain('2) Annandale: spice rack');
    expect(saved.note).not.toContain('Trafalgar');
    expect((await pool.query('select label, owner, start_date, confirmed from steps where rework_id = $1 order by sort', [rw.id])).rows).toEqual([
      { label: 'Cut new panel', owner: 'Phil', start_date: mon, confirmed: true },
      { label: 'Fit panel', owner: 'Muhammad', start_date: addDays(mon, 1), confirmed: true },
    ]);
    // Install before the factory work: it saves, with a warning that names the clash.
    const clash = await req('POST', `/rework/${rw.id}/edit`, 'Christine', {
      back: `/jobs/${job.id}#rw-${rw.id}`, cause: 'install', note: 'Panel short',
      [`t_${ins.id}`]: '1', [`t_${ins.id}_label`]: 'Fit panel', [`t_${ins.id}_owner`]: 'Muhammad', [`t_${ins.id}_area`]: 'install', [`t_${ins.id}_hours`]: '2', [`t_${ins.id}_start`]: addDays(mon, -3), [`t_${ins.id}_end`]: '',
    });
    expect(clash.flash?.startsWith('~')).toBe(true);
    expect(JSON.parse(clash.flash!.slice(1)).text).toMatch(/Rework saved, with a clash: Fit panel starts before Cut new panel allows/);
    expect((await one('select start_date from steps where id = $1', [ins.id])).start_date).toBe(addDays(mon, -3));
    // Doers can't edit it.
    expect((await req('POST', `/rework/${rw.id}/edit`, 'Phil', { cause: 'install', note: 'x' })).status).toBe(403);
  });

  it('3: the Reschedule screen goes back to the rework it was opened from', async () => {
    const rw = await one(`select r.id, r.job_id from rework r where note = 'Panel short'`);
    const fac = await one(`select id, start_date from steps where rework_id = $1 and rework_area = 'factory'`, [rw.id]);
    const screen = await req('GET', `/jobs/${rw.job_id}/reschedule?step=${fac.id}`, 'Christine');
    expect(screen.text).toContain(`name="back" value="/jobs/${rw.job_id}#rw-${rw.id}"`);
    const saved = await req('POST', `/jobs/${rw.job_id}/reschedule`, 'Christine', { step: String(fac.id), mode: 'only', [`start_${fac.id}`]: addDays(fac.start_date, 1), back: `/jobs/${rw.job_id}#rw-${rw.id}`, override: '1' });
    expect(saved.location).toBe(`/jobs/${rw.job_id}#rw-${rw.id}`);
  });

  it('4: points Doers at a flag, and offers "Rework needed" as a kind of flag', async () => {
    const job = await one(`select id from jobs where client_name = 'Callum Wilson'`);
    const t = await one(`select label, active from issue_types where key = 'rework_needed'`);
    expect(t).toEqual({ label: 'Rework needed', active: true });
    const doer = await req('GET', `/jobs/${job.id}`, 'Phil');
    expect(doer.text).toContain('Rework is raised by George or Christine');
    expect(doer.text).toContain('<option value="rework_needed">Rework needed');
    expect((await req('GET', '/rework', 'Phil')).text).not.toContain('<h2>Raise rework</h2>');
    expect((await req('GET', '/rework', 'Christine')).text).toContain('<h2>Raise rework</h2>');
  });

  it('5: photo boxes open the library as well as the camera', async () => {
    const job = await one(`select id from jobs where client_name = 'Callum Wilson'`);
    for (const who of ['Phil', 'Christine']) expect((await req('GET', `/jobs/${job.id}`, who)).text).not.toContain('capture=');
  });

  it('6 and 7: who does a standard step changes on this job only; tasks delete from the Steps list', async () => {
    const [a, b] = (await pool.query(`select id from jobs where client_name in ('Callum Wilson', 'Jenny Vassiniotis') order by client_name`)).rows;
    const stepOf = async (jobId: number) => one(`select id, owner from steps where job_id = $1 and kind = 'install' and label = ''`, [jobId]);
    const sa = await stepOf(a.id), sb = await stepOf(b.id);
    const page = await req('GET', `/jobs/${a.id}`, 'Christine');
    expect(page.text).toContain('Who, on this job only');
    expect(page.text).toContain('<datalist id="who-steps">');
    expect(page.text).toMatch(/<datalist id="who-steps">.*<option value="Phil"><\/option>.*<option value="Installer"><\/option>/s);
    const r = await req('POST', `/steps/${sa.id}/edit`, 'Christine', { owner: 'Sione', back: `/jobs/${a.id}#s-${sa.id}` });
    expect(r.location).toBe(`/jobs/${a.id}#s-${sa.id}`);
    expect((await stepOf(a.id)).owner).toBe('Sione');
    expect((await stepOf(b.id)).owner).toBe(sb.owner);
    expect((await one('select label from steps where id = $1', [sa.id])).label).toBe('');
    expect((await req('POST', `/steps/${sa.id}/edit`, 'Phil', { owner: 'Phil' })).status).toBe(403);
    // A task: Edit and Delete sit on its row in the Steps list too.
    await req('POST', `/jobs/${a.id}/tasks`, 'Christine', { label: 'Fit end panel', area: 'install', start: nextMon() });
    const task = await one(`select id from steps where job_id = $1 and label = 'Fit end panel'`, [a.id]);
    const steps = (await req('GET', `/jobs/${a.id}`, 'Christine')).text;
    const row = steps.slice(steps.indexOf(`id="s-${task.id}"`), steps.indexOf(`id="s-${task.id}"`) + 4000);
    expect(row).toContain(`action="/steps/${task.id}/delete"`);
    expect((await req('POST', `/steps/${task.id}/delete`, 'Phil', {})).status).toBe(403);
    await req('POST', `/steps/${task.id}/delete`, 'Christine', { back: `/jobs/${a.id}#steps` });
    expect(await one('select 1 from steps where id = $1', [task.id])).toBeUndefined();
  });

  it('6: a standard step can be marked not needed on this job, n/a on the Pipeline, and put back', async () => {
    const job = await one(`select id from jobs where client_name = 'Jenny Vassiniotis'`);
    const cd = await one(`select id from steps where job_id = $1 and kind = 'contract_drafting'`, [job.id]);
    expect((await req('POST', `/steps/${cd.id}/not-needed`, 'Phil', { not_needed: '1' })).status).toBe(403);
    const { withPerson: asPerson } = await import('../src/db/pool.js');
    await expect(asPerson(ids.Phil, (db) => db.query('update steps set not_needed = true, start_date = null, end_date = null where id = $1', [cd.id]))).rejects.toThrow(/Doers/);
    await req('POST', `/steps/${cd.id}/not-needed`, 'Christine', { not_needed: '1', back: `/jobs/${job.id}#steps` });
    expect(await one('select not_needed, start_date, confirmed from steps where id = $1', [cd.id])).toEqual({ not_needed: true, start_date: null, confirmed: false });
    const page = (await req('GET', `/jobs/${job.id}`, 'Christine')).text;
    expect(page).not.toContain(`id="s-${cd.id}"`);
    expect(page).toMatch(/Not needed on this job: <span>Drafting for contract/);
    // The step set is kept as it is: saving details doesn't add it back.
    const { syncStepSet } = await import('../src/db/queries.js');
    await withSystem((db) => syncStepSet(db, job.id));
    expect((await one(`select count(*)::int as n from steps where job_id = $1 and kind = 'contract_drafting'`, [job.id])).n).toBe(1);
    await req('POST', `/steps/${cd.id}/not-needed`, 'Christine', { not_needed: '0' });
    expect((await one('select not_needed from steps where id = $1', [cd.id])).not_needed).toBe(false);
    expect((await req('GET', `/jobs/${job.id}`, 'Christine')).text).toContain(`id="s-${cd.id}"`);
  });

  it('8: the Pipeline is in job-number order, oldest first, with stage 2 by stage 1', async () => {
    const make = (n: string, c: string) => withSystem((db) => db.query(`insert into jobs (job_number, client_name) values ($1, $2) returning id`, [n, c]));
    await make('261028- STAGE 2', 'Callum Wilson STAGE 2');
    await make('2701XX', 'Placeholder number');
    const text = (await req('GET', '/pipeline', 'Christine')).text;
    const at = (s: string) => text.indexOf(s);
    const order = ['Callum Wilson</', 'Callum Wilson STAGE 2', 'Jenny Vassiniotis', 'Placeholder number'].map(at);
    expect(order.every((x) => x > 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    await withSystem((db) => db.query(`delete from jobs where client_name in ('Callum Wilson STAGE 2', 'Placeholder number')`));
  });

  it('9: closes a flag that a rework already covers, and sends a double-tapped flag once', async () => {
    const job = await one(`select id from jobs where client_name = 'Callum Wilson'`);
    const rw = await one(`select id from rework where note = 'Panel short'`);
    const send = () => fetch(base + '/issues', { method: 'POST', redirect: 'manual', headers: { Origin: base, Cookie: `hub_session=${tokens.Phil}` },
      body: (() => { const f = new FormData(); f.set('job_id', String(job.id)); f.set('type', 'rework_needed'); f.set('note', 'Side panel short\nShelf missing'); f.set('back', `/jobs/${job.id}#flags`); return f; })() });
    expect((await send()).status).toBe(302);
    const second = await send();
    expect(decodeURIComponent(second.headers.getSetCookie().find((c) => c.startsWith('hub_flash='))!)).toContain('already sent');
    const flags = (await pool.query(`select id, note from issues where job_id = $1 and type_key = 'rework_needed'`, [job.id])).rows;
    expect(flags.length).toBe(1);
    expect(flags[0].note).toBe('Side panel short\nShelf missing');
    const page = (await req('GET', `/jobs/${job.id}`, 'Christine')).text;
    expect(page).toContain(`action="/issues/${flags[0].id}/rework"`);
    expect((await req('POST', `/issues/${flags[0].id}/rework`, 'Phil', { rework_id: String(rw.id) })).status).toBe(403);
    const other = await one(`select id from rework where job_id <> $1 limit 1`, [job.id]);
    if (other) {
      await req('POST', `/issues/${flags[0].id}/rework`, 'Christine', { rework_id: String(other.id) });
      expect((await one('select status from issues where id = $1', [flags[0].id])).status).toBe('open');
    }
    await req('POST', `/issues/${flags[0].id}/rework`, 'Christine', { rework_id: String(rw.id), back: `/jobs/${job.id}#flags` });
    expect(await one('select status, rework_id, close_note from issues where id = $1', [flags[0].id])).toEqual({ status: 'fixed', rework_id: rw.id, close_note: 'Already in a rework' });
  });

  it('offers Mark complete once every step is done and no rework is open', async () => {
    const job = await one(`select id from jobs where client_name = 'Sarah Bisset'`);
    expect((await req('GET', `/jobs/${job.id}`, 'Christine')).text).not.toContain('action="/jobs/' + job.id + '/complete"');
    await withSystem((db) => db.query(`update steps set done_at = now() where job_id = $1 and kind <> 'rework'`, [job.id]));
    expect((await req('GET', `/jobs/${job.id}`, 'Christine')).text).toContain(`action="/jobs/${job.id}/complete"`);
    expect((await req('POST', `/jobs/${job.id}/complete`, 'Phil', {})).status).toBe(403);
    await req('POST', `/jobs/${job.id}/complete`, 'Christine', {});
    expect((await one('select status from jobs where id = $1', [job.id])).status).toBe('complete');
  });
});

describe('round five (George, 2 Dec 2026)', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const multipart = (fields: Record<string, string>, photos = 0) => {
    const boundary = 'hubfive';
    const part = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const parts = [Buffer.from(Object.entries(fields).map(([k, v]) => part(k, v)).join(''))];
    for (let i = 0; i < photos; i++) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="p${i}.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
  };
  const post = async (path: string, who: string, m: { body: Buffer; type: string }, extra: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens[who]}`, 'Content-Type': m.type, ...extra }, body: m.body, redirect: 'manual' });
  const liveJob = async () => (await one(`select id from jobs where status = 'live' order by id limit 1`)).id as number;

  describe('who opens what', () => {
    const visits = async (who: string) => (await pool.query('select screen, job_id, file_id, device, via from visits where person_id = $1 order by id', [ids[who]])).rows;
    const settle = () => new Promise((r) => setTimeout(r, 150));

    it('records each screen opened: who, which job, phone or computer, and how they got there', async () => {
      await withSystem((db) => db.query('delete from visits'));
      const job = await liveJob();
      await req('GET', '/board', 'Angela');
      await fetch(`${base}/jobs/${job}`, { headers: { Cookie: `hub_session=${tokens.Angela}`, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' } });
      await req('GET', `/me?job=${job}&via=qr`, 'Angela');
      await req('GET', '/attention?via=wa', 'Angela');
      // Not screens: a redirect, a photo, a page fetched by hub.js to refresh after a save, a form post.
      await req('GET', '/jobs/last', 'Angela');
      await fetch(`${base}/board`, { headers: { Cookie: `hub_session=${tokens.Angela}`, 'X-Hub-Live': '1' } });
      await req('POST', '/steps/1/done', 'Angela', { done: '1' });
      await settle();
      expect(await visits('Angela')).toEqual([
        { screen: 'Board', job_id: null, file_id: null, device: 'computer', via: 'direct' },
        { screen: 'One job', job_id: job, file_id: null, device: 'phone', via: 'direct' },
        { screen: 'Job from the sheet', job_id: job, file_id: null, device: 'computer', via: 'qr' },
        { screen: 'Attention', job_id: null, file_id: null, device: 'computer', via: 'whatsapp' },
      ]);
      // Nobody but the system writes visits.
      await expect(withPerson(ids.George, (db) => db.query('delete from visits'))).rejects.toThrow();
    });

    it('a plan opened is recorded against the file, and the job says who has and has not opened it', async () => {
      const job = await liveJob();
      const boundary = 'hubfile';
      const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nproduction_plans\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="plans.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4 test\r\n--${boundary}--\r\n`)]);
      await fetch(`${base}/jobs/${job}/files`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Christine}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body, redirect: 'manual' });
      const f = await one(`select id from job_files where job_id = $1 and kind = 'production_plans' order by version desc limit 1`, [job]);
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toContain('Nobody has opened it yet.');
      await req('GET', `/jobs/${job}/files/${f.id}`, 'Phil');
      await settle();
      expect((await visits('Phil')).at(-1)).toMatchObject({ screen: 'File', job_id: job, file_id: f.id });
      const page = (await req('GET', `/jobs/${job}`, 'Christine')).text;
      expect(page).toMatch(/Opened by Phil \w{3} \d\d \w{3} \d\d:\d\d/);
      // Doers and Viewers aren't shown who opened what.
      expect((await req('GET', `/jobs/${job}`, 'Phil')).text).not.toContain('Opened by Phil');
    });

    it('a flag shows the office whether the person responsible has seen it, and whether the answer was seen', async () => {
      const job = await liveJob();
      await withSystem((db) => db.query(`update issue_types set responsible = $1 where key = 'site_not_ready'`, [ids.Gus]));
      await req('POST', '/issues', 'Phil', { job_id: String(job), type: 'site_not_ready', note: 'Floor not laid, seen-by test' });
      const i = await one(`select id from issues where note = 'Floor not laid, seen-by test'`);
      expect((await req('GET', '/attention', 'Christine')).text).toContain('Not seen by Gus yet.');
      await req('GET', '/me', 'Gus');
      await settle();
      expect((await req('GET', '/attention', 'Christine')).text).toMatch(/Seen by Gus \w{3} \d\d \w{3}/);
      expect((await req('GET', '/me', 'Gus')).text).not.toContain('Seen by Gus');
      await req('POST', `/issues/${i.id}/status`, 'Gus', { status: 'fixed', note: 'Booked the floor' });
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toContain("Phil hasn't seen the answer yet.");
      await req('GET', `/jobs/${job}`, 'Phil');
      await settle();
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toMatch(/Phil saw the answer \w{3} \d\d/);
    });

    it('Usage is for owners only, and nobody else is told it exists', async () => {
      const page = await req('GET', '/usage', 'George');
      expect(page.status).toBe(200);
      for (const t of ['Angela', 'Phil', 'Not opened by anyone', 'Scanned a QR code', 'From a WhatsApp link', 'On a phone']) expect(page.text).toContain(t);
      expect((await req('GET', '/usage?days=28', 'Gus')).status).toBe(200);
      for (const who of ['Christine', 'Phil', 'Angela']) {
        expect((await req('GET', '/usage', who)).status).toBe(404);
        expect((await req('GET', '/more', who)).text).not.toContain('/usage');
      }
      expect((await req('GET', '/more', 'George')).text).toContain('/usage');
      const { loadUsage } = await import('../src/db/usage.js');
      const u = await loadUsage(todaySydney());
      const angela = u.people.find((p) => p.name === 'Angela')!;
      expect(angela.days.at(-1)).toBeGreaterThanOrEqual(4);
      expect(angela.visits).toBe(1);
      expect(angela.minutes).toBeGreaterThanOrEqual(1);
      expect(angela.top[0].n).toBeGreaterThanOrEqual(1);
      expect(u.screens.find((s) => s.screen === 'Load')!.opens).toBe(0);
    });

    it('the Monday usage email goes to the owners only; detail older than twelve months becomes weekly totals', async () => {
      const { usageNudges } = await import('../src/web/nudges.js');
      const { purgeVisits } = await import('../src/web/visits.js');
      const mon = addDays(mondayOf(todaySydney()), 7);
      const out = await usageNudges(mon);
      expect(out.map((n) => n.to.name).sort()).toEqual(['George', 'Gus']);
      expect(out[0].lines.some((l) => l.startsWith('Phil: in on 1 of 7 days'))).toBe(true);
      expect(out[0].lines.some((l) => l.startsWith('Angela'))).toBe(false); // Viewers aren't listed
      await withSystem((db) => db.query(`insert into visits (person_id, at, screen, path) values ($1, now() - interval '13 months', 'Board', '/board'), ($1, now() - interval '13 months', 'Board', '/board')`, [ids.Phil]));
      expect(await purgeVisits()).toBe(2);
      expect(await one('select opens, days from visit_weeks where person_id = $1', [ids.Phil])).toEqual({ opens: 2, days: 1 });
    });

    it('a sign-in that is used renews itself; a link preview never opens an installer link', async () => {
      const hash = crypto.createHash('sha256').update(tokens.Angela).digest('hex');
      await withSystem((db) => db.query(`update sessions set expires_at = now() + interval '10 days' where token_hash = $1`, [hash]));
      const r = await fetch(`${base}/more`, { headers: { Cookie: `hub_session=${tokens.Angela}` } });
      expect(r.headers.get('set-cookie') ?? '').toContain('hub_session=');
      expect((await one(`select expires_at > now() + interval '80 days' as ok from sessions where token_hash = $1`, [hash])).ok).toBe(true);
      const again = await fetch(`${base}/more`, { headers: { Cookie: `hub_session=${tokens.Angela}` } });
      expect(again.headers.get('set-cookie') ?? '').not.toContain('hub_session=');
      const job = await liveJob();
      await req('POST', `/jobs/${job}/site-links`, 'George', { name: 'Preview Test Installer' });
      const l = await one(`select l.id, l.token from site_links l join people p on p.id = l.person_id where p.name = 'Preview Test Installer'`);
      const before = (await one('select count(*)::int as n from sessions')).n;
      const bot = await fetch(`${base}/site/go/${l.token}`, { headers: { 'User-Agent': 'WhatsApp/2.23.20.0' }, redirect: 'manual' });
      expect(bot.status).toBe(200);
      expect((await one('select count(*)::int as n from sessions')).n).toBe(before);
      expect((await one('select last_used_at from site_links where id = $1', [l.id])).last_used_at).toBeNull();
    });
  });

  describe('My sites, the office tick and what became of a flag', () => {
    let kelvin = 0; let job = 0; let measure = 0; let install = 0;
    it('a site manager lands on My sites: a card per job with Photos, Problem and Finished', async () => {
      await withSystem(async (db) => {
        kelvin = (await db.query(`insert into people (name, email, role, areas) values ('Kelvin', 'kelvin@test.au', 'doer', '{install,measure}') returning id`)).rows[0].id;
        await db.query(`insert into sessions (token_hash, person_id, expires_at) values ($1, $2, now() + interval '80 days')`, [crypto.createHash('sha256').update('kelvin-token').digest('hex'), kelvin]);
        tokens.Kelvin = 'kelvin-token'; ids.Kelvin = kelvin;
        job = (await db.query(`select j.id from jobs j where j.status = 'live' and (select count(*) from steps s where s.job_id = j.id and s.kind in ('check_measure', 'install') and s.label = '' and not s.not_needed) = 2 order by j.id desc limit 1`)).rows[0].id;
        measure = (await db.query(`update steps set done_at = null, start_date = $2, end_date = null, owner = 'Gus' where job_id = $1 and kind = 'check_measure' and label = '' returning id`, [job, todaySydney()])).rows[0].id;
        install = (await db.query(`update steps set done_at = null, gaps_adjusted = null, site_clean = null, start_date = $2, end_date = null, owner = 'Installer' where job_id = $1 and kind = 'install' and label = '' returning id`, [job, addDays(todaySydney(), 30)])).rows[0].id;
      });
      expect((await req('GET', '/', 'Kelvin')).location).toBe('/sites');
      expect((await req('GET', '/', 'Phil')).location).toBe('/me');
      const page = (await req('GET', '/sites', 'Kelvin')).text;
      expect(page).toContain('<a href="/sites" aria-current="page">My sites</a>');
      expect(page).toContain(`id="j-${job}"`);
      for (const t of [`action="/jobs/${job}/site-log"`, '>Photos</summary>', '>Problem</summary>', '>Finished</summary>', `action="/steps/${measure}/done"`, 'Check measure done']) expect(page).toContain(t);
      // The install is a month away: not on the card yet.
      expect(page).not.toContain(`action="/steps/${install}/done"`);
      expect((await req('GET', '/more', 'Kelvin')).text).toContain('href="/me"');
    });

    it('Photos on a card go to the job\'s site log, and Finished ticks with an Undo', async () => {
      const r = await post(`/jobs/${job}/site-log`, 'Kelvin', multipart({ note: 'Walls out 10 mm at the fridge', back: `/sites#j-${job}` }, 3));
      expect(r.headers.get('location')).toBe(`/sites#j-${job}`);
      const l = await one(`select l.id, l.person_id, l.kind, (select count(*)::int from site_log_photos p where p.log_id = l.id) as photos from site_logs l where l.job_id = $1 order by l.id desc limit 1`, [job]);
      expect([l.person_id, l.kind, l.photos]).toEqual([kelvin, 'log', 3]);
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toContain('Walls out 10 mm at the fridge');
      expect(decodeURIComponent((await post(`/jobs/${job}/site-log`, 'Kelvin', multipart({ back: '/sites' }))).headers.get('set-cookie') ?? '')).toContain('Choose the photos first');
      expect((await post(`/jobs/${job}/site-log`, 'Angela', multipart({}, 1))).status).toBe(403);
      const done = await req('POST', `/steps/${measure}/done`, 'Kelvin', { done: '1', back: `/sites#j-${job}` });
      expect(done.location).toBe(`/sites#j-${job}`);
      expect((await one('select done_by from steps where id = $1', [measure])).done_by).toBe(kelvin);
      const after = await fetch(`${base}/sites`, { headers: { Cookie: `hub_session=kelvin-token; hub_undo=${measure}` } });
      expect(await after.text()).toContain('Ticked Check measure');
    });

    it('the office ticks an install without answering for the site; a site manager confirms it', async () => {
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toContain("Weren't on site? Leave both blank");
      expect((await req('GET', `/jobs/${job}`, 'Kelvin')).text).not.toContain("Weren't on site?");
      await post(`/steps/${install}/done`, 'Christine', multipart({ done: '1', back: `/jobs/${job}` }));
      expect(await one('select done_at is not null as done, gaps_adjusted, site_clean from steps where id = $1', [install])).toEqual({ done: true, gaps_adjusted: null, site_clean: null });
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toContain('Site manager to confirm gaps, clean and photos');
      const sites = (await req('GET', '/sites', 'Kelvin')).text;
      expect(sites).toContain('Installs to confirm');
      expect(sites).toContain(`action="/steps/${install}/confirm"`);
      expect(decodeURIComponent((await post(`/steps/${install}/confirm`, 'Kelvin', multipart({ gaps: '1', back: '/sites' }))).headers.get('set-cookie') ?? '')).toContain('Answer both');
      const ok = await post(`/steps/${install}/confirm`, 'Kelvin', multipart({ gaps: '1', clean: '0', back: '/sites' }, 2));
      expect(ok.headers.get('location')).toBe('/sites');
      expect(await one('select gaps_adjusted, site_clean, done_by, (select count(*)::int from step_photos p where p.step_id = steps.id) as photos from steps where id = $1', [install])).toEqual({ gaps_adjusted: true, site_clean: false, done_by: ids.Christine, photos: 2 });
      expect((await req('GET', '/sites', 'Kelvin')).text).not.toContain(`action="/steps/${install}/confirm"`);
      expect(decodeURIComponent((await post(`/steps/${install}/confirm`, 'Kelvin', multipart({ gaps: '1', clean: '1' }))).headers.get('set-cookie') ?? '')).toContain('already been confirmed');
    });

    it('whoever raised a flag sees what became of it, and the office can send it to WhatsApp', async () => {
      await req('POST', '/issues', 'Kelvin', { job_id: String(job), type: 'rework_needed', note: 'End panel scratched, answer test' });
      const i = await one(`select id from issues where note = 'End panel scratched, answer test'`);
      expect((await req('GET', '/sites', 'Kelvin')).text).toContain('No answer yet');
      const att = (await req('GET', '/attention', 'Christine')).text;
      expect(att).toContain('https://wa.me/?text=FLAG%3A%20Rework%20needed');
      expect(att).toContain(encodeURIComponent(`/jobs/${job}?via=wa#i-${i.id}`));
      expect((await req('GET', '/attention', 'Angela')).text).not.toContain('wa.me');
      // Christine raises the rework for it with a date, and closes the flag against it.
      const d = addDays(todaySydney(), 5);
      await req('POST', '/rework', 'Christine', { job_id: String(job), cause: 'install', note: 'Replace end panel', task_install: '1', hours_install: '2', start: d, flag_id: String(i.id), back: `/jobs/${job}` });
      const rw = await one(`select id from rework where job_id = $1 and note = 'Replace end panel'`, [job]);
      expect(rw).toBeDefined();
      if ((await one('select status from issues where id = $1', [i.id])).status !== 'fixed') await req('POST', `/issues/${i.id}/rework`, 'Christine', { rework_id: String(rw.id) });
      const sites = (await req('GET', '/sites', 'Kelvin')).text;
      expect(sites).toContain('Answered');
      expect(sites).toMatch(/Fix booked: [^<]+, \w{3} \d\d \w{3}/);
      const jobPage = (await req('GET', `/jobs/${job}`, 'Christine')).text;
      expect(jobPage).toContain('Tell Kelvin on WhatsApp');
      expect(jobPage).toContain(encodeURIComponent('Kelvin, your flag on'));
    });
  });

  describe('the office side: installer links, sites coming up, ready to close, catch-up', () => {
    let job = 0; let install = 0;
    it('naming the installer on Install cabinets makes their link; Send to WhatsApp notes it was sent', async () => {
      await withSystem(async (db) => {
        job = (await db.query(`select j.id from jobs j where j.status = 'live' and not exists (select 1 from site_links l where l.job_id = j.id)
          and exists (select 1 from steps s where s.job_id = j.id and s.kind = 'install' and s.label = '' and not s.not_needed) order by j.id limit 1`)).rows[0].id;
        install = (await db.query(`update steps set done_at = null, gaps_adjusted = null, site_clean = null, start_date = $2, end_date = null, owner = 'Installer' where job_id = $1 and kind = 'install' and label = '' returning id`, [job, addDays(todaySydney(), 1)])).rows[0].id;
        await db.query(`delete from job_files where job_id = $1`, [job]);
      });
      // A member of staff named on the step gets no link; nor does the stand-in word.
      await req('POST', `/steps/${install}/edit`, 'Christine', { owner: 'Gus' });
      await req('POST', `/steps/${install}/edit`, 'Christine', { owner: 'Installer' });
      expect((await one('select count(*)::int as n from site_links where job_id = $1', [job])).n).toBe(0);
      const r = await req('POST', `/steps/${install}/edit`, 'Christine', { owner: 'Dario Fitouts' });
      expect(r.flash).toContain('A site link is made for Dario Fitouts');
      await req('POST', `/steps/${install}/edit`, 'Christine', { owner: 'Dario Fitouts' });
      const l = await one(`select l.id, l.token, l.shared_at, p.link_only from site_links l join people p on p.id = l.person_id where l.job_id = $1`, [job]);
      expect([l.link_only, l.shared_at]).toEqual([true, null]);
      expect((await one('select count(*)::int as n from site_links where job_id = $1', [job])).n).toBe(1);
      expect((await req('POST', `/site-links/${l.id}/whatsapp`, 'Phil', {})).status).toBe(403);
      const wa = await req('POST', `/site-links/${l.id}/whatsapp`, 'Christine', {});
      expect(wa.location).toContain('https://wa.me/?text=Dario');
      expect(decodeURIComponent(wa.location!)).toContain(`/site/go/${l.token}?via=wa`);
      expect((await one('select shared_at from site_links where id = $1', [l.id])).shared_at).not.toBeNull();
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toContain(`action="/site-links/${l.id}/whatsapp"`);
    });

    it('Attention lists the sites coming up with what is missing, and counts them on the tab', async () => {
      const { siteWatch } = await import('../src/domain/sitewatch.js');
      const { loadWatchData } = await import('../src/db/usage.js');
      const { loadEverything, loadCalendar } = await import('../src/db/queries.js');
      const watchOf = async () => { const all = await loadEverything(); return siteWatch(all.jobs, all.steps, todaySydney(), await loadCalendar(), await loadWatchData()).find((w) => w.job.id === job)!; };
      expect((await watchOf()).warn).toEqual(['No production plans in the hub', "Dario hasn't opened the link"]);
      const att = (await req('GET', '/attention', 'Christine')).text;
      expect(att).toContain('Sites coming up');
      expect(att).toContain(`id="w-${job}"`);
      expect(att).toContain('sites to WhatsApp');
      // Plans go on; the installer opens the link, then the plans: the job is set.
      const boundary = 'hubplans';
      const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nproduction_plans\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="plans.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4 test\r\n--${boundary}--\r\n`);
      await fetch(`${base}/jobs/${job}/files`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Christine}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body, redirect: 'manual' });
      const l = await one('select token from site_links where job_id = $1', [job]);
      const go = await fetch(`${base}/site/go/${l.token}?via=wa`, { redirect: 'manual' });
      expect(go.headers.get('location')).toBe('/site?via=wa');
      const cookie = (go.headers.get('set-cookie') ?? '').split(';')[0];
      await fetch(`${base}/site?via=wa`, { headers: { Cookie: cookie } });
      await new Promise((r) => setTimeout(r, 150));
      expect((await watchOf()).warn).toEqual(["Dario hasn't opened the plans (v1)"]);
      expect((await one(`select via from visits where screen = 'Site page' order by id desc limit 1`)).via).toBe('whatsapp');
      const f = await one(`select id from job_files where job_id = $1`, [job]);
      await fetch(`${base}/jobs/${job}/files/${f.id}`, { headers: { Cookie: cookie } });
      await new Promise((r) => setTimeout(r, 150));
      expect((await watchOf()).warn).toEqual([]);
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toMatch(/Opened by Dario \w{3} \d\d/);
    });

    it('lists rework with every item ticked and jobs with every step done, to close in one go', async () => {
      const rwJob = await liveJob();
      await req('POST', '/rework', 'Christine', { job_id: String(rwJob), cause: 'factory', note: 'Ready to close test', task_factory: '1', hours_factory: '2', start: todaySydney() });
      const rw = await one(`select id from rework where note = 'Ready to close test'`);
      expect((await req('GET', '/attention', 'Christine')).text).not.toContain(`action="/rework/${rw.id}/close"`);
      await withSystem((db) => db.query('update steps set done_at = now() where rework_id = $1', [rw.id]));
      const att = (await req('GET', '/attention', 'Christine')).text;
      expect(att).toContain(`action="/rework/${rw.id}/close"`);
      expect((await req('GET', '/attention', 'Phil')).text).not.toContain(`action="/rework/${rw.id}/close"`);
      const closed = await req('POST', `/rework/${rw.id}/close`, 'Christine', { cause: 'factory', extra_hours: '0', extra_material_cost: '0', back: '/attention#tidy' });
      expect(closed.location).toBe('/attention#tidy');
      expect((await one('select closed_on from rework where id = $1', [rw.id])).closed_on).toBe(todaySydney());
      const done = (await one(`select id from jobs where status = 'live' order by id desc limit 1`)).id;
      await withSystem(async (db) => { await db.query(`update steps set done_at = now() where job_id = $1`, [done]); await db.query(`update rework set closed_on = current_date where job_id = $1 and closed_on is null`, [done]); });
      expect((await req('GET', '/attention', 'Christine')).text).toContain(`action="/jobs/${done}/complete"`);
      expect((await req('POST', `/jobs/${done}/complete`, 'Christine', { back: '/attention#tidy' })).location).toBe('/attention#tidy');
    });

    it('catch-up ticks a batch in one save; an install ticked there waits for the site manager', async () => {
      const cu = await liveJob();
      const steps = await withSystem(async (db) => (await db.query(`update steps set done_at = null, gaps_adjusted = null, site_clean = null, start_date = $2, end_date = null where job_id = $1 and kind in ('check_measure', 'install', 'factory') and label = '' returning id, kind`, [cu, addDays(todaySydney(), -1)])).rows);
      const page = (await req('GET', '/catch-up', 'Christine')).text;
      for (const st of steps) expect(page).toContain(`name="s" value="${st.id}"`);
      expect((await req('GET', '/catch-up', 'Phil')).status).toBe(403);
      const two = steps.filter((x) => x.kind !== 'factory');
      const r = await fetch(`${base}/catch-up`, { method: 'POST', headers: { Origin: base, Cookie: `hub_session=${tokens.Christine}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: two.map((x) => `s=${x.id}`).join('&'), redirect: 'manual' });
      expect(r.headers.get('location')).toBe('/catch-up');
      expect(decodeURIComponent(r.headers.get('set-cookie') ?? '')).toContain('2 steps ticked. The install goes to the site manager to confirm');
      const rows = (await pool.query('select kind, done_at is not null as done, done_by from steps where id = any($1) order by kind', [steps.map((x) => x.id)])).rows;
      expect(rows).toEqual([{ kind: 'check_measure', done: true, done_by: ids.Christine }, { kind: 'factory', done: false, done_by: null }, { kind: 'install', done: true, done_by: ids.Christine }]);
      expect((await req('GET', '/sites', 'Kelvin')).text).toContain(`action="/steps/${two.find((x) => x.kind === 'install')!.id}/confirm"`);
      expect((await req('POST', '/catch-up', 'Christine', {})).flash).toContain('Tick at least one step first');
    });
  });

  describe('stock ticks the materials steps', () => {
    it('Materials ordered once every line is placed, Materials in once everything is on hand; never before', async () => {
      const job = (await one(`select j.id from jobs j where j.status = 'live' and not exists (select 1 from job_materials m where m.job_id = j.id)
        and (select count(*) from steps s where s.job_id = j.id and s.kind in ('materials_ordered', 'materials_in') and s.label = '' and not s.not_needed) = 2 order by j.id desc limit 1`)).id;
      await withSystem((db) => db.query(`update steps set done_at = null where job_id = $1 and kind in ('materials_ordered', 'materials_in')`, [job]));
      const ticks = async () => (await pool.query(`select kind, done_at is not null as done, done_by from steps where job_id = $1 and kind in ('materials_ordered', 'materials_in') and label = '' order by kind`, [job])).rows;
      const item = await withSystem(async (db) => (await db.query(`insert into stock_items (code, name, kind, unit, supplier) values ('TICK-1', 'Tick test board', 'board', 'sheet', 'Test Supplier') returning id`)).rows[0].id);
      await withPerson(ids.Christine, (db) => db.query('insert into job_materials (job_id, item_id, qty) values ($1, $2, 4)', [job, item]));
      // Nothing in stock: sourcing lists an order. Nothing is ticked while the line is only listed.
      await req('POST', `/jobs/${job}/materials/source`, 'Christine', { hold: '1' });
      const o = await one(`select id, status, qty from orders where job_id = $1 and item_id = $2`, [job, item]);
      expect([o.status, Number(o.qty)]).toEqual(['listed', 4]);
      expect((await ticks()).map((t) => t.done)).toEqual([false, false]);
      const placed = await req('POST', `/stock/orders/${o.id}/ordered`, 'Christine', { expected: addDays(todaySydney(), 3) });
      expect(placed.flash).toContain('Materials ordered ticked on the job.');
      expect(await ticks()).toEqual([{ kind: 'materials_in', done: false, done_by: null }, { kind: 'materials_ordered', done: true, done_by: ids.Christine }]);
      // Half arrives: not in yet. The rest arrives: the factory's receive ticks Materials in.
      expect((await req('POST', `/stock/orders/${o.id}/received`, 'Phil', { qty: '2' })).flash).not.toContain('ticked');
      expect((await ticks())[0].done).toBe(false);
      expect((await req('POST', `/stock/orders/${o.id}/received`, 'Phil', { qty: '2' })).flash).toContain('Materials in ticked on the job.');
      expect((await ticks())[0]).toEqual({ kind: 'materials_in', done: true, done_by: ids.Phil });
    });
  });

  describe('Materials ordered as a checklist (George, 3 Dec 2026)', () => {
    let job = 0; let step = 0;
    const state = async () => ({
      parts: Object.fromEntries((await pool.query('select part, state from order_checks where job_id = $1', [job])).rows.map((r) => [r.part, r.state])),
      done: (await one('select done_at is not null as done, done_by from steps where id = $1', [step])),
    });
    it('each order is ticked or marked N/A, and the step ticks itself when all six are settled', async () => {
      await withSystem(async (db) => {
        job = (await db.query(`select j.id from jobs j join steps s on s.job_id = j.id and s.kind = 'materials_ordered' and s.label = '' and not s.not_needed where j.status = 'live' order by j.id limit 1`)).rows[0].id;
        step = (await db.query(`update steps set done_at = null where job_id = $1 and kind = 'materials_ordered' and label = '' returning id`, [job])).rows[0].id;
        await db.query('delete from order_checks where job_id = $1', [job]);
      });
      const page = (await req('GET', `/jobs/${job}`, 'Christine')).text;
      for (const label of ['Board', 'Edge tape', 'Hinges', 'Runners', 'Handles', 'Special hardware']) expect(page).toContain(`<strong>${label}</strong>`);
      expect(page).toContain(`action="/jobs/${job}/order-parts"`);
      expect(page).toContain('0 of 6 settled');
      // Viewers see the list and can't change it.
      expect((await req('GET', `/jobs/${job}`, 'Angela')).text).not.toContain(`action="/jobs/${job}/order-parts"`);
      expect((await req('POST', `/jobs/${job}/order-parts`, 'Angela', { part: 'board', state: 'ordered' })).status).toBe(403);
      expect(page).toContain(`action="/jobs/${job}/order-parts/add"`);
      expect((await req('POST', `/jobs/${job}/order-parts`, 'Christine', { part: 'worktops', state: 'ordered' })).flash).toContain('Pick Ordered or N/A');
      for (const part of ['board', 'edge_tape', 'hinges', 'runners']) await req('POST', `/jobs/${job}/order-parts`, 'Christine', { part, state: 'ordered' });
      const five = await req('POST', `/jobs/${job}/order-parts`, 'Christine', { part: 'handles', state: 'na', back: `/jobs/${job}#s-${step}` });
      expect(five.location).toBe(`/jobs/${job}#s-${step}`);
      expect((await state()).done.done).toBe(false);
      expect((await req('GET', '/me', 'Christine')).text).toContain('5 of 6 ordered or N/A · still to order: Special hardware');
      const last = await req('POST', `/jobs/${job}/order-parts`, 'Christine', { part: 'special_hardware', state: 'na' });
      expect(last.flash).toBe('Special hardware: N/A on this job. Every order is settled, so Materials ordered is ticked.');
      expect(await state()).toEqual({ parts: { board: 'ordered', edge_tape: 'ordered', hinges: 'ordered', runners: 'ordered', handles: 'na', special_hardware: 'na' }, done: { done: true, done_by: ids.Christine } });
      const hist = (await req('GET', `/jobs/${job}`, 'Christine')).text;
      expect(hist).toContain('Materials ordered: Handles marked N/A');
      expect(hist).toContain('Materials ordered: Board ordered');
      expect(hist).toContain('6 of 6 settled');
    });

    it('undoing one order unticks the step; the step itself can\'t be unticked while every order is settled', async () => {
      const blocked = await req('POST', `/steps/${step}/done`, 'Christine', { done: '0', back: `/jobs/${job}` });
      expect(blocked.flash).toContain('Undo the one that is wrong under Materials ordered');
      expect((await state()).done.done).toBe(true);
      const undo = await req('POST', `/jobs/${job}/order-parts`, 'Christine', { part: 'hinges', state: 'todo' });
      expect(undo.flash).toBe('Hinges: back to still to order. Materials ordered is unticked.');
      const s = await state();
      expect([s.done.done, s.parts.hinges]).toEqual([false, undefined]);
      expect((await req('GET', `/jobs/${job}`, 'Christine')).text).toContain('Materials ordered: Hinges back to still to order');
    });

    it('only George and Christine tick an order or the step; ticking the step marks the open orders as ordered', async () => {
      // A Doer sees the list without buttons and can't tick an order, the step, or get past the database.
      const phil = (await req('GET', `/jobs/${job}`, 'Phil')).text;
      expect(phil).toContain('George or Christine tick each order');
      expect(phil).not.toContain(`action="/jobs/${job}/order-parts"`);
      expect(phil).not.toContain(`action="/steps/${step}/done"`);
      expect((await req('POST', `/jobs/${job}/order-parts`, 'Phil', { part: 'hinges', state: 'ordered' })).status).toBe(403);
      expect((await req('POST', `/steps/${step}/done`, 'Phil', { done: '1' })).flash).toContain('Only George or Christine tick Materials ordered');
      await expect(withPerson(ids.Phil, (db) => db.query(`insert into order_checks (job_id, part, state) values ($1, 'hinges', 'ordered')`, [job]))).rejects.toThrow(/Only George or Christine/);
      expect((await state()).done.done).toBe(false);
      await req('POST', `/steps/${step}/done`, 'George', { done: '1' });
      const s = await state();
      expect(s.done).toEqual({ done: true, done_by: ids.George });
      expect(s.parts).toEqual({ board: 'ordered', edge_tape: 'ordered', hinges: 'ordered', runners: 'ordered', handles: 'na', special_hardware: 'na' });
      // A step ticked with no orders on record (before the checklist) reads as everything ordered, and marking one N/A keeps the tick.
      const old = await withSystem(async (db) => {
        const o = (await db.query(`select s.id, s.job_id from steps s join jobs j on j.id = s.job_id where j.status = 'live' and s.kind = 'materials_ordered' and s.label = '' and not s.not_needed and s.job_id <> $1 limit 1`, [job])).rows[0];
        await db.query('update steps set done_at = now() where id = $1', [o.id]);
        await db.query('delete from order_checks where job_id = $1', [o.job_id]);
        return o;
      });
      expect((await req('GET', `/jobs/${old.job_id}`, 'Christine')).text).toContain('6 of 6 settled');
      await req('POST', `/jobs/${old.job_id}/order-parts`, 'Christine', { part: 'handles', state: 'na' });
      expect((await one('select done_at is not null as done from steps where id = $1', [old.id])).done).toBe(true);
      expect((await one(`select count(*)::int as n, count(*) filter (where state = 'na')::int as na from order_checks where job_id = $1`, [old.job_id]))).toEqual({ n: 6, na: 1 });
    });

    it('an extra order can be added to one job: it counts like the six, and can be removed while still open', async () => {
      // The step is ticked; a new order to place unticks it.
      const add = await req('POST', `/jobs/${job}/order-parts/add`, 'Christine', { label: '  Benchtop   brackets ' });
      expect(add.flash).toBe("Benchtop brackets added to this job's orders. Materials ordered is unticked.");
      const x = await one(`select id, state, label from order_checks where job_id = $1 and part = 'extra'`, [job]);
      expect([x.label, x.state]).toEqual(['Benchtop brackets', 'todo']);
      expect((await state()).done.done).toBe(false);
      const page = (await req('GET', `/jobs/${job}`, 'Christine')).text;
      expect(page).toContain('6 of 7 settled');
      expect(page).toContain('<strong>Benchtop brackets</strong>');
      expect(page).toContain(`action="/jobs/${job}/order-parts/${x.id}/remove"`);
      expect((await req('GET', '/me', 'Christine')).text).toContain('6 of 7 ordered or N/A · still to order: Benchtop brackets');
      // No doubles, none of the six again, and not by a Doer.
      expect((await req('POST', `/jobs/${job}/order-parts/add`, 'Christine', { label: 'benchtop brackets' })).flash).toContain('already on this job');
      expect((await req('POST', `/jobs/${job}/order-parts/add`, 'Christine', { label: 'Hinges' })).flash).toContain('one of the six');
      expect((await req('POST', `/jobs/${job}/order-parts/add`, 'Phil', { label: 'LED strip' })).status).toBe(403);
      // Ordered: the step ticks again. Undo, then remove it: with nothing open the step ticks itself.
      expect((await req('POST', `/jobs/${job}/order-parts`, 'Christine', { id: String(x.id), state: 'ordered' })).flash).toBe('Benchtop brackets: ordered. Every order is settled, so Materials ordered is ticked.');
      expect((await req('POST', `/jobs/${job}/order-parts`, 'Christine', { id: String(x.id), state: 'todo' })).flash).toBe('Benchtop brackets: back to still to order. Materials ordered is unticked.');
      expect((await req('POST', `/jobs/${job}/order-parts/${x.id}/remove`, 'Christine', {})).flash).toBe("Benchtop brackets taken off this job's orders. Every order is settled, so Materials ordered is ticked.");
      expect((await state()).done.done).toBe(true);
      const hist = (await req('GET', `/jobs/${job}`, 'Christine')).text;
      expect(hist).toContain("Materials ordered: Benchtop brackets added to this job&#39;s orders");
      expect(hist).toContain('6 of 6 settled');
      // An extra on another job is its own: the id from one job can't be used on another.
      const other = (await one(`select id from jobs where id <> $1 and status = 'live' limit 1`, [job])).id;
      await req('POST', `/jobs/${other}/order-parts/add`, 'George', { label: 'LED strip' });
      const y = await one(`select id from order_checks where job_id = $1 and part = 'extra'`, [other]);
      expect((await req('POST', `/jobs/${job}/order-parts`, 'Christine', { id: String(y.id), state: 'ordered' })).flash).toContain('That extra order has gone');
    });

    it('the strip on a job shows every section', async () => {
      const page = (await req('GET', `/jobs/${job}`, 'Christine')).text;
      for (const sec of ['steps', 'materials', 'files', 'flags', 'site', 'tasks', 'rework', 'details', 'history']) expect(page).toContain(`data-section="${sec}"`);
      const css = (await fetch(`${base}/static/hub.css`).then((r) => r.text())).split('\n').find((l) => l.startsWith('.jobnav {'))!;
      expect(css).toContain('flex-wrap: wrap');
      expect(css).not.toContain('overflow-x');
    });
  });

  describe('photos: twelve in one go, one at a time, more after', () => {
    it('a flag takes twelve photos in one send and refuses thirteen', async () => {
      const job = await liveJob();
      const r = await post('/issues', 'Phil', multipart({ job_id: String(job), type: 'damaged', note: 'Twelve photos of the damage' }, 12));
      expect(r.status).toBe(302);
      const i = await one(`select id from issues where note = 'Twelve photos of the damage'`);
      expect((await one('select count(*)::int as n from issue_photos where issue_id = $1', [i.id])).n).toBe(12);
      const over = await post('/issues', 'Phil', multipart({ job_id: String(job), type: 'damaged', note: 'Thirteen is too many', back: `/jobs/${job}` }, 13));
      expect(decodeURIComponent(over.headers.get('set-cookie') ?? '')).toContain('Up to 12 photos in one go');
      expect(await one(`select id from issues where note = 'Thirteen is too many'`)).toBeUndefined();
    });

    it('the page sends the form first, then each photo on its own to the address the hub names', async () => {
      const job = await liveJob();
      const r = await post('/issues', 'Phil', multipart({ job_id: String(job), type: 'damaged', note: 'Photos follow one at a time', photos_follow: '3' }));
      const i = await one(`select id from issues where note = 'Photos follow one at a time'`);
      expect(decodeURIComponent((r.headers.getSetCookie?.() ?? []).find((c) => c.startsWith('hub_photos_to=')) ?? '')).toContain(`hub_photos_to=/issues/${i.id}/photos`);
      for (let n = 0; n < 3; n++) expect((await post(`/issues/${i.id}/photos`, 'Phil', multipart({}, 1), { 'X-Hub-Photo': '1' })).status).toBe(204);
      expect((await one('select count(*)::int as n from issue_photos where issue_id = $1', [i.id])).n).toBe(3);
      // Someone else's flag: a Doer can't add to it; an Editor can; nobody once it's fixed. A plain form post gets the redirect.
      expect((await post(`/issues/${i.id}/photos`, 'Gus', multipart({}, 1), { 'X-Hub-Photo': '1' })).status).not.toBe(204);
      const plain = await post(`/issues/${i.id}/photos`, 'Christine', multipart({ back: `/jobs/${job}#flags` }, 2));
      expect([plain.status, plain.headers.get('location')]).toEqual([302, `/jobs/${job}#flags`]);
      expect((await one('select count(*)::int as n from issue_photos where issue_id = $1', [i.id])).n).toBe(5);
      const page = (await req('GET', `/jobs/${job}`, 'Phil')).text;
      expect(page).toContain(`data-photos-to="/issues/${i.id}/photos"`);
      expect(page).toContain('up to 12; you can add more after');
      await req('POST', `/issues/${i.id}/status`, 'Christine', { status: 'fixed' });
      expect((await post(`/issues/${i.id}/photos`, 'Phil', multipart({}, 1), { 'X-Hub-Photo': '1' })).status).not.toBe(204);
      // Forty is the most one flag holds.
      const big = await post('/issues', 'Phil', multipart({ job_id: String(job), type: 'damaged', note: 'Lots of photos' }, 12));
      expect(big.status).toBe(302);
      const b = await one(`select id from issues where note = 'Lots of photos'`);
      for (let n = 0; n < 2; n++) await post(`/issues/${b.id}/photos`, 'Phil', multipart({}, 12));
      expect((await one('select count(*)::int as n from issue_photos where issue_id = $1', [b.id])).n).toBe(36);
      await post(`/issues/${b.id}/photos`, 'Phil', multipart({}, 5));
      expect((await one('select count(*)::int as n from issue_photos where issue_id = $1', [b.id])).n).toBe(36);
    });

    it('install photos can be added after the tick', async () => {
      const s = await one(`select s.id, s.job_id from steps s join jobs j on j.id = s.job_id where j.status = 'live' and s.kind = 'install' and s.label = '' and s.done_at is null order by s.id limit 1`);
      const r = await post(`/steps/${s.id}/done`, 'Phil', multipart({ done: '1', gaps: '1', clean: '1', photos_follow: '2' }));
      expect(decodeURIComponent((r.headers.getSetCookie?.() ?? []).join(' '))).toContain(`hub_photos_to=/steps/${s.id}/photos`);
      expect((await post(`/steps/${s.id}/photos`, 'Phil', multipart({}, 1), { 'X-Hub-Photo': '1' })).status).toBe(204);
      expect((await req('GET', `/jobs/${s.job_id}`, 'Phil')).text).toContain(`data-photos-to="/steps/${s.id}/photos"`);
      const other = await one(`select id from steps where kind = 'factory' and label = '' limit 1`);
      expect((await post(`/steps/${other.id}/photos`, 'Phil', multipart({}, 1), { 'X-Hub-Photo': '1' })).status).not.toBe(204);
      await req('POST', `/steps/${s.id}/done`, 'Christine', { done: '0' });
    });
  });
});

