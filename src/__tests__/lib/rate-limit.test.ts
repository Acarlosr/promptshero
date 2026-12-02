import { describe, it, expect, vi, afterEach } from "vitest";
import { RateLimiter, getClientIp } from "@/lib/rate-limit";

describe("RateLimiter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows requests within the configured limit", () => {
    const limiter = new RateLimiter({ max: 3, windowSeconds: 60 });

    expect(limiter.check("user-1")).toEqual({ allowed: true, remaining: 2 });
    expect(limiter.check("user-1")).toEqual({ allowed: true, remaining: 1 });
    expect(limiter.check("user-1")).toEqual({ allowed: true, remaining: 0 });
  });

  it("blocks requests exceeding the limit and returns retryAfterSeconds", () => {
    const limiter = new RateLimiter({ max: 2, windowSeconds: 60 });

    limiter.check("user-1");
    limiter.check("user-1");

    const blocked = limiter.check("user-1");
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("allows requests again after the window slides", () => {
    vi.useFakeTimers();
    const limiter = new RateLimiter({ max: 1, windowSeconds: 10 });

    expect(limiter.check("user-1").allowed).toBe(true);
    expect(limiter.check("user-1").allowed).toBe(false);

    vi.advanceTimersByTime(10_001);
    expect(limiter.check("user-1").allowed).toBe(true);
  });

  it("evicts oldest entries when maxEntries is reached", () => {
    const limiter = new RateLimiter({ max: 1, windowSeconds: 60, maxEntries: 2 });

    expect(limiter.check("ip-1").allowed).toBe(true);
    expect(limiter.check("ip-2").allowed).toBe(true);
    // Adding ip-3 evicts ip-1
    expect(limiter.check("ip-3").allowed).toBe(true);
    // ip-1 can make a request again because it was evicted
    expect(limiter.check("ip-1").allowed).toBe(true);
  });

  it("clears all entries on reset()", () => {
    const limiter = new RateLimiter({ max: 1, windowSeconds: 60 });

    expect(limiter.check("user-1").allowed).toBe(true);
    expect(limiter.check("user-1").allowed).toBe(false);

    limiter.reset();
    expect(limiter.check("user-1").allowed).toBe(true);
  });
});

describe("getClientIp", () => {
  it("extracts the first IP from x-forwarded-for", () => {
    const headers = new Headers({ "x-forwarded-for": "203.0.113.10, 10.0.0.1" });
    expect(getClientIp(headers)).toBe("203.0.113.10");
  });

  it("falls back to x-real-ip", () => {
    const headers = new Headers({ "x-real-ip": "198.51.100.5" });
    expect(getClientIp(headers)).toBe("198.51.100.5");
  });

  it("returns unknown when no IP headers are present", () => {
    const headers = new Headers();
    expect(getClientIp(headers)).toBe("unknown");
  });
});
