import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/upload/route";
import { auth } from "@/lib/auth";
import { getStoragePlugin } from "@/lib/plugins/registry";
import { uploadLimiter } from "@/lib/rate-limit";

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/plugins/registry", () => ({
  getStoragePlugin: vi.fn(),
}));

vi.mock("sharp", () => ({
  default: vi.fn(() => ({
    jpeg: vi.fn().mockReturnThis(),
    toBuffer: vi.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
  })),
}));

function createUploadRequest(buffer: Buffer, type: string, name: string): NextRequest {
  const mockFile = {
    type,
    name,
    size: buffer.length,
    arrayBuffer: async () =>
      buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  } as unknown as File;

  const formData = {
    get: (key: string) => (key === "file" ? mockFile : null),
  } as unknown as FormData;

  const req = new NextRequest("http://localhost:3000/api/upload", {
    method: "POST",
  });
  vi.spyOn(req, "formData").mockResolvedValue(formData);
  return req;
}

describe("POST /api/upload", () => {
  const mockStorage = {
    isConfigured: vi.fn(() => true),
    upload: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    uploadLimiter.reset();
    process.env.ENABLED_STORAGE = "s3";
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user-1", email: "test@example.com", role: "USER", username: "test", locale: "en" },
    } as never);
    mockStorage.isConfigured.mockReturnValue(true);
    mockStorage.upload.mockResolvedValue({ url: "https://cdn.example.com/file.mp4", size: 16 });
    vi.mocked(getStoragePlugin).mockReturnValue(mockStorage as never);
  });

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    const res = await POST(createUploadRequest(Buffer.alloc(16), "video/mp4", "test.mp4"));
    expect(res.status).toBe(401);
  });

  it("rejects forged MIME type with invalid magic bytes", async () => {
    const res = await POST(
      createUploadRequest(Buffer.from("<html><script>alert(1)</script></html>"), "video/mp4", "evil.mp4")
    );
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain("signature");
    expect(mockStorage.upload).not.toHaveBeenCalled();
  });

  it("accepts valid MP4 with ftyp signature", async () => {
    const mp4Header = Buffer.from([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70, // "ftyp"
      0x69, 0x73, 0x6f, 0x6d, // "isom"
      0x00, 0x00, 0x02, 0x00,
    ]);
    const res = await POST(createUploadRequest(mp4Header, "video/mp4", "clip.mp4"));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.url).toBe("https://cdn.example.com/file.mp4");
    expect(mockStorage.upload).toHaveBeenCalledTimes(1);
  });
});
