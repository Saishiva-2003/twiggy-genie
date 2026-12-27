import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { z } from 'zod';
import { config, ROOT } from './config.ts';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';
import { runTurn } from './genie/agent.ts';
import { mcpHandler } from './mcp/server.ts';
import { apiRouter } from './routes/api.ts';
import { errorHandler, parse, rateLimit, requireUser, sse, type Authed } from './routes/http.ts';
import { startSimulator } from './services/orders.ts';

export function createApp(db: Db): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  app.use(express.json({ limit: '256kb' }));

  app.all('/mcp', mcpHandler(db));
  app.use('/api', apiRouter(db));
  app.post('/api/genie/chat', requireUser(db), rateLimit(600, 60_000), async (req, res) => {
    const body = parse(z.object({ message: z.string().trim().min(1).max(2000), conversation_id: z.string().optional() }), req.body);
    const send = sse(res);
    // Genie reaches Twiggy the way any other assistant does: over HTTP, through /mcp.
    const { port } = req.socket.address() as AddressInfo;
    try {
      await runTurn(db, (req as Authed).user, { conversation_id: body.conversation_id, text: body.message }, `http://127.0.0.1:${port}/mcp`, send);
    } catch (err) {
      if (!(err instanceof AppError)) console.error('[genie]', err);
      send({ type: 'error', message: err instanceof AppError ? err.message : 'Something went wrong. Please try again.' });
    }
    res.end();
  });
  app.use('/api', (_req, _res, next) => next(new AppError('NOT_FOUND', 'No such endpoint.', 404)));

  const dist = path.join(ROOT, 'web', 'dist');
  if (fs.existsSync(dist)) {
    app.use(express.static(dist));
    app.get(/.*/, (_req, res) => { res.sendFile(path.join(dist, 'index.html')); });
  }
  app.use(errorHandler);
  return app;
}

export async function listen(db: Db, port = config.port): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const stop = startSimulator(db);
  const server = await new Promise<Server>((resolve, reject) => {
    const s = createApp(db).listen(port, (err?: Error) => (err ? reject(err) : resolve(s)));
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
    async close() {
      stop();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
