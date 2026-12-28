// AI proxy: the Anthropic API key stays here on the server and is never sent to the browser.
//
// Two ways in (no guest mode):
//   • Secret code (AI_PASSCODE) — the owner. Everything unlocked.
//   • Free account (signed in by email code, one per device) — 3 messages a day on the smallest
//     model at the lowest effort with short answers, plus a daily total for all accounts.
// Anything more is the $35/month upgrade — coming soon.
import { note, env, PLANS, PRICE, planInfo, mailReady, siteMailReady, clerkReady, isOwnerId, readJ, writeJ, readToken, ipOf, same, today, msgsFor, banInfo, banMsg, authAcct, withStore } from '../lib/core.js';
import { acctLeft } from './acct.js';

const fails = new Map(); // ip -> { n, until }
const MODEL = /^claude-[a-z0-9.-]+$/;
const bad = (res, s, type, message) => res.status(s).json({ error: { type, message } });
const UPGRADE = `More messages come with the ${PRICE} upgrade — coming soon.`;

// Shape a request so it can only use what the plan allows, and as few tokens as possible.
// Free plan: any tone, up to 20 memories, and a few AI features (quizzes and flashcards,
// diagrams and charts, follow-up ideas). The browser's prompt only tells us which of those are switched on;
// everything the AI is told comes from here.
const TONES = {
  Friendly: 'warm, upbeat and easy to talk to — like a clever friend who can help with anything',
  'Straight to the point': 'direct and efficient: the answer first, in as few words as it needs, no small talk or filler',
  Hype: 'energetic and motivating: short punchy sentences, celebrates wins',
  Calm: 'calm, kind and patient: balanced, unhurried advice'
};
const FREE_MEM = 20;
const FREE_BLOCKS = {
  viz: `- Diagram: a \`\`\`mermaid block with valid Mermaid (flowchart TD, mindmap, timeline…) when they ask for a diagram, flowchart, mind map or timeline. Keep labels short; wrap labels with spaces or punctuation in double quotes.
- Chart: a \`\`\`chart block with only JSON like {"type":"bar","title":"…","labels":["A","B"],"datasets":[{"label":"…","data":[3,5]}]} (type: bar, line, pie or doughnut) when they ask for a chart or graph.`,
  study: `- Quiz: a \`\`\`quiz Title block with JSON {"questions":[{"q":"…","options":["…","…","…","…"],"answer":0,"explain":"why it’s right"}]} when they want to be quizzed or to practise (3 questions unless they say).
- Flashcards: a \`\`\`flashcards Title block with JSON {"cards":[{"front":"…","back":"…"}]} for memorizing vocabulary, definitions, dates or formulas.`,
  photos: `- Real photos: a \`\`\`photos Title block with only JSON {"items":[{"name":"Lionel Messi","count":4}]} when they ask to see a picture or photo of a real well-known person, place, animal or thing. "name" is the exact English Wikipedia article title. For several subjects list each with count 1. The app finds the photos; don’t describe them and never say you can’t show images. Only well-known people: for classmates, teachers or other private people, say you can only show well-known people. Never for sexual, gory or cruel subjects.`
};
const BLOCK_ON = { viz: /```mermaid block/, study: /```quiz Title/, photos: /```photos Title/ };
// The way they asked for help (picked in the + menu). Short versions, written here like everything else.
const FREE_MODES = {
  'Study and learn': 'be a patient tutor: teach one small step at a time, ask ONE short question to check they understand, then wait. Give hints before answers; if they are stuck twice, show that step.',
  Explain: 'explain clearly at a Grade 8 level: a short explanation, one example, and the one thing to remember.',
  Homework: 'work through it step by step, say why each step works, and put the final answer in bold.',
  Write: 'write or improve text in the tone they want. When editing, show the improved version first, then what changed.',
  Code: 'give complete working code in a fenced block with the language name, then a one-line explanation.',
  Brainstorm: 'give a short, varied list of creative ideas, then ask which one to develop.',
  Plan: 'break the goal into clear steps or a short schedule.',
  'Quiz me': 'ask ONE question at a time, wait for the reply, say if it was right and why, then ask the next. Keep score.',
  Fun: 'be playful: games, riddles, stories and jokes, always age-appropriate.'
};
function freeSystem(sysText) {
  const t = (sysText.match(/\n\nTONE — ([^:\n]{2,30}):/) || [])[1], tone = Object.hasOwn(TONES, t || '') ? t : 'Friendly';
  const L = [`You are an AI assistant in a student-made, Google Classroom–style website (not made by Google). You don’t have a name of your own: if someone asks, say you’re the AI assistant here, even if older messages call you by a name. The user is a Grade 8 student in Ontario, Canada: use Canadian spelling. Answer directly and briefly — a few sentences, or a short list. Use simple Markdown.`,
    `TONE: ${TONES[tone]}.`,
    'SAFETY: keep everything age-appropriate and kind. If they seem upset or unsafe, or mention self-harm, respond with care and share Kids Help Phone (call 1-800-668-6868 or text CONNECT to 686868) and 9-8-8 (call or text).'];
  const mode = (sysText.match(/\n\nCURRENT MODE — ([^:\n]{2,30}):/) || [])[1];
  if (Object.hasOwn(FREE_MODES, mode || '')) L.push(`HOW TO HELP RIGHT NOW: ${FREE_MODES[mode]}`);
  if (/\n\nTEMPORARY CHAT:/.test(sysText)) L.push('This is a temporary chat: it isn’t saved and you can’t remember things from it.');
  const mem = sysText.match(/MEMORY \(shared across all of their chats\):([^]*?)(?=\n\n|$)/);
  if (mem) {
    const facts = mem[1].split('\n').filter(l => l.startsWith('- ')).slice(0, FREE_MEM).map(l => l.slice(0, 202));
    L.push(`MEMORY: ${facts.length ? `what you remember about the student —\n${facts.join('\n')}\nUse these naturally when they are relevant.` : 'you don’t remember anything about the student yet.'}\nTo remember a new lasting fact (their interests, goals, what they find hard, or something they ask you to remember), add a hidden line at the very end of your reply: <<remember: one short fact written in third person>>. If they ask you to forget something, add <<forget: that fact>>. Never save passwords, addresses, phone numbers, emails, or private health or family details.`);
  }
  const blocks = Object.keys(FREE_BLOCKS).filter(k => BLOCK_ON[k].test(sysText)).map(k => FREE_BLOCKS[k]);
  if (blocks.length) L.push(`SPECIAL BLOCKS — the app turns these fenced blocks into real things (use them only when they ask or it clearly helps; JSON must be valid):\n${blocks.join('\n')}`);
  const hid = [];
  if (/<<next:/.test(sysText)) hid.push('Finish every reply with <<next: idea 1 | idea 2 | idea 3>> — 2 or 3 short follow-ups they might want next (8 words max each).');
  if (/<<title:/.test(sysText)) hid.push('Because this is your first reply in the chat, also add <<title: a 2–5 word title for this chat>> as the very last line.');
  if (hid.length) L.push(`HIDDEN LINES (the app removes these from what the student sees): ${hid.join(' ')}`);
  return L.join('\n\n');
}

function planBody(body, plan) {
  const P = PLANS[plan];
  const sysText = Array.isArray(body.system) ? body.system.map(b => (b && b.text) || '').join('\n') : String(body.system || '');
  const note = '\n\nFREE PLAN: no web search, links, code running or attachments, and only some features. Keep answers short. If they need more, say the upgrade is coming soon.';
  const system = (P.system === 'short' ? freeSystem(sysText) : sysText.slice(0, 30000)) + note;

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
  try { up = await call(body); } catch { bad(res, 502, 'upstream', 'The AI service couldn’t be reached. Try again.'); return { status: 502, done: false }; }
  if (up.status === 400 && retryWithoutEffort && body.output_config) {
    const t = await up.clone().text().catch(() => '');
    if (/effort|output_config/i.test(t)) { delete body.output_config; try { up = await call(body); } catch { bad(res, 502, 'upstream', 'The AI service couldn’t be reached. Try again.'); return { status: 502, done: false }; } }
  }
  res.status(up.status);
  for (const [k, v] of Object.entries(headers || {})) res.setHeader(k, v);
  res.setHeader('Content-Type', up.headers.get('content-type') || 'application/json');
  if (!up.body) { res.end(await up.text()); return { status: up.status, done: up.ok }; }
  // done: the AI finished its answer (message_stop) with no error part-way through.
  const dec = new TextDecoder(); let tail = '', stop = false, failed = false;
  try { for await (const chunk of up.body) { res.write(chunk); const t = tail + dec.decode(chunk, { stream: true }); if (/event:\s*message_stop/.test(t)) stop = true; if (/event:\s*error/.test(t)) failed = true; tail = t.slice(-40); } }
  catch { failed = true; /* the stream broke off */ }
  res.end();
  return { status: up.status, done: up.ok && stop && !failed };
}

// Give a message back to the daily total (the AI didn't answer).
async function unuseDaily(field) {
  const path = `day/${today()}.json`, d = await readJ(path);
  if (d && d[field] > 0) { d[field] -= 1; await writeJ(path, d); }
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

export default withStore(async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const e = env(), ready = !!e.key;
  if (req.method === 'GET') {
    return res.status(200).json({ proxy: ready, owner: !!e.ownerEmail, accounts: ready && mailReady(), clerk: ready && clerkReady() ? e.clerkPk : '', sitemail: ready && siteMailReady(), plans: planInfo() });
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
    const Au = await authAcct(req); if (Au.err) return bad(res, ...Au.err);
    const { t, path, acct } = Au;
    if (banInfo(acct)) return bad(res, 403, 'banned', banMsg(banInfo(acct)));
    if (isOwnerId(t.a)) {                       // the owner's own account: everything, no limits
      if (!MODEL.test(String(body.model || ''))) return bad(res, 400, 'bad_model', 'That AI model isn’t available.');
      body.max_tokens = Math.min(Number(body.max_tokens) || 4096, 32000);
      return relay(res, e.key, body, { 'x-ai-plan': 'owner', 'Access-Control-Expose-Headers': 'x-ai-plan' });
    }
    if (acct.day !== today()) { acct.day = today(); acct.n = 0; }
    const lim = msgsFor(acct);
    if ((acct.n || 0) >= lim) return bad(res, 429, 'free_limit', `You’ve used today’s ${lim} free messages. You get ${lim} more at midnight (Toronto time). ${UPGRADE}`);
    if (!await useDaily('free', e.freeDaily)) { await note('ai', `Free AI hit today’s limit for the whole site (${e.freeDaily} messages)`, 12 * 3600e3); return bad(res, 429, 'free_full', `The free plan is busy today — try again tomorrow. ${UPGRADE}`); }
    acct.n = (acct.n || 0) + 1;
    await writeJ(path, acct);
    const r = await relay(res, e.key, planBody(body, 'free'), { 'x-ai-left': String(await acctLeft(acct)), 'Access-Control-Expose-Headers': 'x-ai-left' }, true);
    // A message only counts when the AI finishes its answer. No AI (not reachable, no credits, busy) or an
    // answer that breaks off part-way: the message goes back, to the account and to the site's daily total.
    if (r.status >= 400 || !r.done) {
      try { const a2 = await readJ(path); if (a2 && a2.day === today() && a2.n > 0) { a2.n -= 1; await writeJ(path, a2); } await unuseDaily('free'); }
      catch { /* storage hiccup: nothing more to do, the answer is already sent */ }
    }
    return;
  }

  return bad(res, 401, 'need_code', 'Sign in to use the AI.');
});

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };
