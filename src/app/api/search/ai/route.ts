import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { semanticSearch, isAISearchEnabled } from "@/lib/ai/embeddings";
import { aiSearchLimiter, getClientIp } from "@/lib/rate-limit";

const searchQuerySchema = z.object({
  q: z.string().trim().min(1, "Query is required").max(200, "Query is too long"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export async function GET(request: NextRequest) {
  try {
    const enabled = await isAISearchEnabled();
    if (!enabled) {
      return NextResponse.json(
        { error: "AI Search is not enabled" },
        { status: 400 }
      );
    }

    const clientIp = getClientIp(request.headers);
    const rateLimit = aiSearchLimiter.check(clientIp);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Please try again later." },
        {
          status: 429,
          headers: {
            "Retry-After": String(rateLimit.retryAfterSeconds),
          },
        }
      );
    }

    const searchParams = request.nextUrl.searchParams;
    const parsed = searchQuerySchema.safeParse({
      q: searchParams.get("q") ?? "",
      limit: searchParams.get("limit") ?? undefined,
    });

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid query parameters" },
        { status: 400 }
      );
    }

    const { q: query, limit } = parsed.data;
    const results = await semanticSearch(query, limit);

    return NextResponse.json({
      results,
      query,
      count: results.length,
    });
  } catch (error) {
    console.error("AI Search error:", error);
    return NextResponse.json(
      { error: "Search failed" },
      { status: 500 }
    );
  }
}
