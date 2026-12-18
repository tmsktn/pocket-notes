// End-to-end checks of browser-storage mode in Edge, as on a laptop where policy
// blocks folder access:  node test/book.mjs [screenshot-dir]
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const shots = process.argv[2];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-book-'));
const url = f => pathToFileURL(f).href;
const app = fileURLToPath(new URL('../notes.html', import.meta.url));
const D = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('sv'); };

// Synthetic Obsidian folder to import.
const src = path.join(tmp, 'My Vault');
const put = (p, data) => { fs.mkdirSync(path.dirname(path.join(src, p)), { recursive: true }); fs.writeFileSync(path.join(src, p), data); };
put('Work/Meeting.md', `# Meeting\r\n\r\n- [ ] Send minutes 📅 ${D(0)}\r\n![[chart.png]]\r\n`);
put('Ideas.md', '\uFEFFIdeas with a BOM and [[Meeting]]\n');
put('attachments/chart.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
put('.obsidian/app.json', '{}');
put('notes.txt', 'skip me');

const errors = [], requests = [];
let failed = 0, page, ctx;
const step = async (name, fn) => {
  try { await fn(); console.log('ok   ', name); }
  catch (e) { failed++; console.log('FAIL ', name, '\n      ', e.message.split('\n').slice(0, 10).join('\n       ')); if (shots) await page.screenshot({ path: `${shots}/book-fail-${failed}.png` }).catch(() => {}); }
};
/** A separate Edge profile is a separate laptop, as far as browser storage goes. */
async function laptop(name) {
  const c = await chromium.launchPersistentContext(path.join(tmp, name), { channel: 'msedge', headless: true, acceptDownloads: true, viewport: { width: 1280, height: 820 } });
  await c.addInitScript(() => { window.showDirectoryPicker = () => Promise.reject(new DOMException('Blocked by policy', 'NotAllowedError')); });
  const p = c.pages()[0] || await c.newPage();
  p.setDefaultTimeout(5000);
  p.on('pageerror', e => errors.push(e.message));
  p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  p.on('request', r => { if (!/^(file|blob|data):/.test(r.url())) requests.push(r.url()); });
  return [c, p];
}
const title = n => page.waitForFunction(n => document.querySelector('.title')?.value === n, n);
const menu = async item => { await page.locator('nav .vault').click(); await page.getByRole('option', { name: new RegExp(item) }).click(); };
const save = async (as, how = () => page.keyboard.press('ControlOrMeta+s')) => {
  const dl = page.waitForEvent('download'); await how(); const d = await dl;
  assert.equal(d.suggestedFilename(), as.endsWith('.zip') ? d.suggestedFilename() : 'notes.html');
  const f = path.join(tmp, as); await d.saveAs(f); return f;
};

[ctx, page] = await laptop('laptop-a');
await page.goto(url(app));

await step('a blocked folder picker offers browser storage instead', async () => {
  await page.getByRole('button', { name: 'Open a folder' }).click();
  await page.getByText(/won’t let this page open folders/).waitFor();
  await page.getByRole('button', { name: 'Use browser storage' }).click();
  await page.getByRole('heading', { name: 'Tasks' }).waitFor();
  assert.equal(await page.locator('nav .vault').innerText(), 'Notes in this browser ▾');
});
await step('notes are kept in the browser across reloads', async () => {
  await page.keyboard.press('Alt+n'); await page.getByLabel('New note').last().fill('Plan'); await page.keyboard.press('Enter');
  await title('Plan');
  await page.keyboard.type('Hello <script>alert(1)</script> & </script>'); await page.keyboard.press('Enter');
  await page.keyboard.type('- [ ] Book flights 📅 ' + D(1));
  await page.waitForFunction(() => document.getElementById('status').textContent === 'Saved');
  await page.waitForTimeout(300);
  await page.reload();
  await title('Plan');
  assert.match(await page.locator('.cm-content').innerText(), /Hello <script>alert\(1\)<\/script> & <\/script>\n ?Book flights/);
});
await step('imports an Obsidian folder, skipping settings and other files', async () => {
  const fc = page.waitForEvent('filechooser'); await menu('Import a folder'); await (await fc).setFiles(src);
  await page.getByText('Imported 3 files. Skipped 1').waitFor();
  await page.locator('#tree .file', { hasText: /^Meeting$/ }).click(); await title('Meeting');
  await page.locator('.md-image img').waitFor();
  assert.ok((await page.locator('#tree').innerText()).includes('Work'));
});
let saved;
await step('save to file downloads this page with the notes inside', async () => {
  assert.equal(await page.locator('#filestate').innerText(), 'Save to file');
  saved = await save('saved-1.html');
  assert.equal(await page.locator('#filestate').innerText(), 'Saved to file');
  const html = fs.readFileSync(saved, 'utf8'), orig = fs.readFileSync(app, 'utf8');
  const code = s => s.slice(s.indexOf('<script id="app-js">'));
  assert.equal(code(html), code(orig), 'the app code in the saved file differs');
  assert.equal(html.match(/content="([^"]+)"/)[1], orig.match(/content="([^"]+)"/)[1]);
  assert.ok(html.includes('Send minutes') && !html.includes('<script>alert'));
});
await step('the saved file opens on another laptop with everything intact', async () => {
  const [c2, p2] = await laptop('laptop-b');
  const keep = page; page = p2;
  await page.goto(url(saved));
  await page.getByRole('heading', { name: 'Tasks' }).waitFor();
  const t = await page.locator('#tlist').innerText();
  assert.ok(t.includes('Send minutes') && t.includes('Book flights'), t);
  const zip = await save('export.zip', () => menu('Export as .zip'));
  const unzip = p => execFileSync('unzip', ['-p', zip, p]);
  assert.deepEqual(unzip('Work/Meeting.md'), fs.readFileSync(path.join(src, 'Work/Meeting.md')));
  assert.deepEqual(unzip('Ideas.md'), fs.readFileSync(path.join(src, 'Ideas.md')));
  assert.deepEqual(unzip('attachments/chart.png'), fs.readFileSync(path.join(src, 'attachments/chart.png')));
  // Laptop B works on and saves a newer file.
  await page.getByRole('checkbox', { name: 'Complete: Send minutes' }).click();
  await page.waitForFunction(() => !document.querySelector('#tlist').innerText.includes('Send minutes'));
  saved = await save('saved-2.html');
  if (shots) await page.screenshot({ path: `${shots}/book-b.png` });
  await c2.close(); page = keep;
});
await step('an older saved file never overrides newer browser notes', async () => {
  await page.locator('#tree .file', { hasText: /^Plan$/ }).click(); await title('Plan');
  await page.locator('.cm-line').last().click(); await page.keyboard.press('End'); await page.keyboard.type(' and hotel');
  await page.waitForFunction(() => document.getElementById('filestate').textContent === 'Save to file');
  await page.waitForTimeout(400);
  await page.goto(url(path.join(tmp, 'saved-1.html')));
  await title('Plan');
  assert.ok((await page.locator('.cm-content').innerText()).includes('and hotel'));
});
await step('a newer file from elsewhere asks first, and backs up the browser copy', async () => {
  await page.goto(url(saved));
  await page.getByRole('heading', { name: 'Which notes do you want?' }).waitFor();
  const dl = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Open the file’s notes' }).click();
  const backup = path.join(tmp, 'backup.zip'); await (await dl).saveAs(backup);
  assert.ok(execFileSync('unzip', ['-p', backup, 'Plan.md']).toString().includes('and hotel'));
  await page.locator('#go-tasks').click();
  await page.locator('#tlist').getByText('Book flights').waitFor();
  assert.ok(!(await page.locator('#tlist').innerText()).includes('Send minutes'));
  await page.reload(); await page.locator('#go-tasks').waitFor();
  assert.ok(!(await page.getByText('Which notes do you want?').count()));
});
await step('no page errors and no network requests', async () => {
  assert.deepEqual(errors, []); assert.deepEqual(requests, []);
});
await ctx.close();
fs.rmSync(tmp, { recursive: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
