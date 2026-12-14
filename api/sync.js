// Stores each account's data for cross-device sync.
// The browser encrypts everything with the account key before sending it,
// so this function only ever sees scrambled data and a hashed account id.
import crypto from 'node:crypto';
import { readToken, readJ, readRaw, writeRaw, withStore } from '../lib/core.js';

const MAX_BYTES = 3_000_000;

export default withStore(async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const id = String((req.query && req.query.id) || '');
  if (!/^[a-f0-9]{64}$/.test(id)) return res.status(400).json({ error: 'bad_id' });
  const path = `sync/${id}.json`;

  // Banned: the site shows a ban screen.
  {
    const ban = await readJ(`ban/${id}.json`);
    if (ban) {
      // permanent: nothing; temporary: they can still load their work (to see the ban screen) but not save changes
      if (ban.perm || (ban.until > Date.now() && req.method !== 'GET')) return res.status(403).json({ error: 'banned', perm: !!ban.perm, until: ban.until || 0 });
      // still loading their work while banned: tell the page, so the ban screen shows within one check (about 20 s)
      if (ban.until > Date.now()) { res.setHeader('x-ban-until', String(ban.until)); res.setHeader('Access-Control-Expose-Headers', 'x-ban-until'); }
    }
  }

  // Two-step verification: if it's on for this account, only devices that passed it get the data.
  {
    const mark = await readJ(`sync2fa/${id}.json`);
    if (mark) {
      const t = readToken(req.headers['x-sync-token']);
      if (!t || t.s !== id || t.tv !== mark.tv) return res.status(401).json({ error: 'need_2fa' });
    }
  }

  try {
    if (req.method === 'GET') {
      const text = await readRaw(path);
      if (text == null) return res.status(404).json({ error: 'not_found' });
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
      const existing = await readRaw(path);
      let old = null;
      if (existing != null) {
        if (req.method === 'POST') return res.status(409).json({ error: 'exists' });
        try { old = JSON.parse(existing); } catch { old = null; }
      }
      // Each copy is tagged with which key encrypted it. After a password change or reset, an old device
      // still holding the old key must not overwrite the new copy — it has to sign in again.
      if (old && old.k && body.k !== old.k) {
        const rk = String(req.headers['x-rekey'] || ''), rt = readToken(req.headers['x-rekey-token']);
        const okVer = /^[a-f0-9]{64}$/.test(rk) && crypto.createHash('sha256').update('k|' + rk).digest('hex') === old.k;
        const okTok = rt && rt.r && rt.s === id;
        if (!okVer && !okTok) return res.status(409).json({ error: 'stale_key' });
      }
      await writeRaw(path, JSON.stringify({ d: body.d, iv: body.iv, t: body.t, k: typeof body.k === 'string' ? body.k.slice(0, 64) : undefined }));
      return res.status(200).json({ ok: true, t: body.t });
    }

    res.setHeader('Allow', 'GET, PUT, POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (e) {
    if (e && e.storeDown) throw e;               // 503 with the storage message
    return res.status(500).json({ error: 'server' });
  }
});
