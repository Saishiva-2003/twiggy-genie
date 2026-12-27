/** Deletes everything (users and orders too) and loads the catalogue again. */
import { openDb } from '../server/src/db.ts';
import { seed } from '../server/src/data/seed.ts';

const db = await openDb();
if (db.kind === 'postgres' && !process.argv.includes('--yes')) {
  console.error('DATABASE_URL points at a real Postgres. This deletes all users and orders there. Run: npm run db:reset -- --yes');
  process.exit(1);
}
await db.query('TRUNCATE users, profiles, tokens, restaurants, dishes, carts, cart_items, orders, order_items, order_events, confirmations, conversations');
await seed(db);
await db.close();
