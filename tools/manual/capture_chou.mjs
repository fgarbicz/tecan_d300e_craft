// Runs the tour up to the results state, captures the 4 Chou–Talalay figures, composites 2×2.
// Usage: node tools/manual/capture_chou.mjs
// Requires: dev server on 8931, Google Chrome, ffmpeg, cwebp
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STEPS } from './steps.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.D300_URL || 'http://127.0.0.1:8931/app/';
const OUT = join(HERE, '../../docs/images/chou-talalay.webp');

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2,
  colorScheme: 'light', locale: 'en-US', acceptDownloads: true,
});
await ctx.addInitScript(() => { try { localStorage.clear(); } catch { /* */ } });
const page = await ctx.newPage();
page.on('dialog', (d) => d.dismiss());
await page.goto(BASE);
await page.waitForSelector('#stWizard');
await page.waitForTimeout(400);

let ran = 0;
for (const step of STEPS) {
  if (step.do) {
    await step.do(page);
    await page.waitForTimeout(step.title === 'Read them in' ? 1500 : 250);
    ran++;
  }
  if (step.title === 'Heat map and synergy') break;
}
console.log(`Ran ${ran} step actions`);
await page.waitForTimeout(1200);

// Collect the 4 CI-related SVG handles (MM.1S only — first occurrence of each type)
const allHandles = await page.$$('svg');
const ciHandles = [];
for (const h of allHandles) {
  const bb = await h.boundingBox();
  if (!bb || bb.width < 80) continue;
  const text = await h.evaluate(s => s.textContent || '');
  if (/combination index|isobologram|Fa.CI/i.test(text)) {
    ciHandles.push(h);
    if (ciHandles.length >= 4) break;
  }
}
console.log('CI figures captured:', ciHandles.length);

const pngs = [];
for (let i = 0; i < ciHandles.length; i++) {
  const p = join(HERE, `chou_fig${i}.png`);
  await ciHandles[i].screenshot({ path: p });
  pngs.push(p);
}
await browser.close();
if (!pngs.length) { console.error('No CI figures found'); process.exit(1); }

// Normalize all to same canvas size (uniform width × height) with white letterboxing
function pngDims(p) {
  const s = execFileSync('ffprobe', ['-v','error','-select_streams','v:0',
    '-show_entries','stream=width,height','-of','csv=p=0',p]).toString().trim();
  const [w,h] = s.split(',').map(Number); return {w,h};
}
const dims = pngs.map(pngDims);
const TW = Math.max(...dims.map(d => d.w));
const TH = Math.max(...dims.map(d => d.h));
console.log(`target cell: ${TW}×${TH}`);

const normed = pngs.map((p, i) => {
  const out = p.replace('.png', '_n.png');
  execFileSync('ffmpeg', ['-y','-loglevel','error','-update','1','-i',p,
    '-vf', `scale=${TW}:${TH}:force_original_aspect_ratio=decrease,pad=${TW}:${TH}:(ow-iw)/2:(oh-ih)/2:white`,
    out]);
  return out;
});

// Composite 2×2 (fig0+fig1 / fig2+fig3) → PNG → WebP
const topRow = join(HERE, 'chou_top.png'), botRow = join(HERE, 'chou_bot.png');
const tmpPng = join(HERE, 'chou_composite.png');
execFileSync('ffmpeg', ['-y','-loglevel','error','-i',normed[0],'-i',normed[1],'-filter_complex','hstack=inputs=2','-update','1',topRow]);
if (normed.length >= 4) {
  execFileSync('ffmpeg', ['-y','-loglevel','error','-i',normed[2],'-i',normed[3],'-filter_complex','hstack=inputs=2','-update','1',botRow]);
  execFileSync('ffmpeg', ['-y','-loglevel','error','-i',topRow,'-i',botRow,
    '-filter_complex','vstack=inputs=2,scale=1720:-2:flags=lanczos','-update','1',tmpPng]);
} else {
  execFileSync('ffmpeg', ['-y','-loglevel','error','-i',topRow,'-vf','scale=1720:-2:flags=lanczos','-update','1',tmpPng]);
}
execFileSync('cwebp', ['-q','90',tmpPng,'-o',OUT]);
console.log('→', OUT);
