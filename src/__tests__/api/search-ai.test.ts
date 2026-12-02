import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/search/ai/route";
import { semanticSearch, isAISearchEnabled } from "@/lib/ai/embeddings";
import { aiSearchLimiter } from "@/lib/rate-limit";

vi.mock("@/lib/ai/embeddings", () => ({
  semanticSearch: vi.fn(),
  isAISearchEnabled: vi.fn(),
}));

describe("GET /api/search/ai", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    aiSearchLimiter.reset();
    vi.mocked(isAISearchEnabled).mockResolvedValue(true);
    vi.mocked(semanticSearch).mockResolvedValue([]);
  });

  it("returns 400 when AI search is disabled", async () => {
    vi.mocked(isAISearchEnabled).mockResolvedValue(false);
    const req = new NextRequest("http://localhost:3000/api/search/ai?q=test");
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it("returns 400 for empty query", async () => {
    const req = new NextRequest("http://localhost:3000/api/search/ai?q=");
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it("returns 400 for overly long query (>200 chars)", async () => {
    const longQuery = "a".repeat(201);
    const req = new NextRequest(`http://localhost:3000/api/search/ai?q=${longQuery}`);
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(semanticSearch).not.toHaveBeenCalled();
  });

  it("returns 400 when limit exceeds maximum (50)", async () => {
    const req = new NextRequest("http://localhost:3000/api/search/ai?q=code&limit=500");
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(semanticSearch).not.toHaveBeenCalled();
  });

  it("returns results for valid query and limit", async () => {
    const req = new NextRequest("http://localhost:3000/api/search/ai?q=python&limit=10");
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.query).toBe("python");
    expect(semanticSearch).toHaveBeenCalledWith("python", 10);
  });

  it("enforces rate limiting per IP", async () => {
    for (let i = 0; i < 15; i++) {
      const req = new NextRequest("http://localhost:3000/api/search/ai?q=test", {
        headers: { "x-forwarded-for": "198.51.100.42" },
      });
      const res = await GET(req);
      expect(res.status).toBe(200);
    }

    const blockedReq = new NextRequest("http://localhost:3000/api/search/ai?q=test", {
      headers: { "x-forwarded-for": "198.51.100.42" },
    });
    const blockedRes = await GET(blockedReq);
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers.get("Retry-After")).toBeTruthy();
  });
});
