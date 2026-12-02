/**
 * In-memory sliding window rate limiter.
 *
 * Each limiter instance tracks request timestamps per identifier (IP or API key)
 * and rejects requests that exceed the configured window/max.
 *
 * NOTE: This is per-process. In a multi-instance deployment, consider a
 * Redis-backed implementation instead.
 */

interface RateLimitEntry {
  timestamps: number[];
}

interface RateLimiterOptions {
  /** Maximum number of requests allowed within the window. */
  max: number;
  /** Time window in seconds. */
  windowSeconds: number;
  /** Maximum number of tracked identifiers to prevent unbounded memory growth. */
  maxEntries?: number;
}

export class RateLimiter {
  private store = new Map<string, RateLimitEntry>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  // Cleanup stale entries every 60 s to prevent memory leaks
  private cleanupInterval: ReturnType<typeof setInterval>;

  constructor(opts: RateLimiterOptions) {
    this.max = opts.max;
    this.windowMs = opts.windowSeconds * 1000;
    this.maxEntries = opts.maxEntries ?? 10_000;
    this.cleanupInterval = setInterval(() => this.cleanup(), 60_000);
    // Allow the process to exit without waiting for the interval
    if (this.cleanupInterval.unref) {
      this.cleanupInterval.unref();
    }
  }

  /**
   * Check whether the given identifier is allowed to make a request.
   * Returns `{ allowed: true, remaining }` or `{ allowed: false, retryAfterSeconds }`.
   */
  check(identifier: string): { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number } {
    const now = Date.now();
    const windowStart = now - this.windowMs;

    let entry = this.store.get(identifier);
    if (!entry) {
      // Evict oldest entry if store reaches maxEntries to bound memory usage
      if (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this.store.delete(oldestKey);
        }
      }
      entry = { timestamps: [] };
      this.store.set(identifier, entry);
    }

    // Drop timestamps outside the current window
    entry.timestamps = entry.timestamps.filter((t) => t > windowStart);

    if (entry.timestamps.length >= this.max) {
      // Earliest timestamp that will leave the window
      const oldest = entry.timestamps[0];
      const retryAfterMs = oldest + this.windowMs - now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    entry.timestamps.push(now);
    return { allowed: true, remaining: this.max - entry.timestamps.length };
  }

  /** Reset stored entries (useful for testing). */
  reset() {
    this.store.clear();
  }

  private cleanup() {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    for (const [key, entry] of this.store) {
      entry.timestamps = entry.timestamps.filter((t) => t > windowStart);
      if (entry.timestamps.length === 0) {
        this.store.delete(key);
      }
    }
  }
}

/**
 * Extract a client identifier (IP address) from request headers.
 */
export function getClientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return headers.get("x-real-ip")?.trim() || "unknown";
}

// ---------------------------------------------------------------------------
// Pre-configured limiters for MCP tool calls
// ---------------------------------------------------------------------------

/** General MCP POST requests – 20 req / min per identifier */
export const mcpGeneralLimiter = new RateLimiter({ max: 20, windowSeconds: 60 });

/** tool calls (tools/call) – 10 req / min per identifier */
export const mcpToolCallLimiter = new RateLimiter({ max: 10, windowSeconds: 60 });

/** Write-mutation tools – 5 req / min per identifier */
export const mcpWriteToolLimiter = new RateLimiter({ max: 5, windowSeconds: 60 });

/** AI-powered tools (improve_prompt) – 2 req / min per identifier */
export const mcpAiToolLimiter = new RateLimiter({ max: 2, windowSeconds: 60 });

// ---------------------------------------------------------------------------
// Pre-configured limiters for application API routes
// ---------------------------------------------------------------------------

/** AI semantic search – 15 req / min per IP or user */
export const aiSearchLimiter = new RateLimiter({ max: 15, windowSeconds: 60 });

/** AI text generation (improve, translate, SQL) – 10 req / min per user */
export const aiGenerationLimiter = new RateLimiter({ max: 10, windowSeconds: 60 });

/** Prompt builder streaming chat – 10 req / min per user */
export const promptBuilderLimiter = new RateLimiter({ max: 10, windowSeconds: 60 });

/** File uploads – 15 req / min per user */
export const uploadLimiter = new RateLimiter({ max: 15, windowSeconds: 60 });

/** Registration attempts – 5 req / 15 min per IP */
export const authRegisterLimiter = new RateLimiter({ max: 5, windowSeconds: 900 });
