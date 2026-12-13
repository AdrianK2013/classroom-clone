// AI accounts = the site accounts. New accounts confirm their email once with a 6-digit code.
// After that, signing into the site (email + password) also signs into the AI: the browser sends a
// one-way "check value" made from the password — never the password itself — and the server compares it.
// Limits: codes expire in 10 minutes, 5 wrong tries per code, a few codes per email per hour,
// a few sign-up codes per network per day, and only ONE account per device (in any browser).
import crypto from 'node:crypto';
import { env, isTempLive, delJ, b32, totpCheck, seal, unseal, syncIdOf, clerkDeleteEmail, mailReady, clerkReady, clerkEmail, emailProof, banInfo, banMsg, PBANMSG, canReceiveMail, isOwnerId, planInfo, readJ, writeJ, h, signToken, readToken, deviceKeys, ipOf, cleanEmail, sendCode, today, month, nextMonthDay, knownProvider, msgsFor } from '../lib/core.js';

const ipTries = new Map();
// One account per device = same computer traits on the same network. The traits alone (any network)
// get a small allowance: enough for classmates with the same laptop model, not for VPN-hopping.
const HW_CAP = 3;
// A browser that made an account keeps a signed marker (it survives sign-out and deleting the account),
// so that browser can never make a second account, on any network.
// Deleting an account: that browser and that email wait 7 days before making a new one.
const WAIT = 7 * 864e5;
const goneRec = id => readJ(`gone/${id}.json`);
const recent = g => !!(g && g.at && Date.now() - g.at < WAIT);
const openOn = g => new Date(g.at + WAIT).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/Toronto' });
const DEVWAIT = g => `An account made in this browser was deleted recently. You can make a new one on ${openOn(g)}.`;
// Device records remember which accounts were made on each device (kept for the record; they don't block anyone).
const bump = (r, eid) => { if (!r.ids) r.ids = []; if (!r.ids.includes(eid)) r.ids.push(eid); r.a = r.ids.length; };
// New accounts (each window starts with its first new account):
// at most 20 per Wi-Fi (internet address) per 24 hours, and 100 for the whole site per 72 hours.
const NET_MAX = 20, NET_WIN = 864e5, ALL_MAX = 100, ALL_WIN = 3 * 864e5;
const netKey = req => `net/${h('ip|' + ipOf(req), 32)}.json`, ALL_KEY = 'net/_all.json';
const until = (r, win) => new Date(r.start + win).toLocaleString('en-US', { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Toronto' });
const atMax = (r, max, win) => r && Date.now() - r.start < win && r.n >= max;
const netBlock = async req => {
  const [a, n] = await Promise.all([readJ(ALL_KEY), readJ(netKey(req))]);
  if (atMax(a, ALL_MAX, ALL_WIN)) return `Lots of people joined recently, so new accounts are paused. Try again after ${until(a, ALL_WIN)}.`;
  if (atMax(n, NET_MAX, NET_WIN)) return `Too many new accounts were made on this Wi-Fi recently. Try again after ${until(n, NET_WIN)}.`;
  return null;
};
const add = async (k, win) => { let r = await readJ(k); if (!r || Date.now() - r.start >= win) r = { start: Date.now(), n: 0 }; r.n++; await writeJ(k, r); };
const netBump = req => Promise.all([add(netKey(req), NET_WIN), add(ALL_KEY, ALL_WIN)]);
// The browser's marker names the account MADE in it (signing in never marks a browser): one account per browser.
const markBlocks = async (req, eid) => { const m = readToken(req.headers['x-dmark']); if (!(m && m.m && m.c && m.a && m.a !== eid) || isOwnerId(eid)) return null; if (await readJ(`acct/${m.a}.json`)) return MARKMSG; if (await readJ(`pban/${m.a}.json`)) return 'This browser can’t make an account on this site.'; const g = await goneRec(m.a); return recent(g) ? DEVWAIT(g) : null; };
// An email whose account was deleted waits 7 days too.
const goneBlocks = async eid => { if (isOwnerId(eid)) return null; if (await readJ(`pban/${eid}.json`)) return PBANMSG; const g = await goneRec(eid); return recent(g) ? `This email’s account was deleted recently. You can make a new account with it on ${openOn(g)}.` : null; };
// ---------- invite codes ----------
// Sign-up is invite-only. Only the owner makes codes (in the dev panel), and each code works for ONE email.
// The owner never needs a code.
const invNorm = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// [error, code] for a new account with this cleaned email id
const invCheck = async (eid, raw, emId) => {
  if (isOwnerId(eid)) return [null, null];
  const c = invNorm(raw);
  if (!c) return [['need_invite', 'This site is invite-only. You need an invite code from the site owner.'], null];
  const r = c.length === 8 ? await readJ(`inv/${c}.json`) : null;
  if (!r || r.off || (!r.email && !r.open)) return [['bad_invite', 'That invite code doesn’t work. Check it and try again.'], null];
  if (r.used) return [['used_invite', 'That invite code was already used. Ask the site owner for a new one.'], null];
  if (r.email && r.email !== emId) return [['wrong_invite', 'That invite code is for a different email. Use the email it was made for.'], null];
  return [null, c];
};
// Mark a code used.
const INV_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export { isTrusted, newTrust };
export const invNewCode = async rec => { for (;;) { let c = ''; for (let i = 0; i < 8; i++) c += INV_ABC[crypto.randomInt(0, INV_ABC.length)]; if (!(await readJ(`inv/${c}.json`))) { await writeJ(`inv/${c}.json`, Object.assign({ at: Date.now() }, rec)); return c; } } };
const invUse = async (c, eid) => {
  if (!c) return null; const r = await readJ(`inv/${c}.json`); if (!r || r.used) return null;
  r.used = eid; r.usedAt = Date.now(); await writeJ(`inv/${c}.json`, r);
  return r.by;
};
// ---------- "Trust this browser" ----------
// After a second step (email code or authenticator) the browser can be trusted for 1, 7 or 30 days: it then skips
// the second step on this account. Turning two-step off/on (tv changes) or "Stop trusting" cancels every trusted browser.
const TRUST_DAYS = [1, 7, 30];
const isTrusted = (acct, eid, tok) => { const t = readToken(tok); return !!(t && t.k === 'trust' && t.a === eid && t.tv === (acct.tv || 0) && (acct.trust || []).includes(t.n)); };
const newTrust = (acct, eid, days) => {
  if (!TRUST_DAYS.includes(Number(days))) return undefined;
  const n = crypto.randomBytes(9).toString('base64url');
  acct.trust = [...(acct.trust || []).slice(-9), n];               // the last 10 trusted browsers
  return signToken({ k: 'trust', a: eid, tv: acct.tv || 0, n, exp: Date.now() + Number(days) * 864e5 });
};
const PROVMSG = 'Please use an email from a well-known provider (like Gmail, Outlook, iCloud or Yahoo) or your school email.';
const MARKMSG = 'This browser already has an account. Sign in to that account instead — only one account per device.';
// c:1 = 'this browser made this account'. Older markers were also handed out on plain sign-ins, so they're ignored.
const newMark = eid => signToken({ m: 1, c: 1, a: eid, exp: Date.now() + 5 * 365 * 864e5 });
const wait = ms => new Promise(r => setTimeout(r, ms));
const bad = (res, s, type, message) => res.status(s).json({ error: { type, message } });

export async function acctLeft(acct) {
  return Math.max(0, msgsFor(acct) - (acct.day === today() ? acct.n || 0 : 0));
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const e = env();
  if (!e.key) return bad(res, 503, 'not_configured', 'The AI server isn’t set up yet.');

  if (req.method === 'GET') {
    return res.status(200).json({ accounts: mailReady(), clerk: clerkReady() ? env().clerkPk : '', plans: planInfo() });
  }
  if (req.method !== 'POST') return bad(res, 405, 'method', 'POST only');
  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch { return bad(res, 400, 'bad_json', 'Something went wrong. Refresh the page and try again.'); }
  const op = String(body.op || '');

  // ---------- password backup + forgot password ----------
  // escrow: the browser hands over its data key (made from the password) so the server can keep an
  // encrypted backup. reset_begin: an email code (via Clerk) proves it's you -> you get the old key back
  // for a moment to re-encrypt your work. reset_finish: the new password replaces the old one.
  if (op === 'escrow') {
    const raw = String(body.email || '').trim().toLowerCase(), em = cleanEmail(raw), ver = String(body.ver || ''), pk = String(body.pk || '');
    if (!em || em.bad || !/^[a-f0-9]{64}$/.test(ver) || !/^[A-Za-z0-9+/]{43}=$/.test(pk)) return bad(res, 400, 'bad_request', 'Something went wrong. Refresh the page and try again.');
    const eid = h('email|' + em.id, 32), path = `acct/${eid}.json`, acct = await readJ(path);
    if (!acct || !acct.vh || acct.dk) return bad(res, 404, 'no_account', 'No account to back up.');
    if (acct.vh !== h('ver|' + ver)) return bad(res, 401, 'bad_password', 'Wrong password.');
    // the key really belongs to this password: the check value is made from the key itself
    if (crypto.createHash('sha256').update('cc-ai-ver:v1:' + Buffer.from(pk, 'base64').toString('hex')).digest('hex') !== ver) return bad(res, 400, 'bad_key', 'Something went wrong. Refresh the page and try again.');
    acct.pk = seal(pk); await writeJ(path, acct);
    return res.status(200).json({ ok: true });
  }
  if (op === 'reset_begin') {
    let eid, acct, raw;
    if (body.ptoken) {                                   // second step: authenticator code after the email code
      const t = readToken(body.ptoken); if (!t || !t.p) return bad(res, 401, 'expired', 'That took too long. Start again.');
      eid = t.p; raw = t.e; acct = await readJ(`acct/${eid}.json`);
    } else {
      if (!clerkReady()) return bad(res, 503, 'no_clerk', 'Password reset isn’t set up yet.');
      let got = null; try { got = await clerkEmail(body.token); } catch { got = null; }
      if (!got) return bad(res, 401, 'clerk_bad', 'That email couldn’t be confirmed. Try again.');
      raw = String(got).trim().toLowerCase(); const em = cleanEmail(raw);
      if (!em || em.bad) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
      eid = h('email|' + em.id, 32); acct = await readJ(`acct/${eid}.json`);
    }
    if (!acct) return bad(res, 404, 'no_account', 'There’s no account with that email.');
    if (acct.dk) return bad(res, 409, 'use_oauth', 'This account signs in with Google or Apple — use that button. It has no password to reset.');
    if (!acct.pk) return bad(res, 409, 'no_backup', 'This account has no password backup yet, so its work can’t be unlocked without the old password. Sign in once with your password on any device to turn the backup on.');
    const sid = syncIdOf(raw);
    let stoken, trust;
    if (acct.totp && isTrusted(acct, eid, body.trust)) stoken = signToken({ s: sid, tv: acct.tv || 0, exp: Date.now() + 60 * 864e5 });
    else if (acct.totp) {
      if (!body.code) return res.status(200).json({ need2fa: true, ptoken: signToken({ p: eid, e: raw, exp: Date.now() + 10 * 60e3 }) });
      if ((acct.tlock || 0) > Date.now()) return bad(res, 429, 'locked', 'Too many wrong codes. Wait 15 minutes and try again.');
      const c = String(body.code).trim().toLowerCase().replace(/[\s-]/g, ''); let ok = false;
      if (c === 'email' && await emailProof(body.eproof, cleanEmail(raw).id)) ok = true;
      else if (/^\d{6}$/.test(c)) { const st = totpCheck(unseal(acct.totp), c, acct.tstep); if (st >= 0) { acct.tstep = st; ok = true; } }
      else { const i = (acct.rc || []).indexOf(h('rc|' + c)); if (i >= 0) { acct.rc.splice(i, 1); ok = true; } }
      if (!ok) { acct.tf = (acct.tf || 0) + 1; if (acct.tf >= 5) { acct.tlock = Date.now() + 15 * 60e3; acct.tf = 0; } await writeJ(`acct/${eid}.json`, acct); await wait(600); return bad(res, 401, 'bad_2fa', 'That code didn’t work.'); }
      acct.tf = 0; trust = newTrust(acct, eid, body.remember); await writeJ(`acct/${eid}.json`, acct);
      stoken = signToken({ s: sid, tv: acct.tv || 0, exp: Date.now() + 60 * 864e5 });
    }
    return res.status(200).json({ email: raw, sid, pk: unseal(acct.pk), stoken, trust, rtoken: signToken({ r: eid, s: sid, exp: Date.now() + 15 * 60e3 }) });
  }
  if (op === 'reset_finish') {
    const t = readToken(body.rtoken), ver = String(body.ver || ''), pk = String(body.pk || '');
    if (!t || !t.r) return bad(res, 401, 'expired', 'That took too long. Start again.');
    if (!/^[a-f0-9]{64}$/.test(ver) || !/^[A-Za-z0-9+/]{43}=$/.test(pk)) return bad(res, 400, 'bad_request', 'Something went wrong. Refresh the page and try again.');
    if (crypto.createHash('sha256').update('cc-ai-ver:v1:' + Buffer.from(pk, 'base64').toString('hex')).digest('hex') !== ver) return bad(res, 400, 'bad_key', 'Something went wrong. Refresh the page and try again.');
    const path = `acct/${t.r}.json`, acct = await readJ(path);
    if (!acct) return bad(res, 404, 'no_account', 'Account not found.');
    acct.vh = h('ver|' + ver); acct.pk = seal(pk); await writeJ(path, acct);
    return res.status(200).json({ ok: true });
  }

  // ---------- Continue with Google / Apple ----------
  // Google or Apple already confirmed the email (through Clerk). These accounts have no password, so their
  // data key is made here and kept encrypted on the server; the browser gets it after each sign-in.
  if (op === 'oauth') {
    if (!clerkReady()) return bad(res, 503, 'no_clerk', 'Google and Apple sign-in aren’t set up yet.');
    let got = null, pre = null;
    if (body.ptoken) { pre = readToken(body.ptoken); if (!pre || !pre.o) return bad(res, 401, 'expired', 'That took too long. Sign in again.'); got = pre.e; }
    else try { got = await clerkEmail(body.token); } catch { return bad(res, 502, 'clerk_down', 'Couldn’t check your sign-in. Try again.'); }
    if (!got) return bad(res, 401, 'clerk_bad', 'That sign-in didn’t go through. Try again.');
    const raw = String(got).trim().toLowerCase(), em = cleanEmail(raw);
    if (!em || em.bad) return bad(res, 400, 'bad_email', 'That account’s email can’t be used here.');
    const eid = h('email|' + em.id, 32), path = `acct/${eid}.json`, sid = syncIdOf(raw);
    let acct = await readJ(path), made = false;
    if (acct && !acct.dk) return bad(res, 409, 'use_password', 'This email already has an account with a password. Sign in with your email and password instead.');
    if (pre && (!acct || pre.o !== eid)) return bad(res, 401, 'expired', 'That took too long. Sign in again.');
    if (!acct) { const why = await markBlocks(req, eid); if (why) return bad(res, 403, 'device_full', why); }
    { const w = !acct && await goneBlocks(eid); if (w) return bad(res, 403, 'deleted_recently', w); }
    if (!acct) {
      if (await readJ(`sync/${sid}.json`)) return bad(res, 409, 'use_password', 'This email already has an account with a password. Sign in with your email and password instead.');
      const d = deviceKeys(req);
      if (!d.ok) return bad(res, 400, 'no_device', 'Your browser didn’t send enough info. Turn off strict privacy blocking for this site and try again.');
      const [A0, B0] = await Promise.all([readJ(`dev/${d.dev}.json`), readJ(`dev/${d.hw}.json`)]); const A = A0 || {}, B = B0 || {};
      if (!isOwnerId(eid)) { const why = await netBlock(req); if (why) return bad(res, 403, 'device_full', why); }
      const [ie, inv] = await invCheck(eid, body.invite, em.id); if (ie) return bad(res, 403, ie[0], ie[1]);
      const dk = crypto.randomBytes(32).toString('base64');
      acct = { v: 1, plan: 'free', created: Date.now(), day: today(), n: 0, dk: seal(dk), via: 'oauth', em: raw }; made = true;
      acct.vh = h('ver|' + crypto.createHash('sha256').update('cc-ai-ver:v1:' + Buffer.from(dk, 'base64').toString('hex')).digest('hex'));
      if (!isOwnerId(eid)) acct.ramp = 1;
      if (inv) acct.by = await invUse(inv, eid);
      bump(A, eid); bump(B, eid);
      if (!isOwnerId(eid)) await netBump(req);
      await Promise.all([writeJ(path, acct), writeJ(`dev/${d.dev}.json`, A), writeJ(`dev/${d.hw}.json`, B)]);
    }
    let stoken, trust;
    if (acct.totp && isTrusted(acct, eid, body.trust)) stoken = signToken({ s: sid, tv: acct.tv || 0, exp: Date.now() + 60 * 864e5 });
    else if (acct.totp) {                          // two-step verification is on for this account
      const c = String(body.code || '').trim().toLowerCase().replace(/[\s-]/g, '');
      if (!c) return res.status(401).json({ error: { type: 'need_2fa', message: 'Enter the code from your authenticator app.' }, ptoken: signToken({ o: eid, e: raw, exp: Date.now() + 10 * 60e3 }) });
      if ((acct.tlock || 0) > Date.now()) return bad(res, 429, 'locked', 'Too many wrong codes. Wait 15 minutes and try again.');
      let ok = false;
      if (c === 'email') ok = await emailProof(body.eproof, em.id);
      else if (/^\d{6}$/.test(c)) { const st = totpCheck(unseal(acct.totp), c, acct.tstep); if (st >= 0) { acct.tstep = st; ok = true; } }
      else { const i = (acct.rc || []).indexOf(h('rc|' + c)); if (i >= 0) { acct.rc.splice(i, 1); ok = true; } }
      if (!ok) { acct.tf = (acct.tf || 0) + 1; if (acct.tf >= 5) { acct.tlock = Date.now() + 15 * 60e3; acct.tf = 0; } await writeJ(path, acct); await wait(600); return bad(res, 401, 'bad_2fa', c === 'email' ? 'That email code didn’t work. Try again.' : 'That code didn’t work. Use the newest code from your authenticator app, or a recovery code.'); }
      acct.tf = 0; trust = newTrust(acct, eid, body.remember); await writeJ(path, acct);
      stoken = signToken({ s: sid, tv: acct.tv || 0, exp: Date.now() + 60 * 864e5 });
    }
    if (acct.em !== raw) { acct.em = raw; await writeJ(path, acct); }
    const token = signToken({ a: eid, v: acct.v, exp: Date.now() + 30 * 864e5 });
    return res.status(200).json({ email: raw, sid, dk: unseal(acct.dk), token, stoken, trust, dmark: made ? newMark(eid) : undefined, left: await acctLeft(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
  }

  // ---------- two-step verification ----------
  if (['2fa_status', '2fa_begin', '2fa_confirm', '2fa_disable', 'sync2fa', 'untrust'].includes(op)) {
    const ip = ipOf(req), it = ipTries.get(ip) || { n: 0, until: 0 };
    if (it.until > Date.now()) return bad(res, 429, 'locked', 'Too many tries. Wait a while and try again.');
    const raw = String(body.email || '').trim().toLowerCase(), em = cleanEmail(raw), ver = String(body.ver || '');
    if (!em || em.bad || !/^[a-f0-9]{64}$/.test(ver)) return bad(res, 400, 'bad_request', 'Something went wrong. Refresh the page and try again.');
    const eid = h('email|' + em.id, 32), path = `acct/${eid}.json`, acct = await readJ(path), sid = syncIdOf(raw);
    const fail = async (msg, type) => { it.n++; if (it.n >= 10) it.until = Date.now() + 30 * 60e3; ipTries.set(ip, it); await wait(600); return bad(res, 401, type || 'bad_2fa', msg); };
    if (!acct || !acct.vh) return bad(res, 404, 'need_verify', 'Confirm your email first (open the AI once), then try again.');
    if (acct.vh !== h('ver|' + ver)) return fail('Wrong password.', 'bad_password');
    const token = () => signToken({ s: sid, tv: acct.tv || 0, exp: Date.now() + 60 * 864e5 });
    // a 6-digit app code, or one of the one-time recovery codes
    const second = code => {
      if (!acct.totp) return false;
      if ((acct.tlock || 0) > Date.now()) return 'locked';
      const c = String(code || '').trim().toLowerCase().replace(/[\s-]/g, '');
      if (/^\d{6}$/.test(c)) { const st = totpCheck(unseal(acct.totp), c, acct.tstep); if (st >= 0) { acct.tstep = st; return true; } }
      else if (c.length >= 8) { const hc = h('rc|' + c), i = (acct.rc || []).indexOf(hc); if (i >= 0) { acct.rc.splice(i, 1); return true; } }
      acct.tf = (acct.tf || 0) + 1; if (acct.tf >= 5) { acct.tlock = Date.now() + 15 * 60e3; acct.tf = 0; }
      return false;
    };
    if (op === '2fa_status') return res.status(200).json({ on: !!acct.totp, codesLeft: (acct.rc || []).length });
    if (op === '2fa_begin') {
      if (acct.totp) return bad(res, 409, 'already_on', 'Two-step verification is already on.');
      const sec = b32(crypto.randomBytes(20));
      acct.totpPending = seal(sec); acct.pendingAt = Date.now(); await writeJ(path, acct);
      const label = encodeURIComponent('Classroom Clone:' + raw);
      return res.status(200).json({ secret: sec, uri: `otpauth://totp/${label}?secret=${sec}&issuer=Classroom%20Clone&algorithm=SHA1&digits=6&period=30` });
    }
    if (op === '2fa_confirm') {
      if (!acct.totpPending || Date.now() - (acct.pendingAt || 0) > 20 * 60e3) return bad(res, 400, 'expired', 'Setup timed out. Start again.');
      const st = totpCheck(unseal(acct.totpPending), body.code, 0);
      if (st < 0) return fail('That code didn’t match. Check the time on your phone and try the newest code.');
      const codes = Array.from({ length: 8 }, () => { const s = b32(crypto.randomBytes(6)).toLowerCase().slice(0, 10); return s.slice(0, 5) + '-' + s.slice(5); });
      acct.totp = acct.totpPending; delete acct.totpPending; delete acct.pendingAt;
      acct.tstep = st; acct.tv = (acct.tv || 0) + 1; acct.rc = codes.map(x => h('rc|' + x.replace('-', ''))); acct.tf = 0;
      await writeJ(path, acct); await writeJ(`sync2fa/${sid}.json`, { tv: acct.tv });
      return res.status(200).json({ ok: true, codes, stoken: token() });
    }
    if (op === 'sync2fa' && acct.totp && isTrusted(acct, eid, body.trust)) return res.status(200).json({ stoken: token(), codesLeft: (acct.rc || []).length });
    if (op === 'untrust') { delete acct.trust; await writeJ(path, acct); return res.status(200).json({ ok: true }); }
    // turning it off, or signing in on a new device: need the second step
    const ok = String(body.code || '') === 'email' && acct.totp ? ((acct.tlock || 0) > Date.now() ? 'locked' : await emailProof(body.eproof, em.id)) : second(body.code);
    await writeJ(path, acct);
    if (ok === 'locked') return bad(res, 429, 'locked', 'Too many wrong codes. Wait 15 minutes and try again.');
    if (!ok) return fail(!acct.totp ? 'Two-step verification isn’t on.' : String(body.code) === 'email' ? 'That email code didn’t work. Try again.' : 'That code didn’t work. Use the newest code from your authenticator app, or a recovery code.');
    ipTries.delete(ip); acct.tf = 0;
    if (op === 'sync2fa') { const trust = newTrust(acct, eid, body.remember); await writeJ(path, acct); return res.status(200).json({ stoken: token(), trust, codesLeft: (acct.rc || []).length }); }
    // 2fa_disable
    delete acct.totp; delete acct.tstep; delete acct.rc; delete acct.trust; acct.tv = (acct.tv || 0) + 1;
    await writeJ(path, acct); await delJ(`sync2fa/${sid}.json`);
    return res.status(200).json({ ok: true });
  }

  if (op === 'delete') {
    // Delete an account for good: its saved classes/work (sync), its AI account and its Clerk user.
    // Proof it's really you: the check value made from your password (the same one sign-in uses).
    const ver = String(body.ver || '');
    if (!/^[a-f0-9]{64}$/.test(ver)) return bad(res, 400, 'bad_ver', 'Something went wrong. Refresh the page and try again.');
    const ip = ipOf(req), it = ipTries.get(ip) || { n: 0, until: 0 };
    if (it.until > Date.now()) return bad(res, 429, 'locked', 'Too many tries. Try again later.');
    const raw = String(body.email || '').trim().toLowerCase();
    const em = cleanEmail(raw);
    if (!em || em.bad) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
    const eid = h('email|' + em.id, 32), acct = await readJ(`acct/${eid}.json`);
    let proven = false;
    if (body.token && clerkReady()) {          // or: an email code just confirmed through Clerk
      let got = null; try { got = await clerkEmail(body.token); } catch { got = null; }
      const ge = got && cleanEmail(got); proven = !!(ge && !ge.bad && ge.id === em.id);
    }
    if (!proven && (!acct || !acct.vh)) return bad(res, 404, 'need_verify', 'Confirm your email first.');
    if (!proven && acct.vh !== h('ver|' + ver)) {
      it.n++; if (it.n >= 10) it.until = Date.now() + 30 * 60e3; ipTries.set(ip, it);
      await wait(700);
      return bad(res, 401, 'need_verify', 'Confirm your email first.');
    }
    if (acct && acct.totp && !proven) { const st = readToken(body.stoken); if (!st || st.tv !== (acct.tv || 0)) return bad(res, 401, 'need_2fa', 'Two-step verification needed.'); }
    const syncId = crypto.createHash('sha256').update('cc-sync-id:v2:' + raw).digest('hex');
    // Remember the deletion: that email (and the browser that made it) waits 7 days.
    await writeJ(`gone/${eid}.json`, { at: Date.now() });
    await Promise.all([delJ(`sync/${syncId}.json`), delJ(`sync2fa/${syncId}.json`), delJ(`acct/${eid}.json`), delJ(`otp/${eid}.json`), clerkDeleteEmail(raw)]);
    return res.status(200).json({ ok: true });
  }

  if (op === 'login' || op === 'setver') {
    // login: email + check value -> AI sign-in.  setver: after a password change.
    const ver = String(body.ver || '');
    if (!/^[a-f0-9]{64}$/.test(ver)) return bad(res, 400, 'bad_ver', 'Something went wrong. Refresh the page and try again.');
    let path;
    if (op === 'setver') {
      const t = readToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      if (!t) return bad(res, 401, 'signed_out', 'Please sign in again.');
      path = `acct/${t.a}.json`;
      const acct = await readJ(path);
      if (!acct || acct.v !== t.v) return bad(res, 401, 'signed_out', 'Please sign in again.');
      if (acct.vh && acct.vh !== h('ver|' + String(body.oldVer || ''))) return bad(res, 401, 'bad_password', 'Your old password didn’t match.');
      if (acct.vh === h('ver|' + ver)) return bad(res, 400, 'same_password', 'That’s already your password. Pick a different one.');
      acct.vh = h('ver|' + ver); await writeJ(path, acct);
      return res.status(200).json({ ok: true });
    }
    const ip = ipOf(req), it = ipTries.get(ip) || { n: 0, until: 0 };
    if (it.until > Date.now()) return bad(res, 429, 'locked', 'Too many tries. Try again later.');
    const em = cleanEmail(body.email);
    if (!em || em.bad) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
    const eid = h('email|' + em.id, 32);
    const acct = await readJ(`acct/${eid}.json`);
    if (!acct || !acct.vh) return bad(res, 404, 'need_verify', 'Confirm your email once to use the AI.');
    if (acct.totp) { const st = readToken(body.stoken); if (!st || st.s !== syncIdOf(String(body.email || '').trim().toLowerCase()) || st.tv !== (acct.tv || 0)) return bad(res, 401, 'need_2fa', 'Two-step verification needed.'); }
    if (acct.vh !== h('ver|' + ver)) {
      it.n++; if (it.n >= 10) it.until = Date.now() + 30 * 60e3; ipTries.set(ip, it);
      await wait(700);
      return bad(res, 401, 'need_verify', 'Confirm your email once to use the AI.');
    }
    ipTries.delete(ip);
    if (acct.em !== em.shown) { acct.em = em.shown; await writeJ(`acct/${eid}.json`, acct); }
    const token = signToken({ a: eid, v: acct.v, exp: Date.now() + 30 * 864e5 });
    return res.status(200).json({ token, email: em.shown, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
  }

  // A banned account stays signed in and sees a ban screen. It can ask how long is left and send one appeal per ban.
  if (op === 'ban_status' || op === 'appeal') {
    const t = readToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!t) return bad(res, 401, 'signed_out', 'Please sign in again.');
    const path = `acct/${t.a}.json`, acct = await readJ(path);
    if (!acct || acct.v !== t.v) return bad(res, 401, 'signed_out', 'Please sign in again.');
    const b = banInfo(acct);
    if (op === 'appeal') {
      if (!b) return bad(res, 400, 'not_banned', 'Your account isn’t banned.');
      if (acct.appeal && acct.appeal.ban === acct.ban.at) return bad(res, 400, 'already', acct.appeal.status === 'denied' ? 'Your appeal was denied. Wait until your ban ends.' : 'You already sent an appeal for this ban.');
      const text = String(body.text || '').trim().slice(0, 600);
      if (text.length < 5) return bad(res, 400, 'too_short', 'Write a little about why you should be unbanned early.');
      acct.appeal = { text, at: Date.now(), status: 'pending', ban: acct.ban.at };
      await writeJ(path, acct);
    }
    const ap = acct.appeal && b && acct.appeal.ban === (acct.ban && acct.ban.at) ? { status: acct.appeal.status, at: acct.appeal.at } : null;
    return res.status(200).json({ banned: !!b, until: (b && b.until) || 0, appeal: ap });
  }

  if (op === 'me') {
    const t = readToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!t) return bad(res, 401, 'signed_out', 'Please sign in again.');
    const acct = await readJ(`acct/${t.a}.json`);
    if (!acct || acct.v !== t.v) return bad(res, 401, 'signed_out', 'Please sign in again.');
    return res.status(200).json({ banned: !!banInfo(acct), banUntil: (banInfo(acct) || {}).until || 0, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(t.a) ? 'owner' : (acct.plan || 'free') });
  }

  if (op === 'precheck' || op === 'clerk') {
    // Clerk sends and checks the email code. precheck: is this device allowed a new account?
    // clerk: the browser hands over Clerk's sign-in token; we confirm it and make or link the account.
    if (!clerkReady()) return bad(res, 503, 'no_mail', 'Accounts aren’t open yet.');
    const em = cleanEmail(body.email);
    if (!em) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
    if (em.bad) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
    if (await isTempLive(em.dom)) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
    if (!await canReceiveMail(em.dom)) return bad(res, 400, 'no_mx', 'That email address can’t receive mail. Check for typos.');
    const d = deviceKeys(req);
    const isNewProv = !knownProvider(em.dom) && !isOwnerId(h('email|' + em.id, 32));
    if (!d.ok) return bad(res, 400, 'no_device', 'Your browser didn’t send enough info. Turn off strict privacy blocking for this site and try again.');
    const eid = h('email|' + em.id, 32), acctPath = `acct/${eid}.json`;
    let acct = await readJ(acctPath), made = false;
    if (!acct && isNewProv) return bad(res, 400, 'provider', PROVMSG);
    const full = async () => { const [a1, b1] = await Promise.all([readJ(`dev/${d.dev}.json`), readJ(`dev/${d.hw}.json`)]); return [a1 || {}, b1 || {}, await netBlock(req)]; };
    if (!acct) { const why = await markBlocks(req, eid); if (why) return bad(res, 403, 'device_full', why); }
    { const w = !acct && await goneBlocks(eid); if (w) return bad(res, 403, 'deleted_recently', w); }
    if (op === 'precheck') {
      if (acct && acct.dk) return bad(res, 409, 'use_oauth', 'This email signs in with Google or Apple. Use that button instead.');
      if (!acct && !isOwnerId(eid)) { const why = (await full())[2]; if (why) return bad(res, 403, 'device_full', why); }
      if (!acct) { const [ie] = await invCheck(eid, body.invite, em.id); if (ie) return bad(res, 403, ie[0], ie[1]); }
      return res.status(200).json({ ok: true, isNew: !acct });
    }
    let got = null;
    try { got = await clerkEmail(body.token); } catch { return bad(res, 502, 'clerk_down', 'Couldn’t check your sign-in. Try again.'); }
    const ge = got && cleanEmail(got);
    if (!ge || ge.bad || ge.id !== em.id) return bad(res, 401, 'clerk_bad', 'That email couldn’t be confirmed. Try again.');
    const ver = /^[a-f0-9]{64}$/.test(String(body.ver || '')) ? String(body.ver) : '';
    if (!acct) {
      const [A, B, isFull] = await full();
      if (isFull && !isOwnerId(eid)) return bad(res, 403, 'device_full', isFull);
      const [ie, inv] = await invCheck(eid, body.invite, em.id); if (ie) return bad(res, 403, ie[0], ie[1]);
      acct = { v: 1, plan: 'free', created: Date.now(), day: today(), n: 0, em: em.shown }; made = true;
      if (ver) acct.vh = h('ver|' + ver);
      if (!isOwnerId(eid)) acct.ramp = 1;
      if (inv) acct.by = await invUse(inv, eid);
      bump(A, eid); bump(B, eid);
      if (!isOwnerId(eid)) await netBump(req);
      await Promise.all([writeJ(acctPath, acct), writeJ(`dev/${d.dev}.json`, A), writeJ(`dev/${d.hw}.json`, B)]);
    } else if (ver) { acct.vh = h('ver|' + ver); await writeJ(acctPath, acct); }
    if (acct.em !== em.shown) { acct.em = em.shown; await writeJ(acctPath, acct); }
    const token = signToken({ a: eid, v: acct.v, exp: Date.now() + 30 * 864e5 });
    return res.status(200).json({ token, dmark: made ? newMark(eid) : undefined, email: em.shown, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
  }

  if (op !== 'start' && op !== 'verify') return bad(res, 400, 'bad_op', 'Something went wrong. Refresh the page and try again.');
  if (!mailReady()) return bad(res, 503, 'no_mail', 'Accounts aren’t open yet — the site owner still needs to set up email.');
  const em = cleanEmail(body.email);
  if (!em) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
  if (em.bad) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
  if (await isTempLive(em.dom)) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
    if (!await canReceiveMail(em.dom)) return bad(res, 400, 'no_mx', 'That email address can’t receive mail. Check for typos.');
  const d = deviceKeys(req);
  if (!d.ok) return bad(res, 400, 'no_device', 'Your browser didn’t send enough info. Turn off strict privacy blocking for this site and try again.');
  const ip = ipOf(req), eid = h('email|' + em.id, 32);
  if (!knownProvider(em.dom) && !isOwnerId(eid) && !(await readJ(`acct/${eid}.json`))) return bad(res, 400, 'provider', PROVMSG);
  const otpPath = `otp/${eid}.json`, acctPath = `acct/${eid}.json`;

  if (op === 'start') {
    const now = Date.now();
    const daily = (await readJ(`day/${today()}.json`)) || {};
    const ipk = h('ip|' + ip, 16), ipCodes = (daily.codes || {})[ipk] || 0;
    // Generous, so a whole class on school Wi-Fi can sign in; new accounts are limited separately (20 per Wi-Fi per 24 h).
    if (ipCodes >= 60 && !isOwnerId(eid)) return bad(res, 429, 'too_many', 'Too many sign-in codes from this network today. Try again tomorrow.');
    const otp = (await readJ(otpPath)) || {};
    const recent = (otp.sent || []).filter(t => now - t < 3600e3);
    if (recent.length >= 3) return bad(res, 429, 'too_many', 'Too many codes for this email. Wait an hour and try again.');
    const existing = await readJ(acctPath);
    if (!existing) { const why = await markBlocks(req, eid); if (why) return bad(res, 403, 'device_full', why); }
    { const w = !existing && await goneBlocks(eid); if (w) return bad(res, 403, 'deleted_recently', w); }
    if (!existing && !isOwnerId(eid)) {
      const [a, b] = await Promise.all([readJ(`dev/${d.dev}.json`), readJ(`dev/${d.hw}.json`)]);
      const why = await netBlock(req);
      if (why) return bad(res, 403, 'device_full', why);
      const [ie] = await invCheck(eid, body.invite, em.id); if (ie) return bad(res, 403, ie[0], ie[1]);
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
  const ver = /^[a-f0-9]{64}$/.test(String(body.ver || '')) ? String(body.ver) : '';
  let acct = await readJ(acctPath), made = false;
  if (acct && ver) { acct.vh = h('ver|' + ver); await writeJ(acctPath, acct); }
  { const w = !acct && await goneBlocks(eid); if (w) return bad(res, 403, 'deleted_recently', w); }
  if (!acct) {
    acct = { v: 1, plan: 'free', created: Date.now(), day: today(), n: 0, em: em.shown }; made = true;
    if (ver) acct.vh = h('ver|' + ver);
    const [a, b] = await Promise.all([readJ(`dev/${d.dev}.json`), readJ(`dev/${d.hw}.json`)]);
    const A = a || {}, B = b || {};
    if (!isOwnerId(eid)) { const why = await netBlock(req); if (why) return bad(res, 403, 'device_full', why); }
    const [ie, inv] = await invCheck(eid, body.invite, em.id); if (ie) return bad(res, 403, ie[0], ie[1]);
    if (!isOwnerId(eid)) acct.ramp = 1;
    if (inv) acct.by = await invUse(inv, eid);
    bump(A, eid); bump(B, eid);
    if (!isOwnerId(eid)) await netBump(req);
    await Promise.all([writeJ(acctPath, acct), writeJ(`dev/${d.dev}.json`, A), writeJ(`dev/${d.hw}.json`, B)]);
  }
  if (acct.em !== em.shown) { acct.em = em.shown; await writeJ(acctPath, acct); }
  const token = signToken({ a: eid, v: acct.v, exp: Date.now() + 30 * 864e5 });
  return res.status(200).json({ token, dmark: made ? newMark(eid) : undefined, email: em.shown, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
}
