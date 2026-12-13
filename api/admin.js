// The site owner's dev panel (server side).
//
// Security:
//  - Only the owner's account (OWNER_EMAIL) can use it. Every request needs the owner's sign-in token AND a
//    dev-panel token, and both are checked here on the server, so nothing in the browser can fake it.
//  - Opening the panel needs a fresh code from the owner's authenticator app (two-step verification must be on).
//    The dev-panel token lasts 15 minutes, then the panel locks again.
//  - Wrong codes count towards the same lock as sign-in (5 wrong = 15 minutes), plus a per-network limit.
//  - Everything done in the panel is written to an activity log.
import { list } from '@vercel/blob';
import { invNewCode } from './acct.js';
import { env, readJ, writeJ, h, signToken, readToken, isOwnerId, totpCheck, unseal, cleanEmail, today, msgsFor } from '../lib/core.js';

const PANEL_MS = 15 * 60e3;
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
    if (!acct.totp) return bad(res, 403, 'need_2fa_setup', 'Turn on two-step verification in Settings first. The dev panel needs it.');
    if ((acct.tlock || 0) > Date.now()) return bad(res, 429, 'locked', 'Too many wrong codes. Wait 15 minutes and try again.');
    const st = totpCheck(unseal(acct.totp), body.code, acct.tstep);
    if (st < 0) {
      acct.tf = (acct.tf || 0) + 1; if (acct.tf >= 5) { acct.tlock = Date.now() + 15 * 60e3; acct.tf = 0; }
      await writeJ(path, acct);
      it.n++; if (it.n >= 10) it.until = Date.now() + 30 * 60e3; tries.set(ip, it);
      await logIt('Wrong code when opening the dev panel');
      await wait(600);
      return bad(res, 401, 'bad_2fa', 'That code didn’t work. Use the newest code from your authenticator app.');
    }
    acct.tstep = st; acct.tf = 0; await writeJ(path, acct); tries.delete(ip);
    await logIt('Opened the dev panel');
    return res.status(200).json({ panel: signToken({ k: 'panel', a: eid, v: acct.v, exp: Date.now() + PANEL_MS }), until: Date.now() + PANEL_MS });
  }

  // ----- everything else needs the 15-minute panel token too -----
  const p = readToken(String(req.headers['x-panel'] || ''));
  if (!p || p.k !== 'panel' || p.a !== own.eid || p.v !== own.acct.v) return bad(res, 401, 'panel_locked', 'The dev panel locked. Enter your authenticator code again.');

  if (op === 'stats') {
    const e = env();
    const [accts, invs, win, day] = await Promise.all([all('acct/'), all('inv/'), readJ('net/_all.json'), readJ(`day/${today()}.json`)]);
    const recs = await Promise.all(accts.map(readJ));
    const codes = await Promise.all(invs.map(readJ));
    const open72 = win && Date.now() - win.start < 3 * 864e5;
    return res.status(200).json({
      accounts: recs.filter(Boolean).length,
      banned: recs.filter(a => a && a.ban).length,
      newToday: recs.filter(a => a && Date.now() - (a.created || 0) < 864e5).length,
      signups: { n: open72 ? win.n : 0, max: 100, resets: open72 ? win.start + 3 * 864e5 : null },
      ai: { used: (day && day.free) || 0, cap: e.freeDaily, perAccount: e.freeMsgs },
      invites: { unused: codes.filter(c => c && (c.email || c.open) && !c.used && !c.off).length, used: codes.filter(c => c && c.used).length },
    });
  }

  if (op === 'accounts') {
    const paths = await all('acct/');
    const recs = (await Promise.all(paths.map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1]);
    const emailOf = Object.fromEntries(recs.map(([id, a]) => [id, a.em || '']));
    const rows = recs.map(([id, a]) => ({
      id, email: a.em || '', created: a.created || 0, owner: isOwnerId(id), banned: !!a.ban, via: a.via === 'oauth' ? 'Google/Apple' : 'Email',
      invitedBy: a.by ? (emailOf[a.by] || 'a deleted account') : '',
      usedToday: a.day === today() ? a.n || 0 : 0, perDay: isOwnerId(id) ? null : msgsFor(a), twoStep: !!a.totp,
    })).sort((x, y) => y.created - x.created);
    return res.status(200).json({ accounts: rows });
  }

  if (op === 'ban' || op === 'unban') {
    const id = String(body.id || '');
    if (!/^[a-f0-9]{32}$/.test(id)) return bad(res, 400, 'bad_id', 'Pick an account.');
    if (isOwnerId(id)) return bad(res, 400, 'owner', 'You can’t ban your own owner account.');
    // ban one account, or it and everyone it invited (and everyone they invited...)
    const ids = [id];
    if (body.tree && op === 'ban') {
      const recs = (await Promise.all((await all('acct/')).map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1]);
      for (let i = 0; i < ids.length; i++) for (const [cid, a] of recs) if (a.by === ids[i] && !ids.includes(cid) && !isOwnerId(cid)) ids.push(cid);
    }
    const names = [];
    for (const cid of ids) {
      const a = await readJ(`acct/${cid}.json`); if (!a) continue;
      a.ban = op === 'ban'; a.v = (a.v || 1) + (op === 'ban' ? 1 : 0);   // banning also signs them out everywhere
      await writeJ(`acct/${cid}.json`, a); names.push(a.em || 'an account');
    }
    await logIt(`${op === 'ban' ? 'Banned' : 'Unbanned'} ${names.join(', ')}`);
    return res.status(200).json({ ok: true, count: names.length });
  }

  if (op === 'invite_make') {
    const raw = String(body.email || '').trim().toLowerCase(), em = cleanEmail(raw);
    if (!em) return bad(res, 400, 'bad_email', 'That doesn’t look like an email address.');
    if (em.bad) return bad(res, 400, 'disposable', 'That’s a throwaway email address.');
    if (await readJ(`acct/${h('email|' + em.id, 32)}.json`)) return bad(res, 400, 'has_account', 'That email already has an account.');
    const c = await invNewCode({ by: own.eid, email: em.id, show: em.shown });
    await logIt(`Made invite code ${show(c)} for ${em.shown}`);
    return res.status(200).json({ code: show(c), email: em.shown });
  }

  // The current sign-up code: works once for any email, and is replaced as soon as someone uses it.
  if (op === 'current' || op === 'current_new') {
    const ptr = await readJ('admin/current.json');
    let r = ptr && await readJ(`inv/${ptr.code}.json`);
    if (op === 'current_new' && r && !r.used) { r.off = true; await writeJ(`inv/${ptr.code}.json`, r); await logIt(`Replaced the sign-up code ${show(ptr.code)}`); r = null; }
    if (!r || r.used || r.off) { const c = await invNewCode({ by: own.eid, open: true, cur: true }); await writeJ('admin/current.json', { code: c }); return res.status(200).json({ code: show(c) }); }
    return res.status(200).json({ code: show(ptr.code) });
  }
  // An extra one-time code for any email (for inviting several friends at once).
  if (op === 'invite_open') {
    const c = await invNewCode({ by: own.eid, open: true });
    await logIt(`Made one-time code ${show(c)} (any email)`);
    return res.status(200).json({ code: show(c) });
  }

  if (op === 'invites') {
    const recs = (await Promise.all((await all('inv/')).map(async pth => [idOf(pth), await readJ(pth)]))).filter(x => x[1] && (x[1].email || x[1].open));
    const rows = await Promise.all(recs.map(async ([c, r]) => {
      const u = r.used ? await readJ(`acct/${r.used}.json`) : null;
      return { code: show(c), email: r.show || '', any: !!r.open, cur: !!r.cur, made: r.at || 0, status: r.used ? 'used' : r.off ? 'cancelled' : 'unused', usedAt: r.usedAt || 0, usedBy: u ? u.em || '' : '' };
    }));
    return res.status(200).json({ invites: rows.sort((x, y) => y.made - x.made) });
  }

  if (op === 'invite_off') {
    const c = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const r = c.length === 8 ? await readJ(`inv/${c}.json`) : null;
    if (!r) return bad(res, 404, 'no_code', 'That code doesn’t exist.');
    if (r.used) return bad(res, 400, 'used', 'That code was already used.');
    r.off = true; await writeJ(`inv/${c}.json`, r);
    await logIt(`Cancelled invite code ${show(c)} (${r.show || ''})`);
    return res.status(200).json({ ok: true });
  }

  if (op === 'log') return res.status(200).json({ log: (await readJ(LOG)) || [] });

  if (op === 'close') { await logIt('Locked the dev panel'); return res.status(200).json({ ok: true }); }

  return bad(res, 400, 'bad_op', 'Unknown action.');
}
