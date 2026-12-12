// Shared server helpers for the AI: plans, storage, sign-in tokens, device checks and email.
import crypto from 'node:crypto';
import { put, get } from '@vercel/blob';

const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
export const env = () => {
  const E = process.env;
  return {
    key: E.ANTHROPIC_API_KEY || '',
    code: E.AI_PASSCODE || '',
    freeMsgs: num(E.AI_FREE_MSGS, 3),            // per account, per day
    freeDaily: num(E.AI_FREE_DAILY, 300),        // all accounts together, per day
    acctsPerDevice: 1,                           // one account per device, across every browser
    mailFrom: E.MAIL_FROM || E.GMAIL_USER || '',
    gmailUser: E.GMAIL_USER || '', gmailPass: (E.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
    resendKey: E.RESEND_API_KEY || ''
  };
};
export const mailReady = () => { const e = env(); return !!((e.gmailUser && e.gmailPass) || (e.resendKey && e.mailFrom)); };

// What the free plan can use: the smallest model, lowest effort, short answers.
// Everything else is the $35/month upgrade (coming soon).
export const PRICE = '$35/month';
export const PLANS = {
  free: { models: ['claude-haiku-5-5'], efforts: ['low'], maxTokens: 700, turns: 8, chars: 12000, system: 'short' }
};
export const planInfo = () => ({ free: { models: PLANS.free.models, efforts: PLANS.free.efforts, msgs: env().freeMsgs }, price: PRICE });

// ---------- storage (Vercel Blob, private) ----------
export async function readJ(path) {
  try {
    const r = await get(path, { access: 'private', useCache: false });
    if (r && r.statusCode === 200) return JSON.parse(await new Response(r.stream).text());
  } catch { /* missing */ }
  return null;
}
export async function writeJ(path, data) {
  await put(path, JSON.stringify(data), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' });
}

// ---------- hashing, tokens ----------
const secret = () => process.env.SESSION_SECRET || crypto.createHash('sha256').update('s1|' + env().key + '|' + env().code).digest('hex');
export const h = (s, n = 32) => crypto.createHmac('sha256', secret()).update(String(s)).digest('hex').slice(0, n);
const b64u = b => Buffer.from(b).toString('base64url');
export function signToken(o) { const p = b64u(JSON.stringify(o)); return p + '.' + h('tok|' + p, 43); }
export function readToken(t) {
  const [p, s] = String(t || '').split('.');
  if (!p || !s || s.length !== 43) return null;
  const want = h('tok|' + p, 43);
  if (!crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch { return null; }
}
export const same = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest()
);

// ---------- who is asking ----------
export const ipOf = req => String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
// The browser sends traits of the computer itself (screen, CPU cores, time zone, touch, platform) —
// the same in every browser on that device. Combined with the network address this marks one device.
export function deviceKeys(req) {
  let d = {};
  try { d = JSON.parse(Buffer.from(String(req.headers['x-dev'] || ''), 'base64').toString() || '{}'); } catch { d = {}; }
  const hw = [d.w, d.h, d.c, d.t, d.p, d.m].map(x => String(x == null ? '' : x).slice(0, 40)).join('|');
  const ip = ipOf(req);
  return { ok: hw.replace(/\|/g, '').length >= 6, hw: h('hw|' + hw, 24), dev: h('dev|' + hw + '|' + ip, 24), ip: h('ip|' + ip, 24) };
}
export const today = () => new Date().toISOString().slice(0, 10);

// ---------- email ----------
const DISPOSABLE = new Set('mailinator.com guerrillamail.com 10minutemail.com tempmail.com temp-mail.org yopmail.com trashmail.com sharklasers.com getnada.com dispostable.com maildrop.cc throwawaymail.com fakeinbox.com mintemail.com emailondeck.com mohmal.com tempr.email discard.email spamgourmet.com mailnesia.com moakt.com burnermail.io tempmailo.com 33mail.com mailpoof.com inboxkitten.com'.split(' '));
export function cleanEmail(raw) {
  const e = String(raw || '').trim().toLowerCase();
  if (e.length > 120 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e)) return null;
  let [user, dom] = e.split('@');
  if (DISPOSABLE.has(dom)) return { bad: 'disposable' };
  user = user.split('+')[0];
  if (dom === 'googlemail.com') dom = 'gmail.com';
  if (dom === 'gmail.com') user = user.replace(/\./g, '');
  if (!user) return null;
  return { shown: e, id: user + '@' + dom };
}
export async function sendCode(to, code) {
  const e = env();
  const subject = `Your Classroom AI code: ${code}`;
  const text = `Your sign-in code is ${code}\n\nIt works for 10 minutes. If you didn't ask for this, you can ignore this email.`;
  if (e.resendKey && e.mailFrom) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + e.resendKey },
      body: JSON.stringify({ from: e.mailFrom, to: [to], subject, text })
    });
    if (!r.ok) throw new Error('mail ' + r.status);
    return;
  }
  if (e.gmailUser && e.gmailPass) {
    const nm = (await import('nodemailer')).default;
    const t = nm.createTransport({ service: 'gmail', auth: { user: e.gmailUser, pass: e.gmailPass } });
    await t.sendMail({ from: `Classroom AI <${e.gmailUser}>`, to, subject, text });
    return;
  }
  throw new Error('mail not set up');
}
