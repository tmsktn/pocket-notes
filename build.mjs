// Produces notes.html: one self-contained file, pinned by its own CSP.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const css = (await build({ entryPoints: ['src/style.css'], minify: true, write: false })).outputFiles[0].text.trim();
// The page carries its own template (base64, so no markup appears inside the script) so it can save a copy of itself with notes inside.
const template = readFileSync('src/index.html', 'utf8').replace('{{CSS}}', () => css);
const out = await build({
  entryPoints: ['src/app.js'], bundle: true, minify: true, write: false, format: 'iife', target: 'chrome120',
  charset: 'ascii', legalComments: 'none', define: { VERSION: JSON.stringify(version), TEMPLATE_B64: JSON.stringify(Buffer.from(template).toString('base64')) },
});
const js = out.outputFiles[0].text.trim();

// Refuse to build if anything that can talk to a network gets into the bundle.
// CSP already blocks most of these; this also covers what CSP doesn't (WebRTC).
const NETWORK = /\b(fetch\s*\(|XMLHttpRequest|WebSocket|WebTransport|EventSource|sendBeacon|RTCPeerConnection|importScripts|serviceWorker|new Worker|SharedWorker|eval\s*\(|new Function)/g;
const hits = js.match(NETWORK);
if (hits) throw new Error(`Network or dynamic-code API in bundle: ${[...new Set(hits)].join(', ')}`);
if (/<\/script/i.test(js) || (/<!--/.test(js) && /<script/i.test(js))) throw new Error('Bundle would break out of its script tag');

const csp = [
  "default-src 'none'", "connect-src 'none'",
  `script-src 'sha256-${createHash('sha256').update(js).digest('base64')}'`,
  "style-src 'unsafe-inline'", 'img-src blob: data:', "form-action 'none'", "base-uri 'none'",
].join('; ');
const html = template.replace(/\{\{(CSP|JS|DATA)\}\}/g, (_, k) => ({ CSP: csp, JS: js, DATA: 'null' })[k]);
writeFileSync('notes.html', html);
const sha = createHash('sha256').update(html).digest('hex');
writeFileSync('notes.html.sha256', `${sha}  notes.html\n`);
console.log(`notes.html  ${(html.length / 1024).toFixed(0)} KB\nsha256      ${sha}`);
