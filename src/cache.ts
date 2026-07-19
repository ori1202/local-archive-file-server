import { createClient, type RedisClientType } from 'redis';

/**
 * Redis-backed cache with graceful degradation: if REDIS_URL is unset or the
 * server is unreachable, every helper silently becomes a no-op / pass-through,
 * so the app never depends on Redis being up.
 */

const REDIS_URL = process.env['REDIS_URL'];

let client: RedisClientType | null = null;
let ready = false;

export function initCache(): void {
  if (!REDIS_URL) {
    console.log('Cache:      disabled (set REDIS_URL to enable)');
    return;
  }
  client = createClient({
    url: REDIS_URL,
    socket: { reconnectStrategy: (retries) => Math.min(retries * 500, 5000) },
  });
  client.on('ready', () => { ready = true; });
  client.on('end', () => { ready = false; });
  client.on('error', (err: Error) => {
    if (ready) console.warn(`Redis error (caching suspended): ${err.message}`);
    ready = false;
  });
  client.connect().catch((err: Error) => {
    console.warn(`Redis unavailable, running uncached: ${err.message}`);
  });
  console.log(`Cache:      ${REDIS_URL}`);
}

/**
 * Return the cached value under `key`, or run `loader`, cache its result for
 * `ttlSec`, and return it. Values must be JSON-serializable.
 */
export async function cached<T>(key: string, ttlSec: number, loader: () => T | Promise<T>): Promise<T> {
  if (ready && client) {
    try {
      const hit = await client.get(key);
      if (hit !== null) return JSON.parse(hit) as T;
    } catch {
      // fall through to the loader
    }
  }
  const value = await loader();
  if (ready && client) {
    client.set(key, JSON.stringify(value), { EX: ttlSec }).catch(() => { /* best effort */ });
  }
  return value;
}

/** Delete all cached entries whose key starts with `prefix`. */
export async function invalidate(prefix: string): Promise<void> {
  if (!ready || !client) return;
  try {
    const keys: string[] = [];
    for await (const k of client.scanIterator({ MATCH: `${prefix}*` })) {
      if (Array.isArray(k)) keys.push(...k); else keys.push(k);
    }
    if (keys.length) await client.del(keys);
  } catch {
    // stale entries expire via TTL anyway
  }
}
