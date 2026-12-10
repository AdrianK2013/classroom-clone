# Classroom Clone

A student-made look-alike of an online classroom app, built for a school coding project. It has class cards, Stream, Classwork and People tabs, assignment pages with attachments, and a hidden AI assistant that opens from a chosen person's profile picture behind a secret code.

It's a single static page (`index.html`) plus the class banner images in `banners/`. Everything a visitor changes is saved only in their own browser.

## AI assistant on this website
Inside Claude the assistant runs on the viewer's Claude account. On this standalone site it needs an Anthropic API key: open **Settings › AI model** and paste a key (it's stored only in that browser and sent straight to Anthropic). Haiku 5.5 is the default model.
