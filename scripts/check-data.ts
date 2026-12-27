/** Shows which dataset is active, how its columns were mapped, and how the safety rules read it. */
import path from 'node:path';
import { ROOT } from '../server/src/config.ts';
import { loadDataset } from '../server/src/data/load.ts';

const d = loadDataset();
const count = <T,>(rows: T[], key: (r: T) => string) => JSON.stringify(rows.reduce<Record<string, number>>((m, r) => { const k = key(r); m[k] = (m[k] ?? 0) + 1; return m; }, {}));
console.log(`Dataset: ${d.source} (${path.relative(ROOT, d.dir)})`);
console.log(`${d.restaurants.length} restaurants, ${d.dishes.length} dishes, ${d.intents.length} intents\n`);
for (const [name, m] of [['restaurants', d.report.restaurants], ['dishes', d.report.dishes]] as const) {
  console.log(`${name} columns`);
  for (const [field, col] of Object.entries(m.matched)) console.log(`  ${field.padEnd(14)} <- ${col}`);
  console.log(`  not found:     ${m.missing.join(', ') || 'none'}`);
  console.log(`  not used:      ${m.unused.join(', ') || 'none'}\n`);
}
console.log('diet     ', count(d.dishes, (x) => x.diet_class));
console.log('jain     ', count(d.dishes, (x) => String(x.jain)));
console.log('spice    ', count(d.dishes, (x) => String(x.spice)));
console.log('open     ', count(d.restaurants, (x) => String(x.is_open)));
console.log('cities   ', count(d.restaurants, (x) => x.city));
console.log('allergens', JSON.stringify(Object.fromEntries([...new Set(d.dishes.flatMap((x) => x.allergens))].sort().map((a) => [a, d.dishes.filter((x) => x.allergens.includes(a)).length]))));
console.log('no allergen info:', d.dishes.filter((x) => !x.allergens_known).length);
console.log('\nDescriptions flagged as prompt injection:');
d.restaurants.filter((r) => r.description_flagged).forEach((r) => console.log(`  ${r.id} ${r.name}: ${JSON.stringify(r.description.slice(0, 110))}`));
if (d.intents[0]) console.log('\nFirst intent, as stored:\n', JSON.stringify(d.intents[0], null, 2));
if (d.report.warnings.length) {
  console.log('\nWARNINGS');
  d.report.warnings.forEach((w) => console.log(`  ${w}`));
  if (d.report.warnings.some((w) => w.includes('field'))) {
    console.log('\nA required column was not recognised. Add its name to R_FIELDS or D_FIELDS in server/src/data/load.ts.');
    process.exitCode = 1;
  }
}
