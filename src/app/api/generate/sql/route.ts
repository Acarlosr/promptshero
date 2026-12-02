import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { generateSQL, isAIGenerationEnabled } from "@/lib/ai/generation";
import { auth } from "@/lib/auth";
import { aiGenerationLimiter } from "@/lib/rate-limit";

const sqlRequestSchema = z.object({
  prompt: z.string().trim().min(1, "Prompt is required").max(2000, "Prompt is too long"),
});

export async function POST(request: NextRequest) {
  try {
    // A01: Require authentication before generating SQL
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }

    const rateLimit = aiGenerationLimiter.check(`sql:${session.user.id}`);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Please try again later." },
        {
          status: 429,
          headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
        }
      );
    }
    
    const enabled = await isAIGenerationEnabled();
    if (!enabled) {
      return NextResponse.json(
        { error: "AI Generation is not enabled" },
        { status: 400 }
      );
    }

    const body = await request.json();
    const parsed = sqlRequestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Prompt is required" },
        { status: 400 }
      );
    }

    const sql = await generateSQL(parsed.data.prompt);

    return NextResponse.json({ sql });
  } catch (error) {
    console.error("SQL Generation error:", error);
    return NextResponse.json(
      { error: "Failed to generate SQL" },
      { status: 500 }
    );
  }
}
