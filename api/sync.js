// Stores each account's data for cross-device sync.
// The browser encrypts everything with the account key before sending it,
// so this function only ever sees scrambled data and a hashed account id.
import { put, get } from '@vercel/blob';
import crypto from 'node:crypto';
import { readToken } from '../lib/core.js';

const MAX_BYTES = 3_000_000;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const id = String((req.query && req.query.id) || '');
  if (!/^[a-f0-9]{64}$/.test(id)) return res.status(400).json({ error: 'bad_id' });
  const path = `sync/${id}.json`;

  // Banned: the site shows a ban screen.
  try {
    const b = await get(`ban/${id}.json`, { access: 'private', useCache: false });
    if (b && b.statusCode === 200) {
      const ban = JSON.parse(await new Response(b.stream).text());
      // permanent: nothing; temporary: they can still load their work (to see the ban screen) but not save changes
      if (ban.perm || (ban.until > Date.now() && req.method !== 'GET')) return res.status(403).json({ error: 'banned', perm: !!ban.perm, until: ban.until || 0 });
      // still loading their work while banned: tell the page, so the ban screen shows within one check (about 20 s)
      if (ban.until > Date.now()) { res.setHeader('x-ban-until', String(ban.until)); res.setHeader('Access-Control-Expose-Headers', 'x-ban-until'); }
    }
  } catch (e) { if (e && e.name !== 'BlobNotFoundError') return res.status(500).json({ error: 'server' }); }

  // Two-step verification: if it's on for this account, only devices that passed it get the data.
  try {
    const m = await get(`sync2fa/${id}.json`, { access: 'private', useCache: false });
    if (m && m.statusCode === 200) {
      const mark = JSON.parse(await new Response(m.stream).text());
      const t = readToken(req.headers['x-sync-token']);
      if (!t || t.s !== id || t.tv !== mark.tv) return res.status(401).json({ error: 'need_2fa' });
    }
  } catch (e) { if (e && e.name !== 'BlobNotFoundError') return res.status(500).json({ error: 'server' }); }

  try {
    if (req.method === 'GET') {
      const r = await get(path, { access: 'private', useCache: false });
      if (!r || r.statusCode !== 200) return res.status(404).json({ error: 'not_found' });
      const text = await new Response(r.stream).text();
      res.setHeader('Content-Type', 'application/json');
      return res.status(200).send(text);
    }

    if (req.method === 'PUT' || req.method === 'POST') {
      const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      if (raw.length > MAX_BYTES) return res.status(413).json({ error: 'too_big' });
      let body;
      try { body = JSON.parse(raw); } catch { return res.status(400).json({ error: 'bad_json' }); }
      if (typeof body.d !== 'string' || typeof body.iv !== 'string' || typeof body.t !== 'number') {
        return res.status(400).json({ error: 'bad_body' });
      }
      const existing = await get(path, { access: 'private', useCache: false }).catch(() => null);
      let old = null;
      if (existing && existing.statusCode === 200) {
        if (req.method === 'POST') return res.status(409).json({ error: 'exists' });
        try { old = JSON.parse(await new Response(existing.stream).text()); } catch { old = null; }
      }
      // Each copy is tagged with which key encrypted it. After a password change or reset, an old device
      // still holding the old key must not overwrite the new copy — it has to sign in again.
      if (old && old.k && body.k !== old.k) {
        const rk = String(req.headers['x-rekey'] || ''), rt = readToken(req.headers['x-rekey-token']);
        const okVer = /^[a-f0-9]{64}$/.test(rk) && crypto.createHash('sha256').update('k|' + rk).digest('hex') === old.k;
        const okTok = rt && rt.r && rt.s === id;
        if (!okVer && !okTok) return res.status(409).json({ error: 'stale_key' });
      }
      await put(path, JSON.stringify({ d: body.d, iv: body.iv, t: body.t, k: typeof body.k === 'string' ? body.k.slice(0, 64) : undefined }), {
        access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json',
      });
      return res.status(200).json({ ok: true, t: body.t });
    }

    res.setHeader('Allow', 'GET, PUT, POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (e) {
    if (e && e.name === 'BlobNotFoundError') return res.status(404).json({ error: 'not_found' });
    return res.status(500).json({ error: 'server' });
  }
}
