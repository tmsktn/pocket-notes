# Pocket Notes

An Obsidian-style notes and tasks app in **one HTML file**. Nothing to install: copy `notes.html`
to the laptop and open it in Edge or Chrome.

## Two ways to keep notes

**In the browser (works on managed laptops).** Click **Keep notes in this browser**. Notes save
in Edge's own storage as you type. **Save to file** (Ctrl+S) downloads a copy of `notes.html` with
all your notes inside, like TiddlyWiki. Opening that file anywhere brings your notes back, so it's
also your backup. Browser storage can be cleared by IT policy or by clearing browsing data, so
save to file regularly. The button in the bottom-left corner shows whether you have unsaved
changes.

- Each save lands in Downloads as `notes.html`, `notes (1).html` and so on. Open the newest one.
  To overwrite one file instead, turn on Edge's **Settings > Downloads > Ask me what to do with
  each download**.
- If you open a saved file while the browser holds newer notes, the browser's notes win. If both
  have changes, the app asks, and downloads a .zip of the version you don't pick.
- **Import a folder** (the menu under the notebook name) copies an existing Obsidian or Foam vault
  in. **Export as .zip** gives you every note back as a `.md` file.

**In a folder.** Click **Open a folder** to edit `.md` files on disk directly. Many company laptops
block this (Edge policy `DefaultFileSystemWriteGuardSetting`). When that happens, the app offers
browser storage instead.

## Set up on Windows

1. Copy `notes.html` somewhere permanent, such as `Documents\PocketNotes\notes.html`.
2. Double-click it. If another browser opens, right-click it and choose **Open with > Microsoft Edge**.
3. Choose **Keep notes in this browser**. To bring in an existing vault, open the menu under the
   notebook name and choose **Import a folder**.

## What it does

- Formatted editing. Markdown syntax appears only around the cursor. Tables are edited cell by cell.
- Type `/` for headings, tasks, tables, due dates and templates, and `[[` to link notes.
- **Tasks** lists every open `- [ ]` across all notes by due date. It reads and writes the Obsidian
  Tasks format (`📅 ⏳ 🛫 ✅ 🔁 ⏫`), including repeating tasks.
- `#tags`, inline or in frontmatter, show as pills. Click one, or **Tags** in the sidebar, to see the notes
  that have it. `#work` also finds nested tags like `#work/meeting`. In Tasks, clicking a tag filters the list.
- Daily notes, templates (`Templates` or Foam's `.foam/templates`), backlinks, outline, tags, search,
  and pasted images (saved in `attachments`).
- Renaming a note updates `[[links]]` to it. Deleted notes go to `.trash` in your notes folder.

Not included: graph view, canvas, plugins, embedded notes, and ```` ```tasks ```` query blocks (shown as code).

| Shortcut | Action |
| --- | --- |
| Ctrl+P | Open or create a note |
| Ctrl+Shift+F | Search |
| Ctrl+Enter | Make a task, or tick it |
| Ctrl+B, Ctrl+I, Ctrl+K | Bold, italic, link |
| Ctrl+E | Show Markdown source |
| Alt+N, Alt+D, Alt+T | New note, today's note, tasks |
| Alt+Left, Alt+Right | Back, forward |

## Your files

In folder mode, notes save 0.7 seconds after you stop typing. Opening a note never rewrites it, and
line endings are kept. If a file was changed elsewhere (OneDrive, VS Code), your version is saved next to it as a
"conflict" copy. Files that aren't UTF-8 are left alone.

## Checking that it is private

The browser enforces this, so you don't have to take the app's word for it:

- Open `notes.html` in a text editor. The `Content-Security-Policy` near the top has
  `default-src 'none'` and `connect-src 'none'`, which block requests, web images, frames and forms.
  It also allows only the one script with the listed hash, so nothing in a note can run code.
- Press F12, open **Network**, and use the app. The list stays empty.
- The build fails if the bundle contains network calls, WebRTC, workers or `eval`.

What this does not cover:

- Clicking a web link opens that site. The policy doesn't restrict page navigation.
- The browser itself, its extensions, and your employer's monitoring tools can still see the page.
- Your notes folder, if OneDrive or a backup tool syncs it.

Browser spell-check is off on purpose, because enhanced spell-check can send text to a cloud service.

## Checking that it hasn't changed

The app has no updater. To confirm the file is the same one you built, compare the output of this with
`notes.html.sha256`:

    certutil -hashfile notes.html SHA256

A file saved with your notes inside has a different hash, because it contains your notes. Its code is
copied byte for byte from the running page, and the security policy still lists the same script hash,
so the browser won't run anything else.

## Development

    npm ci
    npm run build                    # writes notes.html and notes.html.sha256
    npm test                         # text and task logic
    npm run test:browser             # Edge: real folder on disk, then browser storage with folders blocked
    node test/browser.mjs chrome     # Chrome, stand-in folder

Dependency versions are exact and locked, so the app changes only when you rebuild it.

## Licence

MIT, see [LICENSE](LICENSE). `notes.html` also contains CodeMirror and Lezer, which are MIT-licensed
(copyright Marijn Haverbeke and others); their notice is at the top of that file.
