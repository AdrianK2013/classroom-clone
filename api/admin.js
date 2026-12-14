// The site owner's dev panel (server side).
//
// Security:
//  - Only the owner's account (OWNER_EMAIL) can use it. Every request needs the owner's sign-in token AND a
//    dev-panel token, and both are checked here on the server, so nothing in the browser can fake it.
//  - Opening the panel needs the owner's password every time (an email code if the account signs in with
//    Google/Apple and has no password). The browser locks the panel after 5 minutes away or idle, and on refresh.
//  - Invite codes are never sent to the browser as text unless you press Reveal: it gets a private id for each one.
//  - Wrong passwords and codes count towards a lock (5 wrong = 15 minutes), plus a per-network limit.
//  - Everything done in the panel is written to an activity log.
//  - People without an invite code can ask for one; their requests show up here (give a code, or dismiss).
import { list } from '@vercel/blob';
import { invNewCode } from './acct.js';
import { env, readJ, writeJ, h, signToken, readToken, isOwnerId, cleanEmail, emailProof, delJ, syncIdOf, clerkDeleteEmail, banInfo, today, msgsFor, siteMailReady, mailKind, sendInvite, sendTest } from '../lib/core.js';

const PANEL_MS = 12 * 3600e3;   // the browser also locks it after 5 minutes away or idle, and on refresh
const bad = (res, status, type, message) => res.status(status).json({ error: { type, message } });
const wait = ms => new Promise(r => setTimeout(r, ms));
const ipOf = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
const tries = new Map();   // per network: wrong codes

const LOG = 'admin/log.json';
async function logIt(what) {
  const l = (await readJ(LOG)) || [];
  l.unshift({ at: Date.now(), what });
  await writeJ(LOG, l.slice(0, 300)).catch(() => {});
}

// Every blob under a folder (follows pages).
async function all(prefix) {
  const out = []; let cursor;
  do { const r = await list({ prefix, cursor, limit: 1000 }); out.push(...r.blobs.map(b => b.pathname)); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  return out;
}
const idOf = p => p.split('/').pop().replace(/\.json$/, '');

// The owner's account from the normal sign-in token, or null.
async function ownerFrom(req) {
  const t = readToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!t || !t.a || !isOwnerId(t.a)) return null;
  const acct = await readJ(`acct/${t.a}.json`);
  if (!acct || acct.v !== t.v) return null;
  return { eid: t.a, acct, path: `acct/${t.a}.json` };
}

const show = c => c.slice(0, 4) + '-' + c.slice(4);
// This site's address, for links in emails.
const siteOf = req => { const x = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim(); return /^[a-z0-9.-]+(:\d+)?$/i.test(x) ? 'https://' + x : 'https://classroom-rep.vercel.app'; };
const hid = c => h('invh|' + c, 24);              // a code's private id (can't be turned back into the code)
const DOTS = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g;     // codes in old activity entries are hidden too

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return bad(res, 405, 'method', 'POST only');
  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch { return bad(res, 400, 'bad_json', 'Something went wrong.'); }
  const op = String(body.op || '');
  const ip = ipOf(req), it = tries.get(ip) || { n: 0, until: 0 };
  if (it.until > Date.now()) return bad(res, 429, 'locked', 'Too many tries. Wait a while and try again.');

  const own = await ownerFrom(req);
  if (!own) { await wait(400); return bad(res, 403, 'not_owner', 'Only the site owner can open the dev panel.'); }

  // ----- open the panel: needs a fresh authenticator code -----
  if (op === 'open') {
    const { acct, path, eid } = own;
    if ((acct.tlock || 0) > Date.now()) return bad(res, 429, 'locked', 'Too many wrong tries. Wait 15 minutes and try again.');
    const hasPassword = !acct.dk;                 // Google/Apple accounts don't have a password
    let ok = false;
    if (hasPassword) {
      if (body.code !== 'password') return bad(res, 400, 'use_password', 'Enter your password to open the dev panel.');
      const ver = String(body.ver || '');
      ok = /^[a-f0-9]{64}$/.test(ver) && !!acct.vh && acct.vh === h('ver|' + ver);
    } else {
      if (body.code !== 'email') return bad(res, 400, 'use_email', 'Your account signs in with Google or Apple, so it has no password. Use “Email me a code”.');
      const owner = cleanEmail(env().ownerEmail);
      ok = !!(await emailProof(body.eproof, owner && owner.id));
    }
    if (!ok) {
      acct.tf = (acct.tf || 0) + 1; if (acct.tf >= 5) { acct.tlock = Date.now() + 15 * 60e3; acct.tf = 0; }
      await writeJ(path, acct);
      it.n++; if (it.n >= 10) it.until = Date.now() + 30 * 60e3; tries.set(ip, it);
      await logIt(hasPassword ? 'Wrong password when opening the dev panel' : 'Wrong code when opening the dev panel');
      await wait(600);
      return bad(res, 401, hasPassword ? 'bad_password' : 'bad_2fa', hasPassword ? 'That password isn’t right.' : 'That email code didn’t work. Try again.');
    }
    acct.tf = 0; await writeJ(path, acct); tries.delete(ip);
    await logIt('Opened the dev panel');
    return res.status(200).json({ panel: signToken({ k: 'panel', a: eid, v: acct.v, exp: Date.now() + PANEL_MS }), until: Date.now() + PANEL_MS, password: hasPassword });
  }

  // ----- everything else needs the 15-minute panel token too -----
  const p = readToken(String(req.headers['x-panel'] || ''));
  if (!p || p.k !== 'panel' || p.a !== own.eid || p.v !== own.acct.v) return bad(res, 401, 'panel_locked', 'The dev panel locked. Open it again.');

  if (op === 'stats') {
    const e = env();
    const [accts, invs, reqs, day] = await Promise.all([all('acct/'), all('inv/'), all('req/'), readJ(`day/${today()}.json`)]);
    const [recs, codes, asks] = await Promise.all([Promise.all(accts.map(readJ)), Promise.all(invs.map(readJ)), Promise.all(reqs.map(readJ))]);
    return res.status(200).json({
      accounts: recs.filter(Boolean).length,
      banned: recs.filter(a => a && banInfo(a)).length,
      permBanned: (await all('pban/')).length,
      newToday: recs.filter(a => a && Date.now() - (a.created || 0) < 864e5).length,
      newWeek: recs.filter(a => a && Date.now() - (a.created || 0) < 7 * 864e5).length,
      ai: { used: (day && day.free) || 0, cap: e.freeDaily, perAccount: e.freeMsgs },
      appeals: recs.filter(x => x && x.appeal && x.appeal.status === 'pending' && banInfo(x)).length,
      requests: asks.filter(r => r && r.status === 'pending').length,
      mail: mailKind(),
      invites: { unused: codes.filter(c => c && (c.email || c.open) && !c.used && !c.off).length, used: codes.filter(c => c && c.used).length },
    });
  }

  if (op === 'accounts') {
    const paths = await all('acct/');
    const recs = (await Promise.all(paths.map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1]);
    const emailOf = Object.fromEntries(recs.map(([id, a]) => [id, a.em || '']));
    const rows = recs.map(([id, a]) => ({
      id, email: a.em || '', created: a.created || 0, owner: isOwnerId(id), banned: !!banInfo(a), banUntil: (banInfo(a) || {}).until || 0, via: a.via === 'oauth' ? 'Google/Apple' : 'Email',
      invitedBy: a.by ? (emailOf[a.by] || 'a deleted account') : '',
      usedToday: a.day === today() ? a.n || 0 : 0, perDay: isOwnerId(id) ? null : msgsFor(a), twoStep: !!a.totp,
    })).sort((x, y) => y.created - x.created);
    return res.status(200).json({ accounts: rows });
  }

  // ban (for a set number of hours), unban, or ban_perm (forever: the account and its work are deleted,
  // its email can never come back, and all its devices are signed out).
  if (op === 'ban' || op === 'unban' || op === 'ban_perm') {
    const id = String(body.id || '');
    if (!/^[a-f0-9]{32}$/.test(id)) return bad(res, 400, 'bad_id', 'Pick an account.');
    if (isOwnerId(id)) return bad(res, 400, 'owner', 'You can’t ban your own owner account.');
    const hours = Number(body.hours || 0);
    if (op === 'ban' && !(hours >= 1 && hours <= 24 * 366)) return bad(res, 400, 'bad_time', 'Pick how long the ban lasts.');
    // one account, or it and everyone it invited (and everyone they invited...)
    const ids = [id];
    if (body.tree && op !== 'unban') {
      const recs = (await Promise.all((await all('acct/')).map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1]);
      for (let i = 0; i < ids.length; i++) for (const [cid, a] of recs) if (a.by === ids[i] && !ids.includes(cid) && !isOwnerId(cid)) ids.push(cid);
    }
    const names = [];
    for (const cid of ids) {
      const path = `acct/${cid}.json`, a = await readJ(path); if (!a) continue;
      const em = a.em || '', sid = em ? syncIdOf(em) : null;
      if (op === 'ban') {
        const until = Date.now() + hours * 3600e3;
        a.ban = { until, at: Date.now() };                            // they stay signed in and see a ban screen
        await writeJ(path, a); if (sid) await writeJ(`ban/${sid}.json`, { until });
      } else if (op === 'unban') {
        if (a.appeal && a.appeal.status === 'pending') a.appeal.status = 'accepted';
        delete a.ban; await writeJ(path, a); if (sid) await delJ(`ban/${sid}.json`);
      } else {
        await writeJ(`pban/${cid}.json`, { at: Date.now(), em });
        if (sid) { await writeJ(`ban/${sid}.json`, { perm: true }); await delJ(`sync/${sid}.json`); await delJ(`sync2fa/${sid}.json`); }
        await delJ(path);
        if (em) await clerkDeleteEmail(em).catch(() => {});
      }
      names.push(em || 'an account');
    }
    if (!names.length) return bad(res, 404, 'gone', 'That account doesn’t exist anymore.');
    const len = hours < 24 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${Math.round(hours / 24)} day${Math.round(hours / 24) === 1 ? '' : 's'}`;
    await logIt(op === 'ban' ? `Banned ${names.join(', ')} for ${len}` : op === 'unban' ? `Unbanned ${names.join(', ')}` : `Permanently banned ${names.join(', ')}`);
    return res.status(200).json({ ok: true, count: names.length });
  }

  if (op === 'appeals') {
    const recs = (await Promise.all((await all('acct/')).map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1] && x[1].appeal && x[1].appeal.status === 'pending' && banInfo(x[1]) && x[1].appeal.ban === x[1].ban.at);   // only ones still waiting: handled appeals disappear
    const rows = recs.map(([id, a]) => ({ id, email: a.em || '', text: a.appeal.text, at: a.appeal.at, status: a.appeal.status, until: banInfo(a).until || 0 }))
      .sort((x, y) => x.at - y.at);   // oldest first
    return res.status(200).json({ appeals: rows, pending: rows.filter(r => r.status === 'pending').length });
  }
  if (op === 'appeal_deny') {
    const id = String(body.id || ''), path = `acct/${id}.json`, a = /^[a-f0-9]{32}$/.test(id) && await readJ(path);
    if (!a || !a.appeal) return bad(res, 404, 'none', 'That appeal is gone.');
    a.appeal.status = 'denied'; await writeJ(path, a);
    await logIt(`Denied the appeal from ${a.em || 'an account'}`);
    return res.status(200).json({ ok: true });
  }

  if (op === 'invite_make') {
    const raw = String(body.email || '').trim().toLowerCase(), em = cleanEmail(raw);
    if (!em) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
    if (em.bad) return bad(res, 400, 'disposable', 'That’s a throwaway email address.');
    if (await readJ(`acct/${h('email|' + em.id, 32)}.json`)) return bad(res, 400, 'has_account', 'That email already has an account.');
    const c = await invNewCode({ by: own.eid, email: em.id, show: em.shown });
    await logIt(`Made an invite code for ${em.shown}`);
    return res.status(200).json({ id: hid(c), email: em.shown });
  }

  // One-time codes for any email, made in a batch (1 to 20 at a time).
  if (op === 'invite_open') {
    const n = Number(body.count || 1);
    if (!Number.isInteger(n) || n < 1 || n > 20) return bad(res, 400, 'bad_count', 'Pick how many codes to make (1 to 20).');
    const ids = [];
    for (let i = 0; i < n; i++) ids.push(hid(await invNewCode({ by: own.eid, open: true })));
    await logIt(`Made ${n} one-time code${n === 1 ? '' : 's'} (any email)`);
    return res.status(200).json({ ids });
  }

  if (op === 'invites') {
    const recs = (await Promise.all((await all('inv/')).map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1] && (x[1].email || x[1].open));
    const rows = await Promise.all(recs.map(async ([c, r]) => {
      const u = r.used ? await readJ(`acct/${r.used}.json`) : null;
      return { id: hid(c), email: r.show || '', any: !!r.open, made: r.at || 0, status: r.used ? 'used' : r.off ? 'cancelled' : 'unused', usedAt: r.usedAt || 0, usedBy: u ? u.em || '' : '' };
    }));
    return res.status(200).json({ invites: rows.sort((x, y) => y.made - x.made) });
  }

  // The real codes for some ids (when you press Reveal).
  if (op === 'invite_reveal') {
    const want = new Set((Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 200));
    const recs = (await Promise.all((await all('inv/')).map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1] && (x[1].email || x[1].open) && want.has(hid(x[0])));
    return res.status(200).json({ codes: Object.fromEntries(recs.map(([c]) => [hid(c), show(c)])) });
  }

  if (op === 'invite_off') {
    const id = String(body.id || '');
    const hit = /^[a-f0-9]{24}$/.test(id) ? (await all('inv/')).map(idOf).find(c => hid(c) === id) : null;
    const r = hit ? await readJ(`inv/${hit}.json`) : null;
    if (!r) return bad(res, 404, 'no_code', 'That code doesn’t exist.');
    if (r.used) return bad(res, 400, 'used', 'That code was already used.');
    r.off = true; await writeJ(`inv/${hit}.json`, r);
    await logIt(`Cancelled an invite code (${r.show || 'any email'})`);
    return res.status(200).json({ ok: true });
  }

  // Cancel every code that hasn't been used yet.
  if (op === 'invite_off_all') {
    const recs = (await Promise.all((await all('inv/')).map(async pth => [idOf(pth), await readJ(pth)])))
      .filter(x => x[1] && (x[1].email || x[1].open) && !x[1].used && !x[1].off);
    for (let i = 0; i < recs.length; i += 10)   // 10 at a time
      await Promise.all(recs.slice(i, i + 10).map(([c, r]) => writeJ(`inv/${c}.json`, Object.assign(r, { off: true }))));
    if (recs.length) await logIt(`Cancelled all ${recs.length} unused invite code${recs.length === 1 ? '' : 's'}`);
    return res.status(200).json({ ok: true, count: recs.length });
  }

  // ---------- people asking for an invite code ----------
  if (op === 'requests') {
    const now = Date.now(), out = [];
    for (const [id, r] of await Promise.all((await all('req/')).map(async pth => [idOf(pth), await readJ(pth)]))) {
      if (!r) continue;
      if (r.status !== 'pending' && now - (r.doneAt || 0) > 7 * 864e5) { await delJ(`req/${id}.json`); continue; }   // answered over a week ago
      out.push({ id, email: r.em, at: r.at, last: r.last || r.at, n: r.n || 1, status: r.status, doneAt: r.doneAt || 0, mailed: !!r.mailed });
    }
    const waiting = out.filter(r => r.status === 'pending').sort((a, b) => b.last - a.last);
    const answered = out.filter(r => r.status !== 'pending').sort((a, b) => b.doneAt - a.doneAt);
    return res.status(200).json({ requests: [...waiting, ...answered], mail: mailKind() });
  }
  if (op === 'request_give' || op === 'request_dismiss') {
    const id = String(body.id || ''), path = `req/${id}.json`;
    const r = /^[a-f0-9]{32}$/.test(id) ? await readJ(path) : null;
    if (!r) return bad(res, 404, 'gone', 'That request isn’t there anymore.');
    if (r.status !== 'pending') return bad(res, 400, 'answered', r.status === 'given' ? 'You already gave this person a code.' : 'You already dismissed this request.');
    if (op === 'request_dismiss') {
      Object.assign(r, { status: 'declined', doneAt: Date.now() }); await writeJ(path, r);
      await logIt(`Dismissed the code request from ${r.em}`);
      return res.status(200).json({ ok: true });
    }
    if (await readJ(`acct/${id}.json`)) { await delJ(path); return bad(res, 400, 'has_account', 'That email already has an account.'); }
    if (await readJ(`pban/${id}.json`)) return bad(res, 400, 'banned', 'That email is permanently banned.');
    const c = await invNewCode({ by: own.eid, email: r.id, show: r.em });
    Object.assign(r, { status: 'given', code: c, doneAt: Date.now(), mailed: false });
    let mailErr = '';
    if (siteMailReady()) { try { await sendInvite(r.em, show(c), siteOf(req)); r.mailed = true; } catch (e) { mailErr = String((e && e.message) || e).slice(0, 200); } }
    await writeJ(path, r);
    await logIt(`Gave an invite code to ${r.em}${r.mailed ? ' (emailed)' : ''}`);
    return res.status(200).json({ ok: true, id: hid(c), mailed: r.mailed, mailErr, mail: mailKind() });
  }
  // Check that Brevo works: a test email to you.
  if (op === 'mail_test') {
    if (!siteMailReady()) return bad(res, 400, 'no_mail', 'Brevo isn’t set up yet. Add BREVO_API_KEY and MAIL_FROM in Vercel, then redeploy.');
    const to = cleanEmail(env().ownerEmail);
    try { await sendTest(to.shown); } catch (e) { return bad(res, 502, 'mail_failed', 'The test email didn’t send. Brevo said: ' + String((e && e.message) || e).slice(0, 200)); }
    await logIt('Sent a test email');
    return res.status(200).json({ ok: true, to: to.shown });
  }

  // Remove an old account that has no email saved (made before emails were stored). Ban and unban can't
  // reach its saved work or sign-in without the email, so the only useful thing is to delete its record.
  if (op === 'remove') {
    const id = String(body.id || ''), path = `acct/${id}.json`;
    if (!/^[a-f0-9]{32}$/.test(id)) return bad(res, 400, 'bad_id', 'Pick an account.');
    if (isOwnerId(id)) return bad(res, 400, 'owner', 'You can’t remove your own owner account.');
    const a = await readJ(path);
    if (!a) return bad(res, 404, 'gone', 'That account doesn’t exist anymore.');
    if (a.em) return bad(res, 400, 'has_email', 'This account has an email, so use Ban or Ban forever instead.');
    await delJ(path);
    await logIt('Removed an old account with no email saved');
    return res.status(200).json({ ok: true });
  }

  if (op === 'log') return res.status(200).json({ log: ((await readJ(LOG)) || []).map(l => ({ at: l.at, what: String(l.what || '').replace(DOTS, '••••-••••') })) });

  if (op === 'close') { await logIt('Locked the dev panel'); return res.status(200).json({ ok: true }); }

  return bad(res, 400, 'bad_op', 'Unknown action.');
}
