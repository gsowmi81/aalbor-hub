// Adding photos to something already sent (George, 2 Dec 2026): a flag, a site log entry, an install.
// hub.js posts them one at a time (X-Hub-Photo) and gets a bare 204; a plain form post gets the usual redirect.
import type { Request, Response } from 'express';
import { pool, withPerson } from '../db/pool.js';
import { UserError } from '../db/edits.js';
import { MAX_PHOTOS_TOTAL, readMultipart } from './upload.js';

const TABLES = { issue_photos: 'issue_id', step_photos: 'step_id', site_log_photos: 'log_id' } as const;

export async function addPhotos(req: Request, res: Response, opts: { table: keyof typeof TABLES; id: number; personId: number; back: string; flash: (res: Response, msg: string) => void }): Promise<void> {
  const { fields, files } = await readMultipart(req);
  if (!files.length) throw new UserError('Choose a photo first.');
  const col = TABLES[opts.table];
  const have = (await pool.query(`select count(*)::int as n from ${opts.table} where ${col} = $1`, [opts.id])).rows[0].n as number;
  if (have + files.length > MAX_PHOTOS_TOTAL) throw new UserError(`${MAX_PHOTOS_TOTAL} photos is the most one of these can hold. ${have} are on it already.`);
  await withPerson(opts.personId, async (db) => {
    for (const f of files) await db.query(`insert into ${opts.table} (${col}, content_type, bytes, size) values ($1, $2, $3, $4)`, [opts.id, f.contentType, f.bytes, f.bytes.length]);
  });
  if (req.get('x-hub-photo')) { res.status(204).end(); return; }
  opts.flash(res, `${files.length} ${files.length === 1 ? 'photo' : 'photos'} added.`);
  const back = typeof fields.back === 'string' && fields.back.startsWith('/') && !fields.back.startsWith('//') && !fields.back.startsWith('/\\') ? fields.back : opts.back;
  res.redirect(back);
}
