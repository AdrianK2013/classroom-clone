// Stores each account's data for cross-device sync.
// The browser encrypts everything with the account key before sending it,
// so this function only ever sees scrambled data and a hashed account id.
import { put, get } from '@vercel/blob';

const MAX_BYTES = 3_000_000;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const id = String((req.query && req.query.id) || '');
  if (!/^[a-f0-9]{64}$/.test(id)) return res.status(400).json({ error: 'bad_id' });
  const path = `sync/${id}.json`;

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
      if (req.method === 'POST') {
        const existing = await get(path, { access: 'private', useCache: false }).catch(() => null);
        if (existing && existing.statusCode === 200) return res.status(409).json({ error: 'exists' });
      }
      await put(path, JSON.stringify({ d: body.d, iv: body.iv, t: body.t }), {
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
