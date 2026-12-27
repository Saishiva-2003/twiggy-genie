/** Downloads the official dataset into data/official. Usage: npm run data:fetch [-- path-or-url-to.zip] */
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { ROOT } from '../server/src/config.ts';

const source = process.argv[2] ?? 'https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip';
const out = path.join(ROOT, 'data', 'official');

let zip: Uint8Array;
if (/^https?:/.test(source)) {
  console.log(`Downloading ${source}`);
  const res = await fetch(source);
  if (!res.ok) throw new Error(`Download failed with HTTP ${res.status}. Download it in a browser, then run: npm run data:fetch -- path/to/file.zip`);
  zip = new Uint8Array(await res.arrayBuffer());
} else zip = fs.readFileSync(source);

fs.mkdirSync(out, { recursive: true });
for (const [name, bytes] of Object.entries(unzipSync(zip))) {
  const base = path.basename(name); // flat output, so an entry can't write outside data/official
  if (!base || base.startsWith('.') || name.includes('__MACOSX') || !/\.(json|jsonl|csv|md|txt)$/i.test(base)) continue;
  fs.writeFileSync(path.join(out, base), bytes);
  console.log(`  data/official/${base} (${Math.ceil(bytes.length / 1024)} KB)`);
}
console.log('\nNext: npm run data:check   then   npm run db:reset');
