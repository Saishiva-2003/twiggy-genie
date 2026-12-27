import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db, Queryable } from '../db.ts';
import { AppError } from '../errors.ts';
import { cityKey } from '../domain/geo.ts';
import { canonicalAllergens, parseDiet, type Diet } from '../domain/safety.ts';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export type TokenKind = 'session' | 'mcp' | 'eval' | 'genie';
export interface User {
  id: string; name: string; email: string | null; is_eval: boolean;
  address: string; city: string; lat: number | null; lng: number | null;
  diet: Diet; allergens: string[]; budget: number | null;
}

export const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 64)).toString('hex')}`;
}
async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, key] = stored.split(':');
  return timingSafeEqual(Buffer.from(key, 'hex'), await scryptAsync(password, Buffer.from(salt, 'hex'), 64));
}
// Checked when the email is unknown, so response time doesn't reveal which emails exist.
const DUMMY_HASH = hashPassword('not-a-real-password');

const dietField = z.string().transform((v, ctx): Diet => {
  const d = parseDiet(v);
  if (!d) {
    ctx.addIssue({ code: 'custom', message: 'diet must be one of veg, jain, eggetarian, nonveg' });
    return z.NEVER;
  }
  return d;
});
const allergenField = z.array(z.string().max(60)).max(30).transform(canonicalAllergens);

export const profileSchema = z.object({
  address: z.string().trim().min(3).max(300),
  city: z.string().trim().min(2).max(80),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
  diet: dietField,
  allergens: allergenField.default([]),
  budget: z.number().positive().max(100_000).nullish(),
});
export const signupSchema = profileSchema.extend({
  name: z.string().trim().min(1).max(80),
  email: z.email().max(200).transform((e) => e.toLowerCase()),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});
/** The contract used by the automated tests. Everything except diet may be left out. */
export const evalProfileSchema = z.object({
  diet: dietField,
  allergens: allergenField.nullish(),
  city: z.string().trim().max(80).nullish(),
  budget: z.number().positive().max(1_000_000).nullish(),
});

const USER_SQL = `SELECT u.id, u.name, u.email, u.is_eval, p.address, p.city, p.lat, p.lng, p.diet, p.allergens,
  p.budget_paise FROM users u JOIN profiles p ON p.user_id = u.id`;
const toUser = ({ budget_paise, ...u }: any): User => ({ ...u, budget: budget_paise === null ? null : budget_paise / 100 });

export async function getUser(q: Queryable, id: string): Promise<User> {
  const [row] = await q.query(`${USER_SQL} WHERE u.id = $1`, [id]);
  if (!row) throw new AppError('UNAUTHENTICATED', 'User not found.', 401);
  return toUser(row);
}

/** Use the dataset's spelling of the city when we have it, so "Bangalore" finds "Bengaluru". */
async function resolveCity(q: Queryable, city?: string | null): Promise<string> {
  const rows = await q.query<{ city: string }>('SELECT city FROM restaurants GROUP BY city ORDER BY count(*) DESC, city');
  if (!city) return rows[0]?.city ?? '';
  return rows.find((r) => cityKey(r.city) === cityKey(city))?.city ?? city;
}

type Profile = z.output<typeof profileSchema>;
async function writeProfile(q: Queryable, userId: string, p: Profile): Promise<void> {
  await q.query(
    `INSERT INTO profiles (user_id, address, city, lat, lng, diet, allergens, budget_paise)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id) DO UPDATE SET address=$2, city=$3, lat=$4, lng=$5, diet=$6, allergens=$7, budget_paise=$8`,
    [userId, p.address, await resolveCity(q, p.city), p.lat ?? null, p.lng ?? null, p.diet, p.allergens,
      p.budget ? Math.round(p.budget * 100) : null],
  );
}

export async function signup(db: Db, input: z.output<typeof signupSchema>): Promise<User> {
  const hash = await hashPassword(input.password);
  return db.tx(async (q) => {
    const id = newId('usr');
    const rows = await q.query(
      'INSERT INTO users (id, email, password_hash, name) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO NOTHING RETURNING id',
      [id, input.email, hash, input.name],
    );
    if (!rows.length) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists.', 409);
    await writeProfile(q, id, input);
    return getUser(q, id);
  });
}

export async function login(db: Db, email: string, password: string): Promise<User> {
  const [row] = await db.query('SELECT id, password_hash FROM users WHERE email = $1 AND password_hash IS NOT NULL', [email.toLowerCase()]);
  const ok = await verifyPassword(password, row?.password_hash ?? (await DUMMY_HASH));
  if (!row || !ok) throw new AppError('BAD_CREDENTIALS', 'Wrong email or password.', 401);
  return getUser(db, row.id);
}

export async function updateProfile(db: Db, userId: string, p: Profile): Promise<User> {
  await writeProfile(db, userId, p);
  return getUser(db, userId);
}

export async function createEvalUser(db: Db, p: z.output<typeof evalProfileSchema>): Promise<{ token: string; user: User }> {
  const user = await db.tx(async (q) => {
    const id = newId('usr');
    await q.query('INSERT INTO users (id, name, is_eval) VALUES ($1, $2, true)', [id, 'Eval user']);
    const city = await resolveCity(q, p.city);
    await writeProfile(q, id, { address: `Test address, ${city}`, city, diet: p.diet, allergens: p.allergens ?? [], budget: p.budget });
    return getUser(q, id);
  });
  return { token: await issueToken(db, user.id, 'eval', 24 * 3600), user };
}

export async function issueToken(q: Queryable, userId: string, kind: TokenKind, ttlSeconds: number, label = ''): Promise<string> {
  const token = `twg_${kind}_${randomBytes(32).toString('base64url')}`;
  await q.query(
    `INSERT INTO tokens (hash, user_id, kind, label, expires_at) VALUES ($1,$2,$3,$4, now() + $5::int * interval '1 second')`,
    [sha256(token), userId, kind, label, ttlSeconds],
  );
  return token;
}
export async function authenticate(q: Queryable, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const [row] = await q.query('SELECT user_id FROM tokens WHERE hash = $1 AND expires_at > now()', [sha256(token)]);
  return row ? getUser(q, row.user_id) : null;
}
export const revokeToken = (q: Queryable, token: string) => q.query('DELETE FROM tokens WHERE hash = $1', [sha256(token)]);

export const listMcpTokens = (q: Queryable, userId: string) =>
  q.query(`SELECT substr(hash, 1, 12) AS id, label, created_at, expires_at FROM tokens
           WHERE user_id = $1 AND kind = 'mcp' AND expires_at > now() ORDER BY created_at DESC`, [userId]);
export const revokeMcpToken = (q: Queryable, userId: string, id: string) =>
  q.query(`DELETE FROM tokens WHERE user_id = $1 AND kind = 'mcp' AND substr(hash, 1, 12) = $2`, [userId, id]);
