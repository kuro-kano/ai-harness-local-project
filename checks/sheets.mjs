// Contact sheets of the screenshots of ui.mjs and models.mjs, made by Chromium, in out/sheets. With arguments only of
// those whose name begins with one of them: node checks/sheets.mjs 52 53
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const dir = path.join(import.meta.dirname, 'out/screenshots');
const out = path.join(import.meta.dirname, 'out/sheets');
const only = process.argv.slice(2);
// Else a sheet of an earlier run stays beside the new ones.
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const all = readdirSync(dir).filter((f) => f.endsWith('.png') && (only.length === 0 || only.some((name) => f.startsWith(name))));
const wide = (theme) => all.filter((f) => f.includes(theme) && !f.includes('narrow'));
const groups = { narrow: [all.filter((f) => f.includes('narrow')), 6, 300], dark: [wide('-dark'), 4, 480], light: [wide('-light'), 4, 480] };
const b = await chromium.launch();
for (const [name, [files, cols, width]] of Object.entries(groups)) {
  for (let i = 0; i * cols * 2 < files.length; i++) {
    const part = files.slice(i * cols * 2, (i + 1) * cols * 2);
    const p = await b.newPage({ viewport: { width: cols * (width + 12), height: 800 } });
    await p.setContent(`<body style="margin:0;background:#888;font:14px sans-serif;display:grid;grid-template-columns:repeat(${cols},${width}px);gap:12px;align-items:start">` + part.map((f) => `<figure style="margin:0"><figcaption>${f}</figcaption><img width=${width} src="data:image/png;base64,${readFileSync(path.join(dir, f)).toString('base64')}"></figure>`).join(''));
    await p.screenshot({ path: path.join(out, `${name}-${i + 1}.png`), fullPage: true });
    await p.close();
  }
}
await b.close();
