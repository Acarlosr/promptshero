import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/media-generate/route";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getMediaGeneratorPlugin } from "@/lib/plugins/media-generators";

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock("@/lib/plugins/media-generators", () => ({
  getMediaGeneratorPlugin: vi.fn(),
  getAvailableModels: vi.fn(() => []),
  isMediaGenerationAvailable: vi.fn(() => true),
}));

function createRequest(body: object): NextRequest {
  return new NextRequest("http://localhost:3000/api/media-generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/media-generate", () => {
  const mockPlugin = {
    id: "fal",
    name: "Fal",
    isEnabled: vi.fn(() => true),
    startGeneration: vi.fn(),
    getWebSocketUrl: vi.fn(() => "wss://example.com/ws"),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user-1", email: "test@example.com", role: "USER", username: "test", locale: "en" },
    } as never);
    mockPlugin.isEnabled.mockReturnValue(true);
    mockPlugin.startGeneration.mockResolvedValue({
      taskId: "task-123",
      socketAccessToken: "tok-123",
    });
    vi.mocked(getMediaGeneratorPlugin).mockReturnValue(mockPlugin as never);
    vi.mocked(db.user.updateMany).mockResolvedValue({ count: 1 });
  });

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    const res = await POST(createRequest({ prompt: "a cat", model: "flux", provider: "fal", type: "image" }));
    expect(res.status).toBe(401);
  });

  it("returns 400 for private/internal inputImageUrl (SSRF protection)", async () => {
    const res = await POST(
      createRequest({
        prompt: "a cat",
        model: "flux",
        provider: "fal",
        type: "image",
        inputImageUrl: "http://169.254.169.254/latest/meta-data/",
      })
    );
    expect(res.status).toBe(400);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it("atomically reserves credit before calling startGeneration", async () => {
    const res = await POST(
      createRequest({
        prompt: "a cyberpunk city",
        model: "flux",
        provider: "fal",
        type: "image",
        aspectRatio: "16:9",
      })
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.taskId).toBe("task-123");
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        flagged: false,
        generationCreditsRemaining: { gt: 0 },
      },
      data: {
        generationCreditsRemaining: { decrement: 1 },
      },
    });
  });

  it("returns 403 when user has no remaining credits", async () => {
    vi.mocked(db.user.updateMany).mockResolvedValue({ count: 0 });
    vi.mocked(db.user.findUnique).mockResolvedValue({
      generationCreditsRemaining: 0,
      flagged: false,
    } as never);

    const res = await POST(
      createRequest({ prompt: "a cat", model: "flux", provider: "fal", type: "image" })
    );
    expect(res.status).toBe(403);
    expect(mockPlugin.startGeneration).not.toHaveBeenCalled();
  });

  it("refunds the reserved credit if startGeneration throws", async () => {
    mockPlugin.startGeneration.mockRejectedValue(new Error("Upstream provider error"));

    const res = await POST(
      createRequest({ prompt: "a cat", model: "flux", provider: "fal", type: "image" })
    );
    const data = await res.json();

    expect(res.status).toBe(500);
    // Error message should be sanitized and not leak internal details
    expect(data.error).not.toContain("Upstream provider error");
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        generationCreditsRemaining: { increment: 1 },
      },
    });
  });
});
