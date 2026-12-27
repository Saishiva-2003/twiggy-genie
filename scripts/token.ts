/** Prints a test bearer token from a running server. Usage: npm run token -- veg Bengaluru 500 peanut,dairy */
const [diet = 'veg', city = 'Bengaluru', budget = '500', allergens = ''] = process.argv.slice(2);
const base = process.env.TWIGGY_URL ?? 'http://localhost:8787';
const res = await fetch(`${base}/api/eval/token`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ diet, city, budget: Number(budget), allergens: allergens.split(',').filter(Boolean) }),
});
console.log(JSON.stringify(await res.json(), null, 2));
if (!res.ok) process.exit(1);
export {};
