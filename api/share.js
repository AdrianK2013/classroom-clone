// Shared chats: a read-only copy of one AI chat that anyone with the link can open.
//
//   GET  /api/share?id=…                      → { id, title, ai, at, msgs:[{ r:'u'|'a', t }] }   (anyone with the link)
//   POST { op:'make', title, ai, msgs, id? }  → { id }   signed-in accounts only; with id, updates your own link
//   POST { op:'del', id }                     → { ok }   the person who shared it, or the site owner
//   POST { op:'mine', id }                    → { mine } can this account stop sharing it?
//
// Storage: share/<id>.json = { id, eid, title, ai, msgs, at }, sharesby/<eid>.json = { l:[ids newest first], day, n }.
import crypto from 'node:crypto';
import { readJ, writeJ, delJ, authAcct, banInfo, banMsg, isOwnerId, rudeText, note, today, withStore } from '../lib/core.js';

const bad = (res, s, type, message) => res.status(s).json({ error: { type, message } });
const ID = /^[A-Za-z0-9]{16}$/;
const LIM = { msgs: 80, text: 24000, total: 240000, title: 80, ai: 40, perDay: 20, keep: 100 };
const GONE = 'This shared chat doesn’t exist or was removed.';

const newId = () => { let id = ''; while (id.length < 16) id += crypto.randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, ''); return id.slice(0, 16); };

// Only plain text goes in: who said it and what they said.
function clean(body) {
  const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, LIM.title) || 'Shared chat';
  const ai = String(body.ai || '').replace(/\s+/g, ' ').trim().slice(0, LIM.ai);
  const raw = Array.isArray(body.msgs) ? body.msgs : [];
  if (!raw.length) return { err: 'There’s nothing in this chat to share yet.' };
  if (raw.length > LIM.msgs) return { err: `That chat is too long to share (${LIM.msgs} messages at most).` };
  const msgs = []; let total = 0;
  for (const m of raw) {
    const r = m && m.r === 'a' ? 'a' : 'u', t = String((m && m.t) || '').slice(0, LIM.text).trim();
    if (!t) continue;
    total += t.length; if (total > LIM.total) return { err: 'That chat is too long to share.' };
    msgs.push({ r, t });
  }
  if (!msgs.length) return { err: 'There’s nothing in this chat to share yet.' };
  return { title, ai, msgs };
}

export default withStore(async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    let id = '';
    try { id = new URL(req.url || '', 'http://x').searchParams.get('id') || ''; } catch { /* bad address */ }
    if (!id && req.query) id = String(req.query.id || '');
    if (!ID.test(id)) return bad(res, 404, 'not_found', GONE);
    const s = await readJ(`share/${id}.json`);
    if (!s) return bad(res, 404, 'not_found', GONE);
    return res.status(200).json({ id, title: s.title, ai: s.ai || '', at: s.at, msgs: s.msgs });
  }
  if (req.method !== 'POST') return bad(res, 405, 'method', 'GET or POST only');

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); }
  catch { return bad(res, 400, 'bad_json', 'Something went wrong sending that. Try again.'); }
  const Au = await authAcct(req); if (Au.err) return bad(res, ...Au.err);
  const { t, acct } = Au, op = String(body.op || '');
  if (banInfo(acct)) return bad(res, 403, 'banned', banMsg(banInfo(acct)));
  const idxPath = `sharesby/${t.a}.json`;

  if (op === 'mine' || op === 'del') {
    const id = String(body.id || '');
    if (!ID.test(id)) return op === 'mine' ? res.status(200).json({ mine: false }) : res.status(200).json({ ok: true });
    const s = await readJ(`share/${id}.json`);
    const can = !!s && (s.eid === t.a || isOwnerId(t.a));
    if (op === 'mine') return res.status(200).json({ mine: can });
    if (!s) return res.status(200).json({ ok: true });
    if (!can) return bad(res, 403, 'not_yours', 'You can only stop sharing your own chats.');
    await delJ(`share/${id}.json`);
    const ix = await readJ(`sharesby/${s.eid}.json`);
    if (ix && Array.isArray(ix.l)) { ix.l = ix.l.filter(x => x !== id); await writeJ(`sharesby/${s.eid}.json`, ix); }
    return res.status(200).json({ ok: true });
  }

  if (op === 'make') {
    const c = clean(body); if (c.err) return bad(res, 400, 'bad_chat', c.err);
    // The same check as names and announcements, on what the student typed (the AI's answers are kept kind already).
    if (rudeText(c.title) || c.msgs.some(m => m.r === 'u' && rudeText(m.t)))
      return bad(res, 400, 'inappropriate', 'This chat can’t be shared because it has inappropriate words in it.');
    const idx = (await readJ(idxPath)) || { l: [], day: '', n: 0 };
    if (!Array.isArray(idx.l)) idx.l = [];
    if (idx.day !== today()) { idx.day = today(); idx.n = 0; }
    let id = String(body.id || ''), fresh = false;
    if (id) { const old = ID.test(id) ? await readJ(`share/${id}.json`) : null; if (!old || old.eid !== t.a) id = ''; }
    if (!id) {
      if ((idx.n || 0) >= LIM.perDay) return bad(res, 429, 'share_limit', 'You’ve shared a lot of chats today. Try again tomorrow.');
      id = newId(); fresh = true; idx.n = (idx.n || 0) + 1;
    }
    await writeJ(`share/${id}.json`, { id, eid: t.a, title: c.title, ai: c.ai, msgs: c.msgs, at: Date.now() });
    idx.l = [id, ...idx.l.filter(x => x !== id)];
    const old = idx.l.slice(LIM.keep); idx.l = idx.l.slice(0, LIM.keep);
    await writeJ(idxPath, idx);
    await Promise.all(old.map(x => delJ(`share/${x}.json`).catch(() => {})));
    if (fresh) await note('share', `A chat was shared: “${c.title}” — open it at /#share-${id}`);
    return res.status(200).json({ id });
  }

  return bad(res, 400, 'bad_op', 'Unknown request.');
});
