import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { translateContent } from "@/lib/ai/generation";
import { aiGenerationLimiter } from "@/lib/rate-limit";
import { z } from "zod";

const translateSchema = z.object({
  content: z.string().trim().min(1, "Content is required").max(15000, "Content is too long"),
  targetLanguage: z.string().trim().min(1).max(64),
});

export async function POST(request: NextRequest) {
  const session = await auth();
  
  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  const rateLimit = aiGenerationLimiter.check(`translate:${session.user.id}`);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      }
    );
  }

  try {
    const body = await request.json();
    const { content, targetLanguage } = translateSchema.parse(body);

    const translatedContent = await translateContent(content, targetLanguage);

    return NextResponse.json({ translatedContent });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    console.error("Translation error:", error);
    return NextResponse.json(
      { error: "Failed to translate content" },
      { status: 500 }
    );
  }
}
