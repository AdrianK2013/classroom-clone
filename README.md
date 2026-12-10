# Classroom Clone

A student-made look-alike of an online classroom app, built for a school coding project. It has class cards, Stream, Classwork and People tabs, assignment pages with attachments, and a hidden AI assistant that opens from a chosen person's profile picture behind a secret code.

It's a single static page (`index.html`) plus the class banner images in `banners/`. Everything a visitor changes is saved only in their own browser.

## AI assistant on this website
Inside Claude the assistant runs on the viewer's Claude account. On this standalone site it needs an Anthropic API key: open **Settings › AI model** and paste a key (it's stored only in that browser and sent straight to Anthropic). Haiku 5.5 is the default model.

## Accounts & sync
Not affiliated with Google, and not Google sign-in. **Create account** takes an email and a password made up just for this app — never a real Google or school password. Sign in with the same email and password on another device to load the same classes, work, chats and settings.

The email is only an identifier (it's hashed into the storage id and never verified by email), and the data is encrypted in the browser with a key derived from the password (PBKDF2 → AES-GCM) before it's sent. So `api/sync.js` only ever stores scrambled data (in a private Vercel Blob store) under a hashed id, and the password itself is never stored or sent. Because the password is the encryption key, a forgotten password can't be recovered — the work still stays saved in the browser it was made on. Inside Claude, the page syncs through the viewer's Claude account instead.
