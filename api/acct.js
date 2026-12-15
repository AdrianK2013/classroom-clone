// AI accounts = the site accounts. New accounts confirm their email once with a 6-digit code.
// After that, signing into the site (email + password) also signs into the AI: the browser sends a
// one-way "check value" made from the password — never the password itself — and the server compares it.
// New accounts need the site owner's OK: a sign-up first sends a request to join (dev panel → Requests), and
// once the owner accepts it the sign-up carries on. Each email can send 5 requests to join in 10 minutes, then
// it waits 30 minutes. Other limits: email codes expire in 10 minutes, 5 wrong tries per code, a few codes per
// email per hour.
import crypto from 'node:crypto';
import { sharesGone, env, isTempLive, delJ, b32, totpCheck, seal, unseal, syncIdOf, clerkDeleteEmail, mailReady, siteMailReady, clerkReady, clerkEmail, emailProof, banInfo, PBANMSG, canReceiveMail, isOwnerId, planInfo, readJ, writeJ, h, signToken, readToken, ipOf, cleanEmail, sendCode, today, msgsFor, nameOk, nameKey, nameFree, note, rudeText, devLabel, devAdd, devSeen, authAcct, acctToken, devRead, withStore } from '../lib/core.js';

const ipTries = new Map();
// A permanently banned email can never make an account again.
const pbanBlocks = async eid => (!isOwnerId(eid) && await readJ(`pban/${eid}.json`)) ? PBANMSG : null;
// ---------- joining: the owner accepts each new account ----------
// A new sign-up first sends a request to join (req/<email id>.json). Nothing is emailed and no account is made
// until the owner accepts it in the dev panel; then the sign-up goes through. The owner never needs an OK.
// [error, request] for a new account
const joinCheck = async eid => {
  if (isOwnerId(eid)) return [null, null];
  const r = await readJ(`req/${eid}.json`);
  if (r && r.status === 'given') return [null, r];
  return [['need_invite', 'The site owner needs to accept you first.'], null];
};
// The account was made, so the OK is used up: after deleting the account, coming back needs a new OK.
const joinUse = async (eid, r) => { if (!r) return null; Object.assign(r, { status: 'joined', joinedAt: Date.now() }); await writeJ(`req/${eid}.json`, r); return r.by || null; };
// What a browser that asked to join sees.
const reqView = r => ({ status: ['given', 'declined', 'joined'].includes(r.status) ? r.status : 'pending' });
export { isTrusted, newTrust };
// A signed-in device checking in. Tokens from before devices were listed get a device; tokens with under
// 23 days left get a fresh one, so a device you keep using stays signed in. Returns a new token or undefined.
async function devToken(req, body, Au) {
  const { t, acct, D } = Au, label = devLabel(body.dn, req.headers['user-agent']);
  if (!t.d) return acctToken(t.a, acct, await devAdd(t.a, label, '', h('olddev|' + String(req.headers.authorization || ''), 12).replace(/[^A-Za-z0-9]/g, 'x')));
  await devSeen(t.a, t, label, D).catch(() => {});
  if (t.exp - Date.now() < 23 * 864e5) return acctToken(t.a, acct, t.d);
}
// ---------- "Trust this browser" ----------
// After a second step (email code or authenticator) the browser can be trusted for 1, 7 or 30 days: it then skips
// the second step on this account. Turning two-step off/on (tv changes) or "Stop trusting" cancels every trusted browser.
const TRUST_DAYS = [1, 7, 30];
const isTrusted = (acct, eid, tok) => { const t = readToken(tok); return !!(t && t.k === 'trust' && t.a === eid && t.tv === (acct.tv || 0) && (acct.trust || []).includes(t.n)); };
// The browser sends every trusted-browser token it has (it may not know the Google/Apple email yet).
const trustOf = body => [body.trust, ...(Array.isArray(body.trusts) ? body.trusts : [])].filter(x => typeof x === 'string' && x).slice(0, 8);
const isTrustedAny = (acct, eid, body) => trustOf(body).some(x => isTrusted(acct, eid, x));
const newTrust = (acct, eid, days) => {
  if (!TRUST_DAYS.includes(Number(days))) return undefined;
  const n = crypto.randomBytes(9).toString('base64url');
  acct.trust = [...(acct.trust || []).slice(-29), n];              // the last 30 trusted browsers
  return signToken({ k: 'trust', a: eid, tv: acct.tv || 0, n, exp: Date.now() + Number(days) * 864e5 });
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const bad = (res, s, type, message) => res.status(s).json({ error: { type, message } });
// Too many sign-up requests: each email gets 5 in 10 minutes, then has to wait 30 minutes.
const TRY_N = 5, TRY_WIN = 10 * 60e3, TRY_WAIT = 30 * 60e3;
const tooMany = (res, left) => { const m = Math.max(1, Math.ceil(left / 60e3)); return bad(res, 429, 'too_many', `Too many sign-up requests. Try again in ${m} minute${m === 1 ? '' : 's'}.`); };

export async function acctLeft(acct) {
  return Math.max(0, msgsFor(acct) - (acct.day === today() ? acct.n || 0 : 0));
}

export default withStore(async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const e = env();
  if (!e.key) return bad(res, 503, 'not_configured', 'The AI server isn’t set up yet.');

  if (req.method === 'GET') {
    return res.status(200).json({ accounts: mailReady(), clerk: clerkReady() ? env().clerkPk : '', sitemail: siteMailReady(), plans: planInfo() });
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
    if (acct.totp && isTrustedAny(acct, eid, body)) stoken = signToken({ s: sid, tv: acct.tv || 0, exp: Date.now() + 60 * 864e5 });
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
    let acct = await readJ(path);
    if (acct && !acct.dk) return bad(res, 409, 'use_password', 'This email already has an account with a password. Sign in with your email and password instead.');
    if (pre && (!acct || pre.o !== eid)) return bad(res, 401, 'expired', 'That took too long. Sign in again.');
    { const w = !acct && await pbanBlocks(eid); if (w) return bad(res, 403, 'banned', w); }
    if (!acct) {
      if (await readJ(`sync/${sid}.json`)) return bad(res, 409, 'use_password', 'This email already has an account with a password. Sign in with your email and password instead.');
      // No OK yet: tell the page which (Google/Apple-checked) email to send the request to join for.
      const [ie, jr] = await joinCheck(eid); if (ie) return res.status(403).json({ error: { type: ie[0], message: ie[1] }, email: raw });
      const dk = crypto.randomBytes(32).toString('base64');
      acct = { v: 1, plan: 'free', created: Date.now(), day: today(), n: 0, dk: seal(dk), via: 'oauth', em: raw };
      acct.vh = h('ver|' + crypto.createHash('sha256').update('cc-ai-ver:v1:' + Buffer.from(dk, 'base64').toString('hex')).digest('hex'));
      if (jr) acct.by = await joinUse(eid, jr);
      await Promise.all([writeJ(path, acct), !isOwnerId(eid) && note('acct', `${raw} finished signing up (with ${/icloud|privaterelay|me\.com/.test(raw) ? 'Apple' : 'Google or Apple'})`)]);
    }
    let stoken, trust;
    if (acct.totp && isTrustedAny(acct, eid, body)) stoken = signToken({ s: sid, tv: acct.tv || 0, exp: Date.now() + 60 * 864e5 });
    else if (acct.totp) {                          // two-step verification is on for this account
      const c = String(body.code || '').trim().toLowerCase().replace(/[\s-]/g, '');
      if (!c) return res.status(401).json({ error: { type: 'need_2fa', message: 'Enter the code from your authenticator app.' }, email: raw, ptoken: signToken({ o: eid, e: raw, exp: Date.now() + 10 * 60e3 }) });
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
    const token = acctToken(eid, acct, await devAdd(eid, devLabel(body.dn, req.headers['user-agent']), body.pd));
    return res.status(200).json({ email: raw, sid, dk: unseal(acct.dk), token, stoken, trust, left: await acctLeft(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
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
    if (op === 'sync2fa' && acct.totp && isTrustedAny(acct, eid, body)) return res.status(200).json({ stoken: token(), codesLeft: (acct.rc || []).length });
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
    if (acct) await nameFree(Object.assign({ id: eid }, acct)).catch(() => {});
    if (acct && !isOwnerId(eid)) await note('del', `${raw} deleted their account`);
    await Promise.all([delJ(`sync/${syncId}.json`), delJ(`sync2fa/${syncId}.json`), delJ(`acct/${eid}.json`), delJ(`otp/${eid}.json`), delJ(`devices/${eid}.json`), sharesGone(eid), clerkDeleteEmail(raw)]);
    return res.status(200).json({ ok: true });
  }

  if (op === 'login' || op === 'setver') {
    // login: email + check value -> AI sign-in.  setver: after a password change.
    const ver = String(body.ver || '');
    if (!/^[a-f0-9]{64}$/.test(ver)) return bad(res, 400, 'bad_ver', 'Something went wrong. Refresh the page and try again.');
    let path;
    if (op === 'setver') {
      const Au = await authAcct(req); if (Au.err) return bad(res, ...Au.err);
      path = Au.path; const acct = Au.acct;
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
    const token = acctToken(eid, acct, await devAdd(eid, devLabel(body.dn, req.headers['user-agent']), body.pd));
    return res.status(200).json({ token, email: em.shown, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
  }

  // A banned account stays signed in and sees a ban screen. It can ask how long is left and send one appeal per ban.
  // ---------- your name: letters only, and nobody else can have the same first + last name ----------
  if (op === 'name_set') {
    const Au = await authAcct(req); if (Au.err) return bad(res, ...Au.err);
    const { t, acct, path } = Au;
    const first = String(body.first || '').normalize('NFC').trim(), last = String(body.last || '').normalize('NFC').trim();
    if (!nameOk(first) || !nameOk(last)) return bad(res, 400, 'bad_name', 'Use letters only for your first and last name (A–Z; accents like é are OK).');
    const k = nameKey(first, last), np = `name/${k}.json`, cur = await readJ(np);
    if (cur && cur.a !== t.a) {                       // someone has it — unless that account is gone or renamed since
      const other = await readJ(`acct/${cur.a}.json`);
      if (other && other.nm === k) return bad(res, 409, 'name_taken', 'That name is already taken.');
    }
    if (!cur || cur.a !== t.a) await writeJ(np, { a: t.a, at: Date.now() });
    if (acct.nm !== k) { if (acct.nm) await nameFree(Object.assign({ id: t.a }, acct)).catch(() => {}); acct.nm = k; await writeJ(path, acct); }
    return res.status(200).json({ ok: true });
  }

  if (op === 'ban_status' || op === 'appeal') {
    const Au = await authAcct(req); if (Au.err) return bad(res, ...Au.err);
    const { t, acct, path } = Au;
    if (op === 'ban_status') await devSeen(t.a, t, devLabel(body.dn, req.headers['user-agent']), Au.D).catch(() => {});
    const b = banInfo(acct);
    if (op === 'appeal') {
      if (!b) return bad(res, 400, 'not_banned', 'Your account isn’t banned.');
      if (acct.appeal && acct.appeal.ban === acct.ban.at) return bad(res, 400, 'already', acct.appeal.status === 'denied' ? 'Your appeal was denied. Wait until your ban ends.' : 'You already sent an appeal for this ban.');
      const text = String(body.text || '').trim().slice(0, 600);
      if (text.length < 5) return bad(res, 400, 'too_short', 'Write a little about why you should be unbanned early.');
      if (rudeText(text)) { await note('appeal', `${acct.em || 'Someone'} tried to send a rude ban appeal (it was blocked)`, 10 * 60e3); return bad(res, 400, 'rude', 'Your appeal can’t have rude or inappropriate words. Please rewrite it.'); }
      acct.appeal = { text, at: Date.now(), status: 'pending', ban: acct.ban.at };
      await Promise.all([writeJ(path, acct), note('appeal', `${acct.em || 'Someone'} sent a ban appeal`)]);
    }
    const ap = acct.appeal && b && acct.appeal.ban === (acct.ban && acct.ban.at) ? { status: acct.appeal.status, at: acct.appeal.at, reason: acct.appeal.reason || '' } : null;
    return res.status(200).json({ banned: !!b, until: (b && b.until) || 0, appeal: ap });
  }

  // ---------- devices signed in to this account (Settings → Account) ----------
  if (op === 'devices' || op === 'dev_out') {
    const Au = await authAcct(req); if (Au.err) return bad(res, ...Au.err);
    const token = await devToken(req, body, Au), t = token ? readToken(token) : Au.t, D = token ? await devRead(t.a) : Au.D;
    D.l = D.l || [];
    if (op === 'dev_out') {
      if (body.all) {                      // every device except this one
        D.cut = Date.now(); D.keep = t.d;
        D.out = [...(D.out || []), ...D.l.filter(x => x.d !== t.d).map(x => x.d)].slice(-100);
        D.l = D.l.filter(x => x.d === t.d);
      } else {
        const d = body.d === 'me' ? t.d : String(body.d || '');
        if (!/^[A-Za-z0-9_-]{12}$/.test(d)) return bad(res, 400, 'bad_request', 'Something went wrong. Refresh the page and try again.');
        D.l = D.l.filter(x => x.d !== d); D.out = [...(D.out || []).filter(x => x !== d), d].slice(-100);
      }
      await writeJ(`devices/${t.a}.json`, D);
      if (body.d === 'me') return res.status(200).json({ ok: true });
    }
    const now = Date.now();
    const devices = D.l.filter(x => now - x.seen < 31 * 864e5).map(x => ({ d: x.d, n: x.n, at: x.at, seen: x.d === t.d ? now : x.seen, cur: x.d === t.d }))
      .sort((a, b) => (b.cur - a.cur) || (b.seen - a.seen));
    return res.status(200).json({ token, devices });
  }

  if (op === 'me') {
    const Au = await authAcct(req); if (Au.err) return bad(res, ...Au.err);
    const { t, acct } = Au, token = await devToken(req, body, Au);
    return res.status(200).json({ token, banned: !!banInfo(acct), banUntil: (banInfo(acct) || {}).until || 0, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(t.a) ? 'owner' : (acct.plan || 'free') });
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
    const eid = h('email|' + em.id, 32), acctPath = `acct/${eid}.json`;
    let acct = await readJ(acctPath);
    { const w = !acct && await pbanBlocks(eid); if (w) return bad(res, 403, 'banned', w); }
    if (op === 'precheck') {
      if (acct && acct.dk) return bad(res, 409, 'use_oauth', 'This email signs in with Google or Apple. Use that button instead.');
      if (!acct) { const [ie] = await joinCheck(eid); if (ie) return bad(res, 403, ie[0], ie[1]); }
      return res.status(200).json({ ok: true, isNew: !acct });
    }
    let got = null;
    try { got = await clerkEmail(body.token); } catch { return bad(res, 502, 'clerk_down', 'Couldn’t check your sign-in. Try again.'); }
    const ge = got && cleanEmail(got);
    if (!ge || ge.bad || ge.id !== em.id) return bad(res, 401, 'clerk_bad', 'That email couldn’t be confirmed. Try again.');
    const ver = /^[a-f0-9]{64}$/.test(String(body.ver || '')) ? String(body.ver) : '';
    if (!acct) {
      const [ie, jr] = await joinCheck(eid); if (ie) return bad(res, 403, ie[0], ie[1]);
      acct = { v: 1, plan: 'free', created: Date.now(), day: today(), n: 0, em: em.shown };
      if (ver) acct.vh = h('ver|' + ver);
      if (jr) acct.by = await joinUse(eid, jr);
      await Promise.all([writeJ(acctPath, acct), !isOwnerId(eid) && note('acct', `${em.shown} finished signing up`)]);
    } else if (ver) { acct.vh = h('ver|' + ver); await writeJ(acctPath, acct); }
    if (acct.em !== em.shown) { acct.em = em.shown; await writeJ(acctPath, acct); }
    const token = acctToken(eid, acct, await devAdd(eid, devLabel(body.dn, req.headers['user-agent']), body.pd));
    return res.status(200).json({ token, email: em.shown, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
  }

  // ---------- asking to join ----------
  // A new sign-up sends a request to join. Nothing is emailed and no account is made until the owner accepts it
  // in the dev panel. The asking browser gets a random id (rid) to check back with. An accepted email still has
  // to pass its sign-up code (or Google/Apple), so knowing someone was accepted is no use to anyone else.
  if (op === 'inv_ask' || op === 'inv_check') {
    const em = cleanEmail(body.email);
    if (!em) return bad(res, 400, 'bad_email', 'Enter a valid email.');
    const eid = h('email|' + em.id, 32), path = `req/${eid}.json`;
    if (op === 'inv_check') {
      const rid = String(body.rid || ''), r = /^[a-f0-9]{32}$/.test(rid) ? await readJ(path) : null;
      if (!r || !(r.rids || []).includes(rid)) return res.status(200).json({ status: 'gone' });
      return res.status(200).json(reqView(r));
    }
    if (em.bad || await isTempLive(em.dom)) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
    if (!await canReceiveMail(em.dom)) return bad(res, 400, 'no_mx', 'That email address can’t receive mail. Check for typos.');
    if (isOwnerId(eid)) return res.status(200).json({ status: 'free' });   // the owner never needs an OK
    if (await readJ(`acct/${eid}.json`)) return bad(res, 409, 'has_account', 'That email already has an account. Sign in instead.');
    { const w = await pbanBlocks(eid); if (w) return bad(res, 403, 'banned', w); }
    const now = Date.now();
    let r = await readJ(path);
    // Too many sign-up requests: each email gets 5 in 10 minutes, then waits 30 minutes (every press of Continue
    // counts; checking back on a waiting request doesn't). Someone the owner already accepted is never stopped.
    const given = !!r && r.status === 'given';
    let tries = [];
    if (!given) {
      if (r && (r.waitUntil || 0) > now) return tooMany(res, r.waitUntil - now);
      tries = ((r && r.tries) || []).filter(t => now - t < TRY_WIN);
      if (r && tries.length >= TRY_N) { r.tries = []; r.waitUntil = now + TRY_WAIT; await Promise.all([writeJ(path, r), note('spam', `${em.shown} sent too many sign-up requests and has to wait 30 minutes`)]); return tooMany(res, TRY_WAIT); }
      tries.push(now);
    }
    // The owner said no: they can ask again after a day.
    if (r && r.status === 'declined' && now - (r.doneAt || 0) < 864e5) {
      r.tries = tries; delete r.waitUntil; await writeJ(path, r);
      return res.status(200).json({ status: 'declined', mail: siteMailReady() });
    }
    const fresh = !r || r.status === 'declined' || r.status === 'joined';
    if (fresh) r = { em: em.shown, id: em.id, at: now, n: 0, rids: [], status: 'pending' };   // joined = that account was deleted since
    const rid = crypto.randomBytes(16).toString('hex');
    r.rids = [...(r.rids || []).slice(-4), rid]; r.n = (r.n || 0) + 1; r.last = now; r.em = em.shown;
    if (!given) { r.tries = tries; delete r.waitUntil; r.via = ['google', 'apple', 'sso'].includes(body.via) ? body.via : ''; }   // asked with Google/Apple or email
    await Promise.all([writeJ(path, r), fresh && note('req', `${em.shown} wants to join`)]);
    return res.status(200).json(Object.assign({ rid, mail: siteMailReady() }, reqView(r)));
  }

  if (op !== 'start' && op !== 'verify') return bad(res, 400, 'bad_op', 'Something went wrong. Refresh the page and try again.');
  if (!mailReady()) return bad(res, 503, 'no_mail', 'Accounts aren’t open yet — the site owner still needs to set up email.');
  const em = cleanEmail(body.email);
  if (!em) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
  if (em.bad) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
  if (await isTempLive(em.dom)) return bad(res, 400, 'disposable', 'Please use a real email address, not a throwaway one.');
    if (!await canReceiveMail(em.dom)) return bad(res, 400, 'no_mx', 'That email address can’t receive mail. Check for typos.');
  const ip = ipOf(req), eid = h('email|' + em.id, 32);
  const otpPath = `otp/${eid}.json`, acctPath = `acct/${eid}.json`;

  if (op === 'start') {
    const now = Date.now();
    const daily = (await readJ(`day/${today()}.json`)) || {};
    const ipk = h('ip|' + ip, 16), ipCodes = (daily.codes || {})[ipk] || 0;
    // Generous, so a whole class on school Wi-Fi can sign in.
    if (ipCodes >= 60 && !isOwnerId(eid)) return bad(res, 429, 'too_many', 'Too many sign-in codes from this network today. Try again tomorrow.');
    const otp = (await readJ(otpPath)) || {};
    const recent = (otp.sent || []).filter(t => now - t < 3600e3);
    if (recent.length >= 3) return bad(res, 429, 'too_many', 'Too many codes for this email. Wait an hour and try again.');
    const existing = await readJ(acctPath);
    { const w = !existing && await pbanBlocks(eid); if (w) return bad(res, 403, 'banned', w); }
    if (!existing) { const [ie] = await joinCheck(eid); if (ie) return bad(res, 403, ie[0], ie[1]); }
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    try { await sendCode(em.shown, code); } catch (e) { await note('mail', `Sign-up code emails aren’t sending (tried ${em.shown}): ${String((e && e.message) || e).slice(0, 90)}`, 3600e3); return bad(res, 502, 'mail_failed', 'Couldn’t send the email. Check the address and try again.'); }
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
  let acct = await readJ(acctPath);
  if (acct && ver) { acct.vh = h('ver|' + ver); await writeJ(acctPath, acct); }
  { const w = !acct && await pbanBlocks(eid); if (w) return bad(res, 403, 'banned', w); }
  if (!acct) {
    acct = { v: 1, plan: 'free', created: Date.now(), day: today(), n: 0, em: em.shown };
    if (ver) acct.vh = h('ver|' + ver);
    const [ie, jr] = await joinCheck(eid); if (ie) return bad(res, 403, ie[0], ie[1]);
    if (jr) acct.by = await joinUse(eid, jr);
    await Promise.all([writeJ(acctPath, acct), !isOwnerId(eid) && note('acct', `${em.shown} finished signing up`)]);
  }
  if (acct.em !== em.shown) { acct.em = em.shown; await writeJ(acctPath, acct); }
  const token = acctToken(eid, acct, await devAdd(eid, devLabel(body.dn, req.headers['user-agent']), body.pd));
  return res.status(200).json({ token, email: em.shown, left: await acctLeft(acct), msgs: msgsFor(acct), plan: isOwnerId(eid) ? 'owner' : (acct.plan || 'free') });
});
