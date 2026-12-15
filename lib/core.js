// Shared server helpers for the AI: plans, storage, sign-in tokens, device checks and email.
import crypto from 'node:crypto';
import { put, get, del, list } from '@vercel/blob';
import { createRequire } from 'node:module';
import dns from 'node:dns';
const require = createRequire(import.meta.url);

const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
export const env = () => {
  const E = process.env;
  return {
    key: E.ANTHROPIC_API_KEY || '',
    code: E.AI_PASSCODE || '',
    freeMsgs: num(E.AI_FREE_MSGS, 3),            // per account, per day
    freeDaily: num(E.AI_FREE_DAILY, 300),        // all accounts together, per day
    mailFrom: E.MAIL_FROM || E.GMAIL_USER || '',
    gmailUser: E.GMAIL_USER || '', gmailPass: (E.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
    resendKey: E.RESEND_API_KEY || '',
    brevoKey: E.BREVO_API_KEY || '',             // Brevo sends the site's own emails (with MAIL_FROM)
    clerkPk: E.CLERK_PUBLISHABLE_KEY || '', clerkSk: E.CLERK_SECRET_KEY || '',
    ownerEmail: E.OWNER_EMAIL || ''            // this account gets full, unlimited AI
  };
};
export const clerkReady = () => { const e = env(); return !!(e.clerkPk && e.clerkSk); };
// Remove the person from Clerk too (frees a spot in Clerk's user limit).
export async function clerkDeleteEmail(email) {
  const sk = env().clerkSk; if (!sk || !email) return;
  try {
    const r = await fetch('https://api.clerk.com/v1/users?email_address=' + encodeURIComponent(email), { headers: { authorization: 'Bearer ' + sk } });
    const list = r.ok ? await r.json() : [];
    for (const u of (Array.isArray(list) ? list : list.data || [])) await fetch('https://api.clerk.com/v1/users/' + encodeURIComponent(u.id), { method: 'DELETE', headers: { authorization: 'Bearer ' + sk } });
  } catch { /* Clerk unreachable: the account itself is still deleted */ }
}
// The site can send its own emails (sign-up codes, invite codes): Brevo, Resend or a Gmail app password.
export const siteMailReady = () => { const e = env(); return !!((e.brevoKey && e.mailFrom) || (e.resendKey && e.mailFrom) || (e.gmailUser && e.gmailPass)); };
// Which one sends the emails (shown in the dev panel). Clerk sends its own codes when nothing else is set up.
export const mailKind = () => { const e = env(); return e.brevoKey && e.mailFrom ? 'brevo' : e.resendKey && e.mailFrom ? 'resend' : e.gmailUser && e.gmailPass ? 'gmail' : clerkReady() ? 'clerk' : ''; };
// Accounts are open when something can send the codes: the site itself, or Clerk.
export const mailReady = () => clerkReady() || siteMailReady();

// ---------- Clerk: it emails the 6-digit code; we check its sign-in token here ----------
let JWKS = null, JWKS_AT = 0;
async function clerkKeys() {
  if (JWKS && Date.now() - JWKS_AT < 3600e3) return JWKS;
  const r = await fetch('https://api.clerk.com/v1/jwks', { headers: { authorization: 'Bearer ' + env().clerkSk } });
  if (!r.ok) throw new Error('jwks ' + r.status);
  JWKS = (await r.json()).keys || []; JWKS_AT = Date.now();
  return JWKS;
}
// Returns the verified email of the Clerk user who owns this token, or null.
// An email code (checked by Clerk) used instead of the authenticator app as the second step.
// The browser proves it just entered a code sent to this email; each proof works once.
const usedProofs = new Map();
export async function emailProof(token, emailId) {
  if (!token || !clerkReady()) return false;
  const sig = String(token).split('.')[2] || '';
  for (const [k, t] of usedProofs) if (Date.now() - t > 10 * 60e3) usedProofs.delete(k);
  if (usedProofs.has(sig)) return false;
  let got = null; try { got = await clerkEmail(token); } catch { return false; }
  const ge = got && cleanEmail(got);
  if (!(ge && !ge.bad && ge.id === emailId)) return false;
  usedProofs.set(sig, Date.now());
  return true;
}
export async function clerkEmail(token) {
  const [h64, p64, s64] = String(token || '').split('.');
  if (!h64 || !p64 || !s64) return null;
  let head, pay;
  try { head = JSON.parse(Buffer.from(h64, 'base64url')); pay = JSON.parse(Buffer.from(p64, 'base64url')); } catch { return null; }
  if (head.alg !== 'RS256') return null;
  const now = Math.floor(Date.now() / 1000);
  if (!pay.sub || !(pay.exp > now - 5) || (pay.nbf && pay.nbf > now + 5)) return null;
  let keys = await clerkKeys(), jwk = keys.find(k => k.kid === head.kid);
  if (!jwk) { JWKS = null; keys = await clerkKeys(); jwk = keys.find(k => k.kid === head.kid); }
  if (!jwk) return null;
  const ok = crypto.verify('RSA-SHA256', Buffer.from(h64 + '.' + p64), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s64, 'base64url'));
  if (!ok) return null;
  const u = await fetch('https://api.clerk.com/v1/users/' + encodeURIComponent(pay.sub), { headers: { authorization: 'Bearer ' + env().clerkSk } });
  if (!u.ok) return null;
  const user = await u.json();
  const prim = (user.email_addresses || []).find(x => x.id === user.primary_email_address_id);
  return prim && prim.verification && prim.verification.status === 'verified' ? String(prim.email_address) : null;
}

// What the free plan can use: the smallest model, lowest effort, short answers.
// Everything else is the $35/month upgrade (coming soon).
export const PRICE = '$35/month';
export const PLANS = {
  free: { models: ['claude-haiku-5-5'], efforts: ['low'], maxTokens: 700, turns: 8, chars: 12000, system: 'short' }
};
// Is this account (hashed email id) the site owner's?
export function isOwnerId(eid) {
  const o = cleanEmail(env().ownerEmail);
  return !!(o && !o.bad && eid === h('email|' + o.id, 32));
}
// Every free account gets the same number of messages a day (FREE_MSGS).
export const msgsFor = () => env().freeMsgs;
export const planInfo = () => ({ free: { models: PLANS.free.models, efforts: PLANS.free.efforts, msgs: env().freeMsgs }, price: PRICE });

// ---------- storage ----------
// Upstash Redis when it's connected to the project in Vercel (free: 500,000 commands a month); otherwise
// Vercel Blob (free: about 10,000 reads and 2,000 writes a month — past that Vercel pauses the store).
// Keys look like file paths ("acct/<id>.json") either way. A storage error is never read as "missing":
// it throws, and the API answers 503 storage_down, so nobody's account looks deleted while storage is down.
export const STORE_DOWN = 'Classroom Clone can’t reach its storage right now, so nothing can be saved or loaded. Try again later.';
const downErr = e => Object.assign(new Error('storage_down'), { storeDown: true, cause: e });
export function redisCfg() {
  const E = process.env;
  if (E.UPSTASH_REDIS_REST_URL && E.UPSTASH_REDIS_REST_TOKEN) return { url: E.UPSTASH_REDIS_REST_URL, tok: E.UPSTASH_REDIS_REST_TOKEN };
  for (const k of Object.keys(E)) { const m = k.match(/^(.*)REST_API_URL$/); if (m && E[k] && E[m[1] + 'REST_API_TOKEN']) return { url: E[k], tok: E[m[1] + 'REST_API_TOKEN'] }; }
  return null;
}
const RK = p => 'cc:' + p;
async function rcmd(cmd) {                       // one command over Upstash's REST API
  const R = redisCfg(); let r, j;
  try { r = await fetch(R.url.replace(/\/$/, ''), { method: 'POST', headers: { authorization: 'Bearer ' + R.tok, 'content-type': 'application/json' }, body: JSON.stringify(cmd) }); j = await r.json(); }
  catch (e) { throw downErr(e); }
  if (!r.ok || !j || j.error) throw downErr(new Error((j && j.error) || 'redis ' + r.status));
  return j.result;
}
// Vercel Blob
async function blobText(path) {
  let r; try { r = await get(path, { access: 'private', useCache: false }); }
  catch (e) { if (e && e.name === 'BlobNotFoundError') return null; throw downErr(e); }
  if (!r || r.statusCode === 404) return null;
  if (r.statusCode !== 200) throw downErr(new Error('blob ' + r.statusCode));
  try { return await new Response(r.stream).text(); } catch (e) { throw downErr(e); }
}
async function blobList(prefix) {
  const out = []; let cursor;
  try { do { const r = await list({ prefix, cursor, limit: 1000 }); out.push(...r.blobs.map(b => b.pathname)); cursor = r.hasMore ? r.cursor : undefined; } while (cursor); }
  catch (e) { throw downErr(e); }
  return out;
}
// The site moved from Blob to Redis after Blob was paused. Once Blob can be reached again, its files are copied
// over (tried at most every 6 hours). Anything already in Redis wins, and an account made again in Redis keeps
// its new sync data, two-step mark and device list.
let migAt = 0;
async function migrateMaybe() {
  if (Date.now() - migAt < 10 * 60e3) return; migAt = Date.now();
  try {
    const st = JSON.parse(await rcmd(['GET', 'cc:_mig']) || '{}');
    if (st.done || Date.now() - (st.tried || 0) < 6 * 3600e3 || !process.env.BLOB_READ_WRITE_TOKEN) return;
    await rcmd(['SET', 'cc:_mig', JSON.stringify({ tried: Date.now() })]);
    const paths = (await blobList('')).filter(p => !/^(dev|gone|net|inv)\//.test(p)), files = {};
    for (let i = 0; i < paths.length; i += 10) await Promise.all(paths.slice(i, i + 10).map(async p => { const t = await blobText(p); if (t != null) files[p] = t; }));
    const skip = new Set();
    for (const p of Object.keys(files)) {
      const m = p.match(/^acct\/(.+)\.json$/); if (!m || !await rcmd(['EXISTS', RK(p)])) continue;
      let a = {}; try { a = JSON.parse(files[p]); } catch { /* keep going */ }
      skip.add(p); skip.add(`devices/${m[1]}.json`);
      if (a.em) { const sid = syncIdOf(a.em); skip.add(`sync/${sid}.json`); skip.add(`sync2fa/${sid}.json`); }
    }
    let n = 0;
    for (const [p, t] of Object.entries(files)) if (!skip.has(p) && await rcmd(['SET', RK(p), t, 'NX'])) n++;
    await rcmd(['SET', 'cc:_mig', JSON.stringify({ done: Date.now(), copied: n })]);
  } catch { /* Blob still paused (or Redis busy): try again later */ }
}
export async function readRaw(path) {
  if (redisCfg()) { await migrateMaybe(); return await rcmd(['GET', RK(path)]); }
  return blobText(path);
}
export async function readJ(path) { const t = await readRaw(path); if (t == null) return null; try { return JSON.parse(t); } catch { return null; } }
export async function writeRaw(path, text) {
  if (redisCfg()) { await rcmd(['SET', RK(path), text]); return; }
  try { await put(path, text, { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' }); } catch (e) { throw downErr(e); }
}
export const writeJ = (path, data) => writeRaw(path, JSON.stringify(data));
export async function delJ(path) {
  if (redisCfg()) { await rcmd(['DEL', RK(path)]); return; }
  try { await del(path); } catch (e) { if (!(e && e.name === 'BlobNotFoundError')) throw downErr(e); }
}
// Every key that starts with prefix ("acct/" → ["acct/….json", …]).
export async function listPaths(prefix) {
  if (!redisCfg()) return blobList(prefix);
  const out = []; let cur = '0';
  do { const [c, keys] = await rcmd(['SCAN', cur, 'MATCH', RK(prefix) + '*', 'COUNT', '1000']); cur = String(c); out.push(...keys.map(k => k.slice(3))); } while (cur !== '0');
  return [...new Set(out)];
}
// Every API handler: storage trouble answers 503 with a clear message instead of "Something went wrong".
export const withStore = fn => async (req, res) => {
  try { return await fn(req, res); }
  catch (e) { if (e && e.storeDown && !res.headersSent) return res.status(503).json({ error: { type: 'storage_down', message: STORE_DOWN } }); throw e; }
};

// ---------- hashing, tokens ----------
// The server's hashing key. It must never change, or every account id and sign-in would change with it,
// so it doesn't depend on settings people edit (the AI key or old codes).
const secret = () => process.env.SESSION_SECRET || crypto.createHash('sha256').update('s2|' + (process.env.BLOB_READ_WRITE_TOKEN || env().key)).digest('hex');
export const h = (s, n = 32) => crypto.createHmac('sha256', secret()).update(String(s)).digest('hex').slice(0, n);
// Names: letters only (A–Z and accented Latin letters like é or ü), 1–20 each — no numbers, symbols, spaces, - or '.
// Two people can't have the same first + last name; capitals and accents don't count (Zoë K = zoe k).
export const nameOk = s => /^(?:(?=\p{L})\p{Script=Latin}){1,20}$/u.test(String(s || '').normalize('NFC'));
export const nameKey = (f, l) => h('name|' + [f, l].map(x => String(x).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()).join('|'), 32);
// ---------- the owner's notifications (the bell) ----------
// admin/notes.json = { n: [{ t, k, x }] newest first, seen: when the owner last opened the bell }.
const NOTES = 'admin/notes.json';
export async function note(k, x, gapMs) {      // gapMs: skip if the same kind came in that recently
  try {
    const d = (await readJ(NOTES)) || { n: [], seen: 0 };
    if (gapMs && d.n.some(e => e.k === k && Date.now() - e.t < gapMs)) return;
    d.n.unshift({ t: Date.now(), k, x: String(x).slice(0, 200) }); d.n = d.n.slice(0, 300);
    await writeJ(NOTES, d);
  } catch { /* a missed notification never breaks anything */ }
}
export const notesRead = async () => (await readJ(NOTES)) || { n: [], seen: 0 };
export const notesSeen = async () => { const d = await notesRead(); d.seen = Date.now(); await writeJ(NOTES, d); return d; };

// ---------- rude words (ban appeals) ----------
// Swearing, slurs, sexual words, insults and threats. Each letter may repeat ("fuuuck"), look-alike numbers and
// symbols count (sh1t, @ss), accents are ignored, and spaced-out letters ("f u c k") are joined up.
const RUDE_STEMS = ['fuck', 'fuk', 'fck', 'phuck', 'shit', 'sht', 'bitch', 'biatch', 'bastard', 'cunt', 'dickhead', 'pussy', 'slut', 'whore', 'nigg', 'niga', 'faggot', 'fagg', 'retard', 'wank', 'twat', 'porn', 'penis', 'vagin', 'boob', 'horny', 'motherf', 'asshole', 'dumbass', 'jackass', 'bullshit', 'dipshit', 'douche', 'tranny', 'rape'];
const RUDE_WORDS = ['dick', 'dicks', 'cock', 'cocks', 'ass', 'asses', 'arse', 'damn', 'crap', 'piss', 'hell', 'sex', 'sexy', 'nude', 'nudes', 'hoe', 'hoes', 'tit', 'tits', 'fag', 'fags', 'dumb', 'stupid', 'idiot', 'idiots', 'moron', 'morons', 'loser', 'losers', 'stfu', 'gtfo', 'kys', 'wtf', 'die', 'pedo', 'dildo', 'cum', 'anal', 'scum'];
const RUDE_PHRASES = ['shut up', 'kill yourself', 'kill urself', 'kill your self', 'go die', 'drop dead', 'screw you', 'f off', 'piss off', 'hate you', 'son of a'];
const lp = (w, stem) => new RegExp('^' + [...w].map(c => c + '+').join('') + (stem ? '' : '$'));
const RUDE_RE = [...RUDE_STEMS.map(w => lp(w, true)), ...RUDE_WORDS.map(w => lp(w, false))];
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', '$': 's', '!': 'i', '|': 'i', '+': 't' };
export function rudeText(s) {
  const low = String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[01345789@$!|+]/g, c => LEET[c] || c);
  const flat = ' ' + low.replace(/[^a-z]+/g, ' ').trim() + ' ';
  if (RUDE_PHRASES.some(p => flat.includes(' ' + p + ' ') || flat.includes(' ' + p.replace(/ /g, '') + ' '))) return true;
  const words = flat.trim().split(' ').filter(Boolean), runs = [];
  for (let i = 0; i < words.length; i++) if (words[i].length === 1) { let j = i; while (j < words.length && words[j].length === 1) j++; if (j - i >= 3) runs.push(words.slice(i, j).join('')); i = j; }
  return [...words, ...runs].some(w => RUDE_RE.some(r => r.test(w)));
}

// Remove every chat an account shared (when the account is deleted).
export async function sharesGone(eid) {
  const ix = await readJ(`sharesby/${eid}.json`).catch(() => null);
  if (ix && Array.isArray(ix.l)) await Promise.all(ix.l.map(id => delJ(`share/${id}.json`).catch(() => {})));
  await delJ(`sharesby/${eid}.json`).catch(() => {});
}
// Free a name when its account goes away.
export const nameFree = async acct => { if (acct && acct.nm) { const c = await readJ(`name/${acct.nm}.json`); if (c && c.a === acct.id) await delJ(`name/${acct.nm}.json`); } };
const b64u = b => Buffer.from(b).toString('base64url');
export function signToken(o) { const p = b64u(JSON.stringify(o)); return p + '.' + h('tok|' + p, 43); }
export function readToken(t) {
  const [p, s] = String(t || '').split('.');
  if (!p || !s || s.length !== 43) return null;
  const want = h('tok|' + p, 43);
  if (!crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch { return null; }
}
// ---------- devices signed in to an account ----------
// Every sign-in token names its device (d). dev/<account id>.json = { l: [{ d, n, at, seen }], out, cut, keep }.
// out: devices signed out from another device. cut + keep: "Sign out all other devices" — every token made
// before cut is signed out, except the device that pressed it.
const DEV_RE = /^(Edge|Chrome|Firefox|Safari|Opera|Samsung Internet|Browser) on (Windows|Mac|iPhone|iPad|Android|Chromebook|Linux|a computer)$/;
export function uaDevice(ua) {
  ua = String(ua || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /CrOS/.test(ua) ? 'Chromebook' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'a computer';
  const br = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return br + ' on ' + os;
}
export const devLabel = (dn, ua) => DEV_RE.test(String(dn || '')) ? String(dn) : uaDevice(ua);
const devPath = eid => `devices/${eid}.json`;
export const devRead = async eid => (await readJ(devPath(eid))) || { l: [], out: [] };
export const devGone = (D, t) => !!(D && t && ((t.d && (D.out || []).includes(t.d)) || (D.cut && (t.iat || 0) < D.cut && (!t.d || t.d !== D.keep))));
export const acctToken = (eid, acct, d) => signToken({ a: eid, v: acct.v, d, iat: Date.now(), exp: Date.now() + 30 * 864e5 });
const DEV_ID = /^[A-Za-z0-9_-]{12}$/;
// A sign-in on a device. pd: this browser's earlier device id, so signing in again keeps one row.
// fixed: the id to use (tokens from before devices were listed get one made from the token).
export async function devAdd(eid, label, pd, fixed) {
  const D = await devRead(eid), now = Date.now(), out = D.out || [];
  D.l = (D.l || []).filter(x => now - x.seen < 31 * 864e5);
  const d = fixed || (DEV_ID.test(String(pd || '')) && !out.includes(pd) && D.l.some(x => x.d === pd) ? pd : crypto.randomBytes(9).toString('base64url'));
  const old = D.l.find(x => x.d === d);
  D.l = [...D.l.filter(x => x.d !== d).slice(-14), { d, n: label, at: fixed && old ? old.at : now, seen: now }];
  await writeJ(devPath(eid), D); return d;
}
// A signed-in device checking in: notes when it was last used (at most every 5 minutes).
export async function devSeen(eid, t, label, D) {
  if (!t || !t.d) return; D = D || await devRead(eid); D.l = D.l || [];
  const now = Date.now(), x = D.l.find(y => y.d === t.d);
  if (!x) { D.l = [...D.l.slice(-14), { d: t.d, n: label, at: t.iat || now, seen: now }]; await writeJ(devPath(eid), D); }
  else if (now - x.seen > 5 * 60e3) { x.seen = now; await writeJ(devPath(eid), D); }
}
// The sign-in token in the Authorization header: { t, acct, path, D } or { err: [status, type, message] }.
export async function authAcct(req) {
  const t = readToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!t || !t.a) return { err: [401, 'signed_out', 'Please sign in again.'] };
  const path = `acct/${t.a}.json`, [acct, D] = await Promise.all([readJ(path), readJ(devPath(t.a))]);
  if (!acct || acct.v !== t.v) return { err: [401, 'signed_out', 'Please sign in again.'] };
  if (devGone(D, t)) return { err: [401, 'device_out', 'This device was signed out from another device.'] };
  return { t, acct, path, D: D || { l: [], out: [] } };
}

export const same = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest()
);

// ---------- who is asking ----------
export const ipOf = req => String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
// Days follow Toronto time, so daily limits reset at midnight here (not 7 PM, which is midnight UTC).
export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

// ---------- email ----------
// Throwaway-email blocking: a maintained list of 120,000+ temp-mail domains (plus their subdomains),
// a few extra known ones, and a check that the domain can really receive email.
const EXTRA = 'tempmail.com temp-mail.io tempmailo.com tempr.email mohmal.com emailondeck.com burnermail.io inboxkitten.com mailpoof.com 33mail.com'.split(' ');
let DISPOSABLE = null, WILD = null;
function tempLists() {
  if (!DISPOSABLE) {
    try { DISPOSABLE = new Set([...require('disposable-email-domains'), ...EXTRA]); } catch { DISPOSABLE = new Set(EXTRA); }
    try { WILD = require('disposable-email-domains/wildcard.json'); } catch { WILD = []; }
  }
}
export function isTempDomain(dom) {
  tempLists();
  const parts = dom.split('.');
  for (let k = 0; k < parts.length - 1; k++) {
    const d = parts.slice(k).join('.');
    if (DISPOSABLE.has(d) || WILD.includes(d)) return true;
  }
  return false;
}
// A live, regularly updated throwaway-email database catches brand-new temp-mail sites the list
// doesn't have yet. If it's slow or down, sign-up isn't blocked (the list and mail check still apply).
const liveCache = new Map();
export async function isTempLive(dom) {
  if (liveCache.has(dom)) return liveCache.get(dom);
  let bad = false;
  try {
    const r = await Promise.race([fetch('https://disposable.debounce.io/?email=' + encodeURIComponent('check@' + dom)), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 2500))]);
    if (r.ok) { const j = await r.json(); bad = String(j.disposable) === 'true'; }
  } catch { /* fail open */ }
  liveCache.set(dom, bad);
  return bad;
}
const mxCache = new Map();
export async function canReceiveMail(dom) {
  if (mxCache.has(dom)) return mxCache.get(dom);
  const mx = d => dns.promises.resolveMx(d).then(r => r.length > 0, e => (e && (e.code === 'ENOTFOUND' || e.code === 'ENODATA')) ? false : null);
  const check = async () => {
    const r = await mx(dom);
    if (r !== false) return true;               // has mail servers, or DNS hiccup: allow
    return (await mx('gmail.com')) === true ? false : true; // only block if DNS itself is working
  };
  const ok = await Promise.race([check(), new Promise(r => setTimeout(() => r(true), 3000))]); // slow DNS: don't block real people
  mxCache.set(dom, ok);
  return ok;
}
export function cleanEmail(raw) {
  const e = String(raw || '').trim().toLowerCase();
  if (e.length > 120 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e)) return null;
  let [user, dom] = e.split('@');
  if (isTempDomain(dom)) return { bad: 'disposable' };
  user = user.split('+')[0];
  if (dom === 'googlemail.com') dom = 'gmail.com';
  if (dom === 'gmail.com') user = user.replace(/\./g, '');
  if (!user) return null;
  return { shown: e, id: user + '@' + dom, dom };
}
// ---------- the site's own emails ----------
// Brevo first (BREVO_API_KEY + MAIL_FROM, a sender checked in Brevo), then Resend, then a Gmail app password.
const SITE = 'Classroom Clone';
const escH = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mailHtml = parts => `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#202124;max-width:480px">${parts.join('')}<p style="color:#5f6368;font-size:12px;margin-top:24px">${SITE} isn’t affiliated with Google.</p></div>`;
const bigCode = c => `<p style="font:700 28px/1.2 Menlo,Consolas,'Courier New',monospace;letter-spacing:3px;margin:18px 0">${escH(c)}</p>`;
export async function sendMail({ to, subject, text, html }) {
  const e = env(), T = { signal: AbortSignal.timeout(9000) };
  if (e.brevoKey && e.mailFrom) {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', ...T, headers: { 'api-key': e.brevoKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender: { name: SITE, email: e.mailFrom }, to: [{ email: to }], subject, textContent: text, htmlContent: html || undefined })
    });
    if (!r.ok) { let m = ''; try { const j = await r.json(); m = j.message || j.code || ''; } catch { /* not JSON */ } throw new Error(m || `Brevo answered ${r.status}`); }
    return;
  }
  if (e.resendKey && e.mailFrom) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', ...T, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + e.resendKey },
      body: JSON.stringify({ from: `${SITE} <${e.mailFrom}>`, to: [to], subject, text, html })
    });
    if (!r.ok) throw new Error('Resend answered ' + r.status);
    return;
  }
  if (e.gmailUser && e.gmailPass) {
    const nm = (await import('nodemailer')).default;
    const t = nm.createTransport({ service: 'gmail', auth: { user: e.gmailUser, pass: e.gmailPass } });
    await t.sendMail({ from: `${SITE} <${e.gmailUser}>`, to, subject, text, html });
    return;
  }
  throw new Error('Email isn’t set up.');
}
// The 6-digit sign-up code.
export const sendCode = (to, code) => sendMail({
  to, subject: `${code} is your ${SITE} code`,
  text: `Your ${SITE} code is ${code}\n\nIt works for 10 minutes. If you didn’t ask for this, you can ignore this email.\n\n${SITE} isn’t affiliated with Google.`,
  html: mailHtml([`<p>Your ${SITE} code is:</p>`, bigCode(code), '<p>It works for 10 minutes. If you didn’t ask for this, you can ignore this email.</p>'])
});
// The owner accepted someone's request to join. The link opens the sign-up page; they sign up with this email.
// via: how they asked — 'google' / 'apple' / 'sso' (Google or Apple) means they finish with that button, not a password.
export const sendWelcome = (to, site, via) => {
  const sso = ['google', 'apple', 'sso'].includes(via) ? via : '', btn = sso === 'apple' ? 'Apple' : sso === 'google' ? 'Google' : 'Google or Apple';
  const link = `${site}/?join=${sso || 1}`, how = sso ? `open this link and tap Continue with ${btn}` : 'use this email address';
  return sendMail({
    to, subject: `You’re in! Finish joining ${SITE}`,
    text: `Good news: the owner of ${SITE} accepted your request to join.\n\nFinish making your account (${how}):\n${link}\n\nIf your sign-up page is still open, it carries on by itself.\n\n${SITE} isn’t affiliated with Google.`,
    html: mailHtml([`<p><b>Good news:</b> the owner of ${SITE} accepted your request to join.</p>`,
      `<p><a href="${escH(link)}" style="display:inline-block;background:#0b57d0;color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:20px;font-weight:700">Finish making your account</a></p>`,
      sso ? `<p>Tap <b>Continue with ${btn}</b> on the page to finish. If your sign-up page is still open, it carries on by itself.</p>`
        : `<p>Use this email address (${escH(to)}). If your sign-up page is still open, it carries on by itself.</p>`])
  });
};
// The dev panel's "Send a test email" (to the owner).
export const sendTest = to => sendMail({
  to, subject: `Test email from ${SITE}`,
  text: 'It works! Your site can send emails now.\n\nSign-up emails will come from this sender.',
  html: mailHtml(['<p><b>It works!</b> Your site can send emails now.</p><p>Sign-up emails will come from this sender.</p>'])
});

// ---------- two-step verification (authenticator apps, RFC 6238 TOTP) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function b32(buf) { let bits = 0, val = 0, out = ''; for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(val << (5 - bits)) & 31]; return out; }
function unb32(s) { let bits = 0, val = 0; const out = []; for (const ch of s.replace(/=+$/, '').toUpperCase()) { const i = B32.indexOf(ch); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }
function hotp(key, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const d = crypto.createHmac('sha1', key).update(msg).digest(), o = d[d.length - 1] & 15;
  return String(((d.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
// Returns the time step that matched (to stop the same code being used twice), or -1.
export function totpCheck(secretB32, code, lastStep) {
  code = String(code || '').replace(/\D/g, ''); if (code.length !== 6) return -1;
  const key = unb32(secretB32), now = Math.floor(Date.now() / 30000);
  for (const s of [now, now - 1, now + 1]) if (s > (lastStep || 0) && crypto.timingSafeEqual(Buffer.from(hotp(key, s)), Buffer.from(code))) return s;
  return -1;
}
export const totpNow = secretB32 => hotp(unb32(secretB32), Math.floor(Date.now() / 30000)); // for tests
// The authenticator secret is stored encrypted with the server's key.
export function seal(text) { const iv = crypto.randomBytes(12), k = crypto.createHash('sha256').update('2fa|' + secret()).digest(), c = crypto.createCipheriv('aes-256-gcm', k, iv); const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]); return [iv, c.getAuthTag(), ct].map(b => b.toString('base64')).join('.'); }
export function unseal(s) { const [iv, tag, ct] = String(s).split('.').map(x => Buffer.from(x, 'base64')), k = crypto.createHash('sha256').update('2fa|' + secret()).digest(), d = crypto.createDecipheriv('aes-256-gcm', k, iv); d.setAuthTag(tag); return Buffer.concat([d.update(ct), d.final()]).toString('utf8'); }
// Bans. acct.ban is { until } for a temporary ban (old accounts may have `true`, which lasts until unbanned).
// A permanent ban deletes the account and leaves pban/<id>.json, so that email can never come back.
export const banInfo = acct => { const b = acct && acct.ban; if (!b) return null; if (b === true) return { until: 0 }; return b.until > Date.now() ? b : null; };
export const banMsg = b => b && b.until ? `This account is banned until ${new Date(b.until).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Toronto' })}.` : 'This account has been banned from the site.';
export const PBANMSG = 'This email is permanently banned from the site.';
export const syncIdOf = rawEmail => crypto.createHash('sha256').update('cc-sync-id:v2:' + String(rawEmail || '').trim().toLowerCase()).digest('hex');
