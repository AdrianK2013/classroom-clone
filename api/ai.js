// AI proxy: the Anthropic API key stays here on the server and is never sent to the browser.
// Every request must carry the secret code (AI_PASSCODE); wrong codes are slowed down and locked out.
import crypto from 'node:crypto';

const fails = new Map(); // ip -> { n, until }
const MODEL = /^claude-[a-z0-9.-]+$/;
const same = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest()
);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const key = process.env.ANTHROPIC_API_KEY, code = process.env.AI_PASSCODE;
  if (req.method === 'GET') return res.status(200).json({ proxy: !!(key && code) });
  if (req.method !== 'POST') return res.status(405).json({ error: { type: 'method', message: 'POST only' } });
  if (!key || !code) return res.status(503).json({ error: { type: 'not_configured', message: 'the AI server is not set up yet' } });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return res.status(429).json({ error: { type: 'locked', message: 'too many wrong codes — try again later' } });
  if (!same(req.headers['x-ai-code'] || '', code)) {
    f.n += 1;
    if (f.n >= 5) f.until = Date.now() + Math.min(3600e3, 60e3 * 2 ** (f.n - 5));
    fails.set(ip, f);
    await new Promise(r => setTimeout(r, 800));
    return res.status(401).json({ error: { type: 'bad_code', message: 'wrong secret code' } });
  }
  fails.delete(ip);

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); }
  catch { return res.status(400).json({ error: { type: 'bad_json', message: 'bad request' } }); }
  if (!MODEL.test(String(body.model || ''))) return res.status(400).json({ error: { type: 'bad_model', message: 'unknown model' } });
  body.max_tokens = Math.min(Number(body.max_tokens) || 4096, 32000);

  const up = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body)
  });
  res.status(up.status);
  res.setHeader('Content-Type', up.headers.get('content-type') || 'application/json');
  if (!up.body) return res.end(await up.text());
  for await (const chunk of up.body) res.write(chunk);
  res.end();
}

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };
