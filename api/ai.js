// AI proxy: the Anthropic API key stays here on the server and is never sent to the browser.
//
// Two ways in:
//   1. The secret code (AI_PASSCODE) — full access. Wrong codes are slowed down and locked out.
//   2. Guest mode — no code, but heavily limited so strangers can't run up the bill:
//        • a cheap, small model with short answers and no web / code / file tools
//        • a per-visitor daily limit AND a hard daily limit for all guests together
//      Turn guests off by adding AI_GUEST=off in Vercel. Tune with AI_GUEST_PER_IP / AI_GUEST_DAILY.
import crypto from 'node:crypto';
import { put, get } from '@vercel/blob';

const fails = new Map(); // ip -> { n, until }
const MODEL = /^claude-[a-z0-9.-]+$/;
const GUEST_MODEL = 'claude-haiku-5-5';
const GUEST_MAX_TOKENS = 1024;
const GUEST_MAX_TURNS = 12;
const GUEST_MAX_CHARS = 24000;   // conversation text sent per guest message
const GUEST_MAX_SYSTEM = 30000;  // system prompt characters
const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
const same = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest()
);
const guestOn = () => String(process.env.AI_GUEST || '').toLowerCase() !== 'off';
const limits = () => ({ perIp: num(process.env.AI_GUEST_PER_IP, 15), daily: num(process.env.AI_GUEST_DAILY, 150) });

// Daily guest counters. Kept in Blob storage so every server copy shares them,
// plus a local copy so a burst of requests can't slip through between saves.
const mem = { day: '', total: 0, ips: {} };
async function useGuestTurn(ip) {
  const day = new Date().toISOString().slice(0, 10);
  const id = crypto.createHash('sha256').update('guest:' + ip).digest('hex').slice(0, 24);
  const path = `guest/${day}.json`;
  if (mem.day !== day) { mem.day = day; mem.total = 0; mem.ips = {}; }
  let d = { total: 0, ips: {} };
  try {
    const r = await get(path, { access: 'private', useCache: false });
    if (r && r.statusCode === 200) d = JSON.parse(await new Response(r.stream).text());
  } catch { /* first guest today */ }
  const total = Math.max(d.total || 0, mem.total);
  const mine = Math.max((d.ips || {})[id] || 0, mem.ips[id] || 0);
  const { perIp, daily } = limits();
  if (total >= daily) return { ok: false, type: 'guest_full', message: 'Guest mode is full for today. Try again tomorrow, or ask the owner for the secret code.' };
  if (mine >= perIp) return { ok: false, type: 'guest_limit', message: `You've used all ${perIp} guest messages for today. Try again tomorrow, or ask the owner for the secret code.` };
  d.total = total + 1; d.ips = d.ips || {}; d.ips[id] = mine + 1;
  mem.total = d.total; mem.ips[id] = d.ips[id];
  try {
    await put(path, JSON.stringify(d), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' });
  } catch { /* the local counter still applies */ }
  return { ok: true, left: perIp - d.ips[id] };
}

// Guests get text only: no tools, no extended thinking, no images or files, a short history.
function guestBody(body) {
  const sysText = Array.isArray(body.system) ? body.system.map(b => (b && b.text) || '').join('\n') : String(body.system || '');
  let msgs = (Array.isArray(body.messages) ? body.messages : []).map(m => {
    const parts = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }];
    let text = parts.map(p => p && p.type === 'text' ? String(p.text || '')
      : p && (p.type === 'image' || p.type === 'document') ? '[An attachment was left out — guests can only send text.]' : '').filter(Boolean).join('\n');
    return { role: m.role === 'assistant' ? 'assistant' : 'user', text: text || '(empty)' };
  }).slice(-GUEST_MAX_TURNS);
  let size = msgs.reduce((n, m) => n + m.text.length, 0);
  while (msgs.length > 1 && size > GUEST_MAX_CHARS) size -= msgs.shift().text.length;
  if (msgs.length && msgs[0].text.length > GUEST_MAX_CHARS) msgs[0].text = msgs[0].text.slice(-GUEST_MAX_CHARS);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  const out = [];
  for (const m of msgs) { const p = out[out.length - 1]; if (p && p.role === m.role) p.content[0].text += '\n\n' + m.text; else out.push({ role: m.role, content: [{ type: 'text', text: m.text }] }); }
  return {
    model: GUEST_MODEL,
    max_tokens: GUEST_MAX_TOKENS,
    stream: true,
    system: [{ type: 'text', text: sysText.slice(0, GUEST_MAX_SYSTEM) + '\n\nGUEST MODE: this visitor is using a limited guest session. You cannot search the web, open links, run code or see attached files or images, and answers must stay short (a few paragraphs at most). If they need more, say the full version needs the owner\'s secret code.', cache_control: { type: 'ephemeral' } }],
    messages: out
  };
}

async function relay(res, key, body, extraHeaders) {
  const up = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body)
  });
  res.status(up.status);
  for (const [k, v] of Object.entries(extraHeaders || {})) res.setHeader(k, v);
  res.setHeader('Content-Type', up.headers.get('content-type') || 'application/json');
  if (!up.body) return res.end(await up.text());
  for await (const chunk of up.body) res.write(chunk);
  res.end();
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const key = process.env.ANTHROPIC_API_KEY, code = process.env.AI_PASSCODE;
  const ready = !!(key && code);
  if (req.method === 'GET') {
    const L = limits();
    return res.status(200).json({ proxy: ready, guest: ready && guestOn() && L.perIp > 0 && L.daily > 0, perIp: L.perIp });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: { type: 'method', message: 'POST only' } });
  if (!ready) return res.status(503).json({ error: { type: 'not_configured', message: 'the AI server is not set up yet' } });

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); }
  catch { return res.status(400).json({ error: { type: 'bad_json', message: 'bad request' } }); }

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const given = String(req.headers['x-ai-code'] || '');

  // Guest: no code at all.
  if (!given && req.headers['x-ai-guest'] === '1') {
    if (!guestOn()) return res.status(403).json({ error: { type: 'guest_off', message: 'Guest mode is turned off on this site.' } });
    const g = await useGuestTurn(ip);
    if (!g.ok) return res.status(429).json({ error: { type: g.type, message: g.message } });
    return relay(res, key, guestBody(body), { 'x-guest-left': String(g.left), 'Access-Control-Expose-Headers': 'x-guest-left' });
  }

  // Owner: the secret code.
  const f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return res.status(429).json({ error: { type: 'locked', message: 'too many wrong codes — try again later' } });
  if (!same(given, code)) {
    f.n += 1;
    if (f.n >= 5) f.until = Date.now() + Math.min(3600e3, 60e3 * 2 ** (f.n - 5));
    fails.set(ip, f);
    await new Promise(r => setTimeout(r, 800));
    return res.status(401).json({ error: { type: 'bad_code', message: 'wrong secret code' } });
  }
  fails.delete(ip);
  if (body.verify === true) return res.status(200).json({ ok: true });

  if (!MODEL.test(String(body.model || ''))) return res.status(400).json({ error: { type: 'bad_model', message: 'unknown model' } });
  body.max_tokens = Math.min(Number(body.max_tokens) || 4096, 32000);
  return relay(res, key, body);
}

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };
