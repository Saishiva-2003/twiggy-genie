import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const num = (key: string, fallback: number): number => {
  const raw = process.env[key];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${key} must be a number, got "${raw}"`);
  return n;
};

export const config = {
  port: num('PORT', 8787),
  production: process.env.NODE_ENV === 'production',
  /** Empty means: use the embedded Postgres (PGlite) stored in PGLITE_DIR. */
  databaseUrl: process.env.DATABASE_URL ?? '',
  pgliteDir: process.env.PGLITE_DIR ?? path.join(ROOT, '.data', 'pg'),
  dataDir: process.env.DATA_DIR ?? '',

  evalTokenEnabled: process.env.EVAL_TOKEN_ENABLED !== 'false',

  /** Above this total, an order needs a second confirmation. */
  highValueLimit: num('HIGH_VALUE_LIMIT', 2000),
  confirmationTtlSeconds: num('CONFIRMATION_TTL_SECONDS', 600),

  /** Order simulator. Seconds of real time spent in each stage. */
  sim: {
    acceptSeconds: num('SIM_ACCEPT_SECONDS', 15),
    startPreparingSeconds: num('SIM_START_PREPARING_SECONDS', 45),
    secondsPerMinute: num('SIM_SECONDS_PER_MINUTE', 2),
    tickMs: num('SIM_TICK_MS', 1000),
  },

  llm: {
    apiKey: process.env.LLM_API_KEY ?? '',
    baseUrl: process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/',
    model: process.env.LLM_MODEL || 'gemini-3.5-flash-lite',
    /** USD per million tokens. Used only for the cost column in the evals. */
    inputCost: num('LLM_INPUT_COST_PER_M', 0),
    outputCost: num('LLM_OUTPUT_COST_PER_M', 0),
    /** When the LLM call fails, answer with the built-in planner instead. */
    fallback: process.env.GENIE_FALLBACK !== 'off',
  },
};

export type Config = typeof config;
