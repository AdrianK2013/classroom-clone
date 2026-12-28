# Classroom Clone

- **Live site:** https://classroom-rep.vercel.app
- **GitHub repo:** https://github.com/AdrianK2013/classroom-clone (branch `main`, every push auto-deploys to Vercel)
- **Artifact:** https://claude.ai/artifact/P5RhfeNoDZ4sD88m5HCvJZ (an older separate copy that keeps its own logo; the live site is the main version)
- **Chat log:** `CHAT_CONTEXT.md` (newest messages; older parts in `chat-log/`)

A student-made look-alike of an online classroom app, built for a school coding project. It has class cards, Stream, Classwork and People tabs, assignment pages with attachments, and a hidden AI assistant that opens with a double or triple click (tap) on empty space, behind a lock code.

It's a single static page (`index.html`) plus the class banner images in `banners/`. Everything a visitor changes is saved only in their own browser.

## AI assistant on this website
Inside Claude the assistant runs on the viewer's Claude account. On this standalone site it needs an Anthropic API key: open **Settings › AI model** and paste a key (it's stored only in that browser and sent straight to Anthropic). Haiku 5.5 is the default model.

## Accounts & sync
Not affiliated with Google, and not Google sign-in. **Create account** takes an email and a password made up just for this app — never a real Google or school password. Sign in with the same email and password on another device to load the same classes, work, chats and settings.

The email is only an identifier (it's hashed into the storage id and never verified by email), and the data is encrypted in the browser with a key derived from the password (PBKDF2 → AES-GCM) before it's sent. So `api/sync.js` only ever stores scrambled data (in a private Vercel Blob store) under a hashed id, and the password itself is never stored or sent. Because the password is the encryption key, a forgotten password can't be recovered — the work still stays saved in the browser it was made on. Inside Claude, the page syncs through the viewer's Claude account instead.

## Notes for continuing

### Rules and decisions
- Ask strictly before making any changes to the project. An explicit request counts as the OK; ask when something is unclear.
- Never type Adrian's passwords. If Google Classroom shows a sign-in page, he signs in himself in the Claude app's built-in browser.
- Never ask for or handle secret keys (API key, Clerk secret key, Brevo key). He types secrets into Vercel himself.
- Classmates: never copy real names, teacher text, comments or grades.
- No Google logos or look-alikes (only Clerk's Google/Apple sign-in button icons).
- Never touch the `Google_Classroom_Logo.png` lines in index.html (Adrian's own edits; 4 lines as of Dec 28, 2026).
- Never post to or change anything in his real Google Classroom.
- Don't change Vercel protection or account settings without asking. Creating accounts and accepting terms is his job.
- Keep replies short and calm.
- Demo limits: no creating classes; joining classes is unavailable.
- Free AI plan: up to 20 memories, a few features; the rest is the paid upgrade.
- Sign-up: every new account needs his OK in the dev panel; 5 sign-up requests per email in 10 minutes, then a red "Error 429" box and a 30-minute wait.
- Dev panel locks 30 seconds after leaving the screen; the rest locks after 5 minutes.
- Daily sync from his real Classroom: a scheduled task "Classroom Clone daily sync" runs at 3:36 PM (Toronto) on school days, skips weekends, holidays (H) and Elementary PA days (E, E/S), still runs on Secondary-only PA days (S), and turns itself off after Tuesday, June 29, 2027. It needs his computer on, the Claude desktop app open and signed in to Classroom in the built-in browser. It updates the GitHub repo only (not the old Claude artifact copy).

### Status
- Working and live: class cards, Stream/Classwork/People, assignments with real thumbnails, hidden AI, accounts with email codes (Clerk, 100 a month), devices list, trusted browsers, notifications bell, dev panel, archived classes, real Drive folders per class, Google Classroom-style card dragging and side menu.
- Dec 15, 2026:
  - The class page's top-right ⋮ has Copy link, Move (To beginning / After a class / To end), Hide (or Unhide if hidden), Unenroll, Report abuse (says it isn't available in this demo).
  - Hidden classes leave Home. "Show hidden classes" under the classes lists them; open one and use the class page ⋮ → Unhide.
  - All the ⋮ menus inside classes that said "No extra options in this demo" now have Copy link (teacher posts also have Report abuse). The class page's top ⋮ has Copy link and Unenroll. Your own posts: Delete, Copy link.
  - The teacher profile circle on Home cards can't be selected, copied, dragged or right-click copied.
  - The first daily sync ran on Dec 14, 2026 (commit "Sync classwork from Classroom").
  - AI chat redone to feel like Claude's app (Dec 15, evening): warm calm colours in light and dark, answers in a serif font, a new chat shows the greeting and message box together in the middle, small suggestion chips, rounded orange send button, no Claude logo. Answers appear smoothly instead of in jumps. Web pages, games and SVG pictures the AI makes show as a card in the chat and open beside it with a live preview (Preview/Code switch, full-screen button).
  - Share chat: share button at the top of the AI chat makes a read-only link (#share-<id>) anyone can open, even signed out; Update link, Stop sharing; rude words in the student's messages or title block it; 20 new links a day per account; the owner's bell notes each new link; the sharer or the site owner can remove it from the shared page; deleting an account removes its links. Server: api/share.js (Redis keys share/<id>.json, sharesby/<eid>.json).
  - Class cards: the ⋮ is back, in the bottom bar right after the folder icon (not on the picture), like Google Classroom; archived cards too; on phones (cards are only the picture) it sits in the corner. Menu: Move ▸ (To beginning / After / To end), Hide, Unenroll, Report abuse.
  - Sign-in / sign-up page: the site's own original open-book logo (purple square). Google's Classroom logo is NOT used there: a sign-in page with Google's logo could be mistaken for Google's real sign-in (Claude declined that part). The "Not affiliated with Google" note stays.
- Dec 16, 2026: the bell panel, the 9-dot favourites menu, the profile menu and the + menu close each other (only one open at a time).
- Dec 28, 2026:
  - The AI no longer opens from a profile picture. Double or triple click any empty space (Settings › Access & security › How the AI opens, also in the profile menu; default Double), then the lock code. Touch screens say Double tap / Triple tap. Esc leaves the AI, even while it is answering. Setting is `S.ai.tap` (2 or 3).
  - Adrian changed the sign-in page logo himself to Google's Classroom logo. Claude advised against it and won't help with that part; his own picture is fine.
  - AI chat restyled ChatGPT-style (neutral white / dark grey, system sans font, plain sidebar rows, name menu top left, Share button, round black send button, one-line greeting with the message box centred and 4 suggestion chips under it). No OpenAI logo or name. This replaces the Dec 15 warm look; styles are in `<style id="aiLook">`.
  - AI models updated: Sonnet 5.6 (default), Opus 5.6, Haiku 5.5 (still the newest Haiku; free accounts), Fable 5.2. Old saved choices move up by themselves (`newModel`).
  - Each AI reply keeps the picture and name of whoever wrote it (`m.ps`; replies from before use `S.ai.ps0`). Every message and reply shows its time (`m.at`); messages from before this have none.
  - AI chat layout fixes: message-box menus open beside their button towards the side with room (`placeMenu`), the jump-to-latest button sits above the box, the chat stays at the newest message when the side panel or sidebar changes its size, one row of short suggestion chips, tidier phone layout (on phones with voice, the camera is inside +).
  - Personalities removed: there is one AI and it has no name (the name Milo went on Dec 28, 2026 too). It is "AI assistant" at the top of the chat, and replies show only the icon and time. AIs you make yourself keep their names. Settings › AI assistant has a Tone setting instead (Friendly, Straight to the point, Hype, Calm; `TONES`, `S.ai.tone`), open to free accounts too. The old ones stay in `PERS` only so replies they already wrote keep their picture.
  - ChatGPT-style features (all in the "More AI features" block of index.html):
    - + menu (`toolsHTML`): files, photo, Study and learn, Create image, Deep research, Web search, AIs, and the other modes. The active one shows as a blue chip. Create image and Deep research switch off after one message.
    - Deep research: up to 6 web searches and 3 page reads per question (about 1 cent a search, on the owner's API key). Owner only.
    - "/" commands (`slashCmds`), also `/study fractions` in one go.
    - AIs: 8 ready-made (`BOTS`) and up to 20 of your own (`S.ai.bots`), rude names blocked. A chat keeps its AI in `chat.bot`; replies keep its name and icon in `m.bt`.
    - Temporary chat (`cur.temp`): never saved, no memory in or out.
    - Library (`libItems`), Archive (`chat.arch`), Branch in new chat, Try again menu (longer, shorter, easier, another model), one ⋯ menu per chat, voice and speed in Settings › AI features & look.
    - Free accounts: AIs, Create image and Deep research are locked as upgrades. The study modes work, with short prompts written in `api/ai.js` (`FREE_MODES`).
  - Real photos (`photos` block, `photoFind`/`drawPhotos`/`openPhoto`): looked up on Wikipedia and Wikimedia Commons from the browser, no key. Freely licensed pictures only, always with photographer and licence. Only people, places, animals and things with their own Wikipedia page, never classmates, teachers or other private people. Some subjects are blocked (`PH_NO`). Works for free accounts.
  - Esc: closes what's open on top; otherwise it leaves the AI right away, even mid-answer (the part written so far is kept).
- Known: the model for the daily sync is Opus 5.5; Adrian can switch it to Haiku 5.5 himself (open the task in the Claude desktop app on his computer, Edit, pick the model).

### Next steps
- Waiting for Adrian to sign in to Google Classroom in the Claude app's built-in browser (it was signed out on Dec 15 evening). Then: copy the real Classroom's card ⋮ menu, the 9-dot menu ("Your favorites") and the side bar exactly. The daily sync also needs that sign-in.
- Optional, only if he asks: Brevo email (needs BREVO_API_KEY and MAIL_FROM added in Vercel by him or his mom).
- Earlier parts of the chat (before Dec 14, 2026) were compacted, so only Adrian's messages from then are in the chat log, not Claude's replies.
