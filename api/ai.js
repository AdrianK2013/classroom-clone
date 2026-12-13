// AI proxy: the Anthropic API key stays here on the server and is never sent to the browser.
//
// Two ways in (no guest mode):
//   • Secret code (AI_PASSCODE) — the owner. Everything unlocked.
//   • Free account (signed in by email code, one per device) — 3 messages a day on the smallest
//     model at the lowest effort with short answers, plus a daily total for all accounts.
// Anything more is the $35/month upgrade — coming soon.
import { env, PLANS, PRICE, planInfo, mailReady, clerkReady, isOwnerId, readJ, writeJ, readToken, ipOf, same, today, msgsFor } from '../lib/core.js';
import { acctLeft } from './acct.js';

const fails = new Map(); // ip -> { n, until }
const MODEL = /^claude-[a-z0-9.-]+$/;
const bad = (res, s, type, message) => res.status(s).json({ error: { type, message } });
const UPGRADE = `More messages come with the ${PRICE} upgrade — coming soon.`;

// Shape a request so it can only use what the plan allows, and as few tokens as possible.
function planBody(body, plan) {
  const P = PLANS[plan];
  const sysText = Array.isArray(body.system) ? body.system.map(b => (b && b.text) || '').join('\n') : String(body.system || '');
  const who = (sysText.match(/You are ([^,\n]{1,40}),/) || [])[1] || 'Kairo-7';
  const short = `You are ${who}, a friendly AI helper in a student-made, Google Classroom–style website (not made by Google). The user is a Grade 8 student in Ontario, Canada: use Canadian spelling. Answer directly and briefly — a few sentences, or a short list. Use simple Markdown.`;
  const note = '\n\nFREE PLAN: no web search, links, code running or attachments. Keep answers short. If they need more, say the upgrade is coming soon.';
  const system = (P.system === 'short' ? short : sysText.slice(0, 30000)) + note;

  let msgs = (Array.isArray(body.messages) ? body.messages : []).map(m => {
    const parts = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }];
    const text = parts.map(p => p && p.type === 'text' ? String(p.text || '')
      : p && (p.type === 'image' || p.type === 'document') ? '[An attachment was left out — your plan can only send text.]' : '').filter(Boolean).join('\n');
    return { role: m.role === 'assistant' ? 'assistant' : 'user', text: text || '(empty)' };
  }).slice(-P.turns);
  let size = msgs.reduce((n, m) => n + m.text.length, 0);
  while (msgs.length > 1 && size > P.chars) size -= msgs.shift().text.length;
  if (msgs.length && msgs[0].text.length > P.chars) msgs[0].text = msgs[0].text.slice(-P.chars);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  const out = [];
  for (const m of msgs) { const p = out[out.length - 1]; if (p && p.role === m.role) p.content[0].text += '\n\n' + m.text; else out.push({ role: m.role, content: [{ type: 'text', text: m.text }] }); }

  const model = P.models.includes(body.model) ? body.model : P.models[P.models.length - 1];
  const want = body.output_config && body.output_config.effort;
  const effort = P.efforts.includes(want) ? want : P.efforts[P.efforts.length - 1];
  const b = { model, max_tokens: Math.min(P.maxTokens, Number(body.max_tokens) || P.maxTokens), stream: true, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: out };
  if (!/haiku/.test(model)) b.output_config = { effort }; // Haiku doesn't take an effort setting
  return b;
}

async function relay(res, key, body, headers, retryWithoutEffort) {
  const call = b => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(b)
  });
  let up;
  try { up = await call(body); } catch { return bad(res, 502, 'upstream', 'The AI service couldn’t be reached. Try again.'), 502; }
  if (up.status === 400 && retryWithoutEffort && body.output_config) {
    const t = await up.clone().text().catch(() => '');
    if (/effort|output_config/i.test(t)) { delete body.output_config; try { up = await call(body); } catch { return bad(res, 502, 'upstream', 'The AI service couldn’t be reached. Try again.'), 502; } }
  }
  res.status(up.status);
  for (const [k, v] of Object.entries(headers || {})) res.setHeader(k, v);
  res.setHeader('Content-Type', up.headers.get('content-type') || 'application/json');
  if (!up.body) { res.end(await up.text()); return up.status; }
  try { for await (const chunk of up.body) res.write(chunk); } catch { /* the stream broke off */ }
  res.end();
  return up.status;
}

// Count one message against the all-guests / all-accounts daily total.
async function useDaily(field, cap, extra) {
  const path = `day/${today()}.json`;
  const d = (await readJ(path)) || {};
  if ((d[field] || 0) >= cap) return false;
  d[field] = (d[field] || 0) + 1;
  if (extra) extra(d);
  await writeJ(path, d).catch(() => {});
  return true;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const e = env(), ready = !!e.key;
  if (req.method === 'GET') {
    return res.status(200).json({ proxy: ready, owner: !!e.ownerEmail, accounts: ready && mailReady(), clerk: ready && clerkReady() ? e.clerkPk : '', plans: planInfo() });
  }
  if (req.method !== 'POST') return bad(res, 405, 'method', 'POST only');
  if (!ready) return bad(res, 503, 'not_configured', 'The AI isn’t set up yet.');

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); }
  catch { return bad(res, 400, 'bad_json', 'Something went wrong sending that. Try again.'); }
  const ip = ipOf(req), given = String(req.headers['x-ai-code'] || '');
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');

  // ----- Owner: the secret code -----
  if (given && e.code) {
    const f = fails.get(ip) || { n: 0, until: 0 };
    if (f.until > Date.now()) return bad(res, 429, 'locked', 'Too many wrong codes. Try again later.');
    if (!same(given, e.code)) {
      f.n += 1;
      if (f.n >= 5) f.until = Date.now() + Math.min(3600e3, 60e3 * 2 ** (f.n - 5));
      fails.set(ip, f);
      await new Promise(r => setTimeout(r, 800));
      return bad(res, 401, 'bad_code', 'Wrong code.');
    }
    fails.delete(ip);
    if (body.verify === true) return res.status(200).json({ ok: true });
    if (!MODEL.test(String(body.model || ''))) return bad(res, 400, 'bad_model', 'That AI model isn’t available.');
    body.max_tokens = Math.min(Number(body.max_tokens) || 4096, 32000);
    return relay(res, e.key, body);
  }

  // ----- Free account -----
  if (bearer) {
    const t = readToken(bearer);
    const path = t && `acct/${t.a}.json`;
    const acct = t && await readJ(path);
    if (!acct || acct.v !== t.v) return bad(res, 401, 'signed_out', 'Please sign in again.');
    if (acct.ban) return bad(res, 403, 'banned', 'This account has been banned from the site.');
    if (isOwnerId(t.a)) {                       // the owner's own account: everything, no limits
      if (!MODEL.test(String(body.model || ''))) return bad(res, 400, 'bad_model', 'That AI model isn’t available.');
      body.max_tokens = Math.min(Number(body.max_tokens) || 4096, 32000);
      return relay(res, e.key, body, { 'x-ai-plan': 'owner', 'Access-Control-Expose-Headers': 'x-ai-plan' });
    }
    if (acct.day !== today()) { acct.day = today(); acct.n = 0; }
    const lim = msgsFor(acct);
    if ((acct.n || 0) >= lim) return bad(res, 429, 'free_limit', lim < e.freeMsgs
      ? `New accounts get ${lim} free message a day for their first week, then ${e.freeMsgs}. You get another at midnight (Toronto time). ${UPGRADE}`
      : `You’ve used today’s ${lim} free messages. You get ${lim} more at midnight (Toronto time). ${UPGRADE}`);
    if (!await useDaily('free', e.freeDaily)) return bad(res, 429, 'free_full', `The free plan is busy today — try again tomorrow. ${UPGRADE}`);
    acct.n = (acct.n || 0) + 1;
    await writeJ(path, acct);
    const st = await relay(res, e.key, planBody(body, 'free'), { 'x-ai-left': String(await acctLeft(acct)), 'Access-Control-Expose-Headers': 'x-ai-left' }, true);
    if (st >= 400) {                              // the AI failed (e.g. no credits): give the message back
      const a2 = await readJ(path); if (a2 && a2.day === today() && a2.n > 0) { a2.n -= 1; await writeJ(path, a2); }
    }
    return;
  }

  return bad(res, 401, 'need_code', 'Sign in to use the AI.');
}

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };
