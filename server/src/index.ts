import { config } from './config.ts';
import { seed } from './data/seed.ts';
import { openDb } from './db.ts';
import { listen } from './app.ts';

const db = await openDb();
await seed(db);
const { close } = await listen(db);
console.log(`[twiggy] API and MCP on http://localhost:${config.port}  (MCP endpoint: /mcp)`);
console.log(`[twiggy] database: ${db.kind}, Genie engine: ${config.llm.apiKey ? config.llm.model : 'built-in planner (set LLM_API_KEY to use an LLM)'}`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await close();
    await db.close();
    process.exit(0);
  });
}
