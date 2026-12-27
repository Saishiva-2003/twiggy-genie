import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['tests/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 60_000, env: { LLM_API_KEY: '', DATABASE_URL: process.env.TEST_DATABASE_URL ?? '', DATA_DIR: 'tests/fixtures' } } });
