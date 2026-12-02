import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/cron/reset-credits/route";
import { db } from "@/lib/db";

vi.mock("@/lib/db", () => ({
  db: {
    $executeRaw: vi.fn(),
  },
}));

describe("POST /api/cron/reset-credits", () => {
  const originalSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = "super-secret-cron-token";
    vi.mocked(db.$executeRaw).mockResolvedValue(42);
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalSecret;
    }
  });

  it("returns 500 if CRON_SECRET is not configured", async () => {
    delete process.env.CRON_SECRET;
    const req = new NextRequest("http://localhost:3000/api/cron/reset-credits", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(500);
  });

  it("returns 401 when authorization header is missing or invalid", async () => {
    const req1 = new NextRequest("http://localhost:3000/api/cron/reset-credits", { method: "POST" });
    expect((await POST(req1)).status).toBe(401);

    const req2 = new NextRequest("http://localhost:3000/api/cron/reset-credits", {
      method: "POST",
      headers: { authorization: "Bearer wrong-token" },
    });
    expect((await POST(req2)).status).toBe(401);

    const req3 = new NextRequest("http://localhost:3000/api/cron/reset-credits", {
      method: "POST",
      headers: { authorization: "super-secret-cron-token" },
    });
    expect((await POST(req3)).status).toBe(401);
  });

  it("resets credits and returns 200 for valid Bearer secret", async () => {
    const req = new NextRequest("http://localhost:3000/api/cron/reset-credits", {
      method: "POST",
      headers: { authorization: "Bearer super-secret-cron-token" },
    });
    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.usersUpdated).toBe(42);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
