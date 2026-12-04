// Builds docs/manual/tecan-d300-craft-install.pdf (how to install on Windows, Mac and Linux) from
// install.template.html. Version from crates/d300-app/tauri.conf.json. Needs Google Chrome (CHROME_PATH to override).
//   cd tools/manual && node build_install.mjs
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const OUT = process.env.MANUAL_OUT || join(ROOT, 'docs', 'manual');
const WORK = process.env.MANUAL_WORK || join(ROOT, 'target', 'manual-work');
const version = JSON.parse(readFileSync(join(ROOT, 'crates', 'd300-app', 'tauri.conf.json'), 'utf8')).version;
// local date (was: toISOString(), the UTC date, a day ahead in the evening west of Greenwich)
const date = new Date().toLocaleDateString('sv-SE');
const html = readFileSync(join(HERE, 'install.template.html'), 'utf8').replaceAll('{{VERSION}}', version).replaceAll('{{DATE}}', date);
if (/\{\{\w+\}\}/.test(html)) throw new Error('unfilled placeholder in install.template.html');
mkdirSync(WORK, { recursive: true });
const src = join(WORK, 'install.html');
writeFileSync(src, html);
const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : 'chrome', executablePath: process.env.CHROME_PATH, headless: true });
const page = await browser.newPage();
await page.emulateMedia({ media: 'print', colorScheme: 'light' });
await page.goto(pathToFileURL(src).href, { waitUntil: 'networkidle' });
await page.pdf({
  path: join(OUT, 'tecan-d300-craft-install.pdf'), format: 'A4', printBackground: true, preferCSSPageSize: true,
  displayHeaderFooter: true, headerTemplate: '<span></span>',
  footerTemplate: `<div style="font:8px Helvetica,Arial,sans-serif;color:#777;width:100%;padding:0 15mm;display:flex;justify-content:space-between"><span>Tecan D300 Craft ${version} — how to install</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
});
await browser.close();
console.log(`tecan-d300-craft-install.pdf (${version}) → ${OUT}`);
