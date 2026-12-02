import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { isPrivateUrl } from "@/lib/webhook";
import {
  getMediaGeneratorPlugin,
  getAvailableModels,
  isMediaGenerationAvailable,
} from "@/lib/plugins/media-generators";

const mediaGenerateSchema = z.object({
  prompt: z.string().trim().min(1, "Prompt is required").max(4000, "Prompt is too long"),
  model: z.string().trim().min(1, "Model is required").max(120),
  provider: z.string().trim().min(1, "Provider is required").max(64),
  type: z.enum(["image", "video", "audio"]),
  inputImageUrl: z
    .string()
    .url("Invalid input image URL")
    .refine(
      (url) => {
        try {
          const parsed = new URL(url);
          return (parsed.protocol === "https:" || parsed.protocol === "http:") && !isPrivateUrl(url);
        } catch {
          return false;
        }
      },
      { message: "Input image URL must be a valid public HTTP(S) URL" }
    )
    .optional()
    .or(z.literal("")),
  resolution: z.string().max(64).optional(),
  aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"]).optional(),
});

export async function GET() {
  const session = await auth();

  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const available = isMediaGenerationAvailable();
  const imageModels = getAvailableModels("image");
  const videoModels = getAvailableModels("video");
  const audioModels = getAvailableModels("audio");

  // Get user's credit info
  const user = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      generationCreditsRemaining: true,
      dailyGenerationLimit: true,
      flagged: true,
    },
  });

  return NextResponse.json({
    available,
    imageModels,
    videoModels,
    audioModels,
    credits: {
      remaining: user?.generationCreditsRemaining ?? 0,
      daily: user?.dailyGenerationLimit ?? 0,
    },
    canGenerate: !user?.flagged && (user?.generationCreditsRemaining ?? 0) > 0,
  });
}

export async function POST(request: NextRequest) {
  const session = await auth();

  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let creditReserved = false;

  try {
    const body = await request.json();
    const parsed = mediaGenerateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid request body" },
        { status: 400 }
      );
    }

    const { prompt, model, provider, type, inputImageUrl, resolution, aspectRatio } = parsed.data;

    const plugin = getMediaGeneratorPlugin(provider);

    if (!plugin) {
      return NextResponse.json(
        { error: `Provider "${provider}" not found` },
        { status: 404 }
      );
    }

    if (!plugin.isEnabled()) {
      return NextResponse.json(
        { error: `Provider "${provider}" is not enabled` },
        { status: 400 }
      );
    }

    // Atomically reserve one credit before invoking the external generation API
    // to prevent TOCTOU race conditions under concurrent requests.
    const reservation = await db.user.updateMany({
      where: {
        id: session.user.id,
        flagged: false,
        generationCreditsRemaining: { gt: 0 },
      },
      data: {
        generationCreditsRemaining: {
          decrement: 1,
        },
      },
    });

    if (reservation.count === 0) {
      const user = await db.user.findUnique({
        where: { id: session.user.id },
        select: {
          generationCreditsRemaining: true,
          flagged: true,
        },
      });

      if (!user) {
        return NextResponse.json({ error: "User not found" }, { status: 404 });
      }

      if (user.flagged) {
        return NextResponse.json(
          { error: "Your account has been flagged. Media generation is disabled." },
          { status: 403 }
        );
      }

      return NextResponse.json(
        { error: "No generation credits remaining. Credits reset daily." },
        { status: 403 }
      );
    }

    creditReserved = true;

    const task = await plugin.startGeneration({
      prompt,
      model,
      type,
      inputImageUrl: inputImageUrl || undefined,
      resolution,
      aspectRatio,
    });

    return NextResponse.json({
      success: true,
      taskId: task.taskId,
      socketAccessToken: task.socketAccessToken,
      webSocketUrl: plugin.getWebSocketUrl(),
      provider,
    });
  } catch (error) {
    // Refund reserved credit if generation failed to start
    if (creditReserved) {
      try {
        await db.user.update({
          where: { id: session.user.id },
          data: {
            generationCreditsRemaining: {
              increment: 1,
            },
          },
        });
      } catch (refundError) {
        console.error("Failed to refund generation credit:", refundError);
      }
    }

    console.error("Media generation error:", error);
    return NextResponse.json(
      { error: "Generation failed. Please try again later." },
      { status: 500 }
    );
  }
}
