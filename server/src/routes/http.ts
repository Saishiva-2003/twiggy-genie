import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';
import type { Db } from '../db.ts';
import { AppError } from '../errors.ts';
import { authenticate, type User } from '../services/auth.ts';

export const SESSION_COOKIE = 'twiggy_session';

export const readCookie = (req: Request, name: string): string | undefined =>
  req.headers.cookie?.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

export const tokenOf = (req: Request): string | undefined =>
  /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? readCookie(req, SESSION_COOKIE);

export type Authed = Request & { user: User };
export const requireUser = (db: Db): RequestHandler => async (req, _res, next) => {
  const user = await authenticate(db, tokenOf(req));
  if (!user) throw new AppError('UNAUTHENTICATED', 'Please log in.', 401);
  (req as Authed).user = user;
  next();
};

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const r = schema.safeParse(input ?? {});
  if (r.success) return r.data;
  const first = r.error.issues[0];
  throw new AppError('INVALID_INPUT', `${first.path.join('.') || 'body'}: ${first.message}`, 400);
}

/** Small fixed-window limiter, per IP and per process. Enough to slow password guessing on one instance. */
export function rateLimit(max: number, windowMs: number): RequestHandler {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req, _res, next) => {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    const key = req.ip ?? '';
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) throw new AppError('RATE_LIMITED', 'Too many requests. Wait a minute and try again.', 429);
    next();
  };
}

export function sse(res: Response): (event: unknown) => void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  return (event) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`); };
}

export const errorHandler = (err: any, _req: Request, res: Response, next: NextFunction): void => {
  if (res.headersSent) return next(err);
  if (err instanceof AppError) { res.status(err.status).json(err.toJSON()); return; }
  if (err?.type === 'entity.parse.failed') { res.status(400).json({ error: { code: 'INVALID_JSON', message: 'The body is not valid JSON.' } }); return; }
  if (err?.type === 'entity.too.large') { res.status(413).json({ error: { code: 'TOO_LARGE', message: 'The body is too large.' } }); return; }
  console.error('[http]', err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
};
