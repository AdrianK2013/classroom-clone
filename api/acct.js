// Free AI accounts: sign in with a 6-digit code sent by email (no passwords to leak).
// Limits: codes expire in 10 minutes, 5 wrong tries per code, a few codes per email per hour,
// a few sign-up codes per network per day, and only ONE account per device (in any browser).
import crypto from 'node:crypto';
import { env, mailReady, planInfo, readJ, writeJ, h, signToken, readToken, deviceKeys, ipOf, cleanEmail, sendCode, today } from '../lib/core.js';

const ipTries = new Map();
const wait = ms => new Promise(r => setTimeout(r, ms));
const bad = (res, s, type, message) => res.status(s).json({ error: { type, message } });

export async function acctLeft(acct) {
  const e = env();
  return Math.max(0, e.freeMsgs - (acct.day === today() ? acct.n || 0 : 0));
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const e = env();
  if (!e.key || !e.code) return bad(res, 503, 'not_configured', 'The AI server isn’t set up yet.');

  if (req.method === 'GET') {
    return res.status(200).json({ accounts: mailReady(), plans: planInfo() });
  }
  if (req.method !== 'POST') return bad(res, 405, 'method', 'POST only');
  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch { return bad(res, 400, 'bad_json', 'Bad request.'); }
  const op = String(body.op || '');

  if (op === 'me') {
    const t = readToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!t) return bad(res, 401, 'signed_out', 'Please sign in again.');
    const acct = await readJ(`acct/${t.a}.json`);
    if (!acct || acct.v !== t.v) return bad(res, 401, 'signed_out', 'Please sign in again.');
    return res.status(200).json({ left: await acctLeft(acct), msgs: e.freeMsgs, plan: acct.plan || 'free' });
  }

  if (op !== 'start' && op !== 'verify') return bad(res, 400, 'bad_op', 'Bad request.');
  if (!mailReady()) return bad(res, 503, 'no_mail', 'Accounts aren’t open yet — the site owner still needs to set up email.');
  const em = cleanEmail(body.email);
  if (!em) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
  if (em.bad) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
  const d = deviceKeys(req);
  if (!d.ok) return bad(res, 400, 'no_device', 'Your browser didn’t send enough info. Turn off strict privacy blocking for this site and try again.');
  const ip = ipOf(req), eid = h('email|' + em.id, 32);
  const otpPath = `otp/${eid}.json`, acctPath = `acct/${eid}.json`;

  if (op === 'start') {
    const now = Date.now();
    const daily = (await readJ(`day/${today()}.json`)) || {};
    const ipk = h('ip|' + ip, 16), ipCodes = (daily.codes || {})[ipk] || 0;
    if (ipCodes >= 10) return bad(res, 429, 'too_many', 'Too many sign-in codes from this network today. Try again tomorrow.');
    const otp = (await readJ(otpPath)) || {};
    const recent = (otp.sent || []).filter(t => now - t < 3600e3);
    if (recent.length >= 3) return bad(res, 429, 'too_many', 'Too many codes for this email. Wait an hour and try again.');
    const existing = await readJ(acctPath);
    if (!existing) {
      const [a, b] = await Promise.all([readJ(`dev/${d.dev}.json`), readJ(`dev/${d.hw}.json`)]);
      if (((a && a.a) || 0) >= e.acctsPerDevice || ((b && b.a) || 0) >= e.acctsPerDevice)
        return bad(res, 403, 'device_full', 'This device already has a free account. Sign in with that email instead — only one account per device.');
    }
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    try { await sendCode(em.shown, code); } catch { return bad(res, 502, 'mail_failed', 'Couldn’t send the email. Check the address and try again.'); }
    await writeJ(otpPath, { c: h('otp|' + eid + '|' + code), exp: now + 10 * 60e3, tries: 0, sent: [...recent, now] });
    daily.codes = daily.codes || {}; daily.codes[ipk] = ipCodes + 1;
    await writeJ(`day/${today()}.json`, daily).catch(() => {});
    return res.status(200).json({ ok: true, isNew: !existing });
  }

  // op === 'verify'
  const it = ipTries.get(ip) || { n: 0, until: 0 };
  if (it.until > Date.now()) return bad(res, 429, 'locked', 'Too many wrong codes. Try again later.');
  const otp = await readJ(otpPath);
  const code = String(body.code || '').replace(/\D/g, '');
  if (!otp || !otp.c || otp.exp < Date.now()) return bad(res, 400, 'expired', 'That code expired. Ask for a new one.');
  if ((otp.tries || 0) >= 5) return bad(res, 400, 'expired', 'Too many wrong tries. Ask for a new code.');
  if (code.length !== 6 || h('otp|' + eid + '|' + code) !== otp.c) {
    otp.tries = (otp.tries || 0) + 1; await writeJ(otpPath, otp).catch(() => {});
    it.n++; if (it.n >= 10) it.until = Date.now() + 30 * 60e3; ipTries.set(ip, it);
    await wait(700);
    return bad(res, 400, 'wrong_code', `Wrong code. ${Math.max(0, 5 - otp.tries)} tries left.`);
  }
  ipTries.delete(ip);
  await writeJ(otpPath, { sent: otp.sent || [] });
  let acct = await readJ(acctPath);
  if (!acct) {
    acct = { v: 1, plan: 'free', created: Date.now(), day: today(), n: 0 };
    const [a, b] = await Promise.all([readJ(`dev/${d.dev}.json`), readJ(`dev/${d.hw}.json`)]);
    const A = a || {}, B = b || {};
    if ((A.a || 0) >= e.acctsPerDevice || (B.a || 0) >= e.acctsPerDevice)
      return bad(res, 403, 'device_full', 'This device already has a free account. Only one account per device.');
    A.a = (A.a || 0) + 1; B.a = (B.a || 0) + 1;
    await Promise.all([writeJ(acctPath, acct), writeJ(`dev/${d.dev}.json`, A), writeJ(`dev/${d.hw}.json`, B)]);
  }
  const token = signToken({ a: eid, v: acct.v, exp: Date.now() + 30 * 864e5 });
  return res.status(200).json({ token, email: em.shown, left: await acctLeft(acct), msgs: e.freeMsgs, plan: acct.plan || 'free' });
}
