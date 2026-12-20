// Shared game data for the Booklet Games on QuickJoin: tower-defense save
// slots, custom question pools, and Doomspire run/meta, keyed by a
// 20-character code, exactly like the task app's lists (/api/lists).
// One code = one shared game dataset. The D1 table is created lazily on
// first use so no dashboard step is needed.
type GameSlot = { data: string; wave: number; gold: number; lives: number; when: string };
type DoomspireData = { run: string | null; meta: string | null };
type GameData = { tdSaves: (GameSlot | null)[]; pools: any[]; doomspire?: DoomspireData };
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
async function digest(s: string) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), x => x.toString(16).padStart(2, '0')).join('') }
function validQuestion(q: any): boolean {
  if (!q || typeof q !== 'object') return false;
  if (q.type === 'mc') return typeof q.q === 'string' && q.q.length > 0 && q.q.length <= 500 && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 6 && q.options.every((o: any) => typeof o === 'string' && o.length <= 200) && typeof q.answer === 'number' && q.answer >= 0 && q.answer < q.options.length;
  if (q.type === 'tf') return typeof q.q === 'string' && q.q.length > 0 && q.q.length <= 500 && typeof q.answer === 'boolean';
  if (q.type === 'match') return Array.isArray(q.pairs) && q.pairs.length >= 2 && q.pairs.length <= 10 && q.pairs.every((p: any) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && typeof p[1] === 'string' && p[0].length <= 200 && p[1].length <= 200);
  return false;
}
function validSlot(s: any): s is GameSlot {
  if (s === null) return true;
  if (!s || typeof s !== 'object') return false;
  if (typeof s.data !== 'string' || s.data.length > 50000) return false;
  try { JSON.parse(s.data); } catch { return false; }
  return typeof s.wave === 'number' && typeof s.gold === 'number' && typeof s.lives === 'number' && typeof s.when === 'string' && s.when.length <= 100;
}
function validPool(p: any): boolean {
  return p && typeof p === 'object' && typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 80 && typeof p.name === 'string' && p.name.trim().length > 0 && p.name.length <= 100 && Array.isArray(p.questions) && p.questions.length <= 200 && p.questions.every(validQuestion);
}
function validStoredJson(v: any): boolean {
  if (v === null) return true;
  if (typeof v !== 'string' || v.length > 150000) return false;
  try { const parsed = JSON.parse(v); return parsed !== null && typeof parsed === 'object'; } catch { return false; }
}
function validDoomspire(d: any): boolean {
  return d === undefined || (d && typeof d === 'object' && validStoredJson(d.run) && validStoredJson(d.meta));
}
function validData(d: any): d is GameData {
  return d && typeof d === 'object' && Array.isArray(d.tdSaves) && d.tdSaves.length <= 3 && d.tdSaves.every(validSlot) && Array.isArray(d.pools) && d.pools.length <= 50 && d.pools.every(validPool) && new Set(d.pools.map((p: any) => p.id)).size === d.pools.length && validDoomspire(d.doomspire);
}
export async function handleGameSaves(req: Request, db: D1Database): Promise<Response> {
  try {
    if (!db) return reply({ error: 'Shared game saves are temporarily unavailable.' }, 503);
    if (req.method !== 'GET' && req.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
    const origin = req.headers.get('origin'); if (origin && origin !== new URL(req.url).origin) return reply({ error: 'Request not allowed.' }, 403);
    if (req.method === 'POST' && !req.headers.get('content-type')?.includes('application/json')) return reply({ error: 'JSON required.' }, 415);
    let body: any = {}; if (req.method === 'POST') { const raw = await req.text(); if (raw.length > 800000) return reply({ error: 'Game data too large.' }, 413); try { body = JSON.parse(raw); } catch { return reply({ error: 'Invalid request.' }, 400); } }
    await db.prepare('CREATE TABLE IF NOT EXISTS game_saves (code_hash TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0)').run();
    const ip = req.headers.get('cf-connecting-ip') || 'local'; const now = Date.now(); const create = req.method === 'POST' && body.action === 'create';
    const window = create ? 86400000 : 60000; const bucket = await digest(`${ip}:${Math.floor(now / window)}:${create ? 'create' : 'access'}`);
    const quota = await db.prepare('INSERT INTO limits(bucket,count,expires) VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count').bind(bucket, now + window).first<{ count: number }>();
    if ((quota?.count || 0) > (create ? 20 : 180)) return reply({ error: 'Too many requests. Please try again later.' }, 429);
    if (create) {
      if (!validData(body.data)) return reply({ error: 'Invalid game data.' }, 400);
      for (let attempt = 0; attempt < 3; attempt++) {
        const bytes = crypto.getRandomValues(new Uint8Array(20)); const code = Array.from(bytes, x => alphabet[x % 32]).join(''); const hash = await digest(code);
        try {
          await db.prepare('INSERT INTO game_saves(code_hash,data,version) VALUES (?,?,0)').bind(hash, JSON.stringify(body.data)).run();
          await db.prepare('DELETE FROM limits WHERE expires < ?').bind(now).run();
          return reply({ code: code.match(/.{4}/g)!.join('-'), data: body.data, version: 0 }, 201);
        } catch { /* code collision: retry with a fresh code */ }
      }
      return reply({ error: 'Could not create a save code. Please try again.' }, 503);
    }
    const code = (req.headers.get('x-game-code') || '').toUpperCase().replace(/[\s-]/g, '');
    if (!/^[A-HJ-NP-Z2-9]{20}$/.test(code)) return reply({ error: 'Enter the complete 20-character save code.' }, 400);
    const hash = await digest(code);
    const row = await db.prepare('SELECT data,version FROM game_saves WHERE code_hash=?').bind(hash).first<{ data: string; version: number }>();
    if (!row) return reply({ error: 'No saved game found. Check the code and try again.' }, 404);
    if (req.method === 'GET') return reply({ data: JSON.parse(row.data), version: row.version });
    if (body.action !== 'save' || !validData(body.data) || typeof body.version !== 'number') return reply({ error: 'Invalid save.' }, 400);
    if (body.version !== row.version) return reply({ error: 'This save is out of date — a newer version exists.', data: JSON.parse(row.data), version: row.version }, 409);
    const result = await db.prepare('UPDATE game_saves SET data=?,version=version+1 WHERE code_hash=? AND version=?').bind(JSON.stringify(body.data), hash, row.version).run();
    if (result.meta.changes === 1) return reply({ data: body.data, version: row.version + 1 });
    return reply({ error: 'The save is busy. Please try your change again.' }, 409);
  } catch (e) { return reply({ error: 'Could not reach your saved game. Please try again.' }, 503); }
}

// Cloudflare Pages Function entrypoint: serves /api/game-saves with the D1 binding.
export async function onRequest(context: any) {
  return handleGameSaves(context.request, context.env.DB);
}
