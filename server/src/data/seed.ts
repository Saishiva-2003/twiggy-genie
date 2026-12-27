import type { Db } from '../db.ts';
import { loadDataset, type Dataset } from './load.ts';

/** Inserts the dataset if the catalogue is empty. Whole tables go in as one JSON parameter each. */
export async function seed(db: Db, dataset?: Dataset): Promise<{ seeded: boolean; restaurants: number; dishes: number }> {
  const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM restaurants');
  if (n > 0) {
    const [{ d }] = await db.query<{ d: number }>('SELECT count(*)::int AS d FROM dishes');
    return { seeded: false, restaurants: n, dishes: d };
  }
  const data = dataset ?? loadDataset();
  data.report.warnings.forEach((w) => console.warn('[data]', w));
  await db.tx(async (q) => {
    await q.query('INSERT INTO restaurants SELECT * FROM jsonb_populate_recordset(null::restaurants, $1::jsonb)', [JSON.stringify(data.restaurants)]);
    await q.query('INSERT INTO dishes SELECT * FROM jsonb_populate_recordset(null::dishes, $1::jsonb)', [JSON.stringify(data.dishes)]);
  });
  console.log(`[data] seeded ${data.restaurants.length} restaurants and ${data.dishes.length} dishes from the ${data.source} dataset`);
  return { seeded: true, restaurants: data.restaurants.length, dishes: data.dishes.length };
}
