// A fixed window per client address, for the addresses that work without signing in and cost
// something: a password check, a stored client, a request to another server. In memory, so per
// instance.

import type { NextFunction, Request, Response } from 'express';

export function rateLimit(name: string, perMinute: number) {
  const windows = new Map<string, { start: number; count: number }>();
  setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [key, window] of windows) if (window.start < cutoff) windows.delete(key);
  }, 60_000).unref();

  return (request: Request, response: Response, next: NextFunction) => {
    // request.ip honors X-Forwarded-For only from the proxies in TRUST_PROXY.
    const key = `${name} ${request.ip}`;
    const now = Date.now();
    let window = windows.get(key);
    if (!window || now - window.start >= 60_000) windows.set(key, (window = { start: now, count: 0 }));
    if (++window.count > perMinute) return void response.status(429).set('Retry-After', '60').end();
    next();
  };
}
