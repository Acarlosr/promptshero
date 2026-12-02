import { NextRequest } from "next/server";
import OpenAI from "openai";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getConfig } from "@/lib/config";
import { promptBuilderLimiter } from "@/lib/rate-limit";
import {
  PROMPT_BUILDER_TOOLS,
  executeToolCall,
  type PromptBuilderState,
} from "@/lib/ai/prompt-builder-tools";
import { disableReasoning } from "@/lib/ai/openrouter";
import { loadPrompt, getSystemPrompt } from "@/lib/ai/load-prompt";

const promptBuilderAgentPrompt = loadPrompt("src/app/api/prompt-builder/chat/prompt-builder-agent.prompt.yml");

const GENERATIVE_MODEL = process.env.OPENAI_GENERATIVE_MODEL || "gpt-4o-mini";

const SYSTEM_PROMPT = getSystemPrompt(promptBuilderAgentPrompt);

const chatMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().max(15000),
  toolCalls: z.array(z.object({
    id: z.string(),
    name: z.string(),
    arguments: z.string(),
  })).optional(),
  toolResults: z.array(z.object({
    id: z.string(),
    result: z.unknown(),
  })).optional(),
});

const requestBodySchema = z.object({
  messages: z.array(chatMessageSchema).min(1).max(50),
  currentState: z.object({
    title: z.string().max(300).default(""),
    description: z.string().max(1000).default(""),
    content: z.string().max(30000).default(""),
    type: z.enum(["TEXT", "IMAGE", "VIDEO", "AUDIO", "STRUCTURED", "TASTE"]).default("TEXT"),
    structuredFormat: z.enum(["JSON", "YAML"]).optional(),
    categoryId: z.string().optional(),
    tagIds: z.array(z.string()).default([]),
    isPrivate: z.boolean().default(false),
    requiresMediaUpload: z.boolean().default(false),
    requiredMediaType: z.enum(["IMAGE", "VIDEO", "DOCUMENT"]).optional(),
    requiredMediaCount: z.number().int().min(1).max(10).optional(),
  }),
});

export async function POST(request: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Check rate limit
  const userId = session.user.id || session.user.email || "anonymous";
  const rateLimit = promptBuilderLimiter.check(userId);
  if (!rateLimit.allowed) {
    return new Response(JSON.stringify({ 
      error: "Rate limit exceeded. Please try again later.",
      resetIn: rateLimit.retryAfterSeconds
    }), {
      status: 429,
      headers: { 
        "Content-Type": "application/json",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(rateLimit.retryAfterSeconds),
        "Retry-After": String(rateLimit.retryAfterSeconds),
      },
    });
  }

  const config = await getConfig();
  if (!config.features.aiGeneration) {
    return new Response(JSON.stringify({ error: "AI generation is not enabled" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return new Response(JSON.stringify({ error: "OpenAI API key not configured" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const parsed = requestBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return new Response(JSON.stringify({ error: "Invalid request body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { messages, currentState } = parsed.data;

  // Load tags and categories from DB server-side to prevent system prompt injection
  const [availableTags, availableCategories] = await Promise.all([
    db.tag.findMany({
      select: { id: true, name: true, slug: true, color: true },
      orderBy: { name: "asc" },
    }),
    db.category.findMany({
      select: { id: true, name: true, slug: true, parentId: true },
      orderBy: [{ order: "asc" }, { name: "asc" }],
    }),
  ]);

  // Create a streaming response using TransformStream for better Node.js compatibility
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  
  const send = async (data: object) => {
    await writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
  };

  // Start processing in background
  (async () => {

    try {
      const openai = new OpenAI({
        apiKey,
        baseURL: process.env.OPENAI_BASE_URL || undefined,
      });

      // Build available tags and categories context
      const tagNames = availableTags.map(t => t.name).join(", ");
      const categoryNames = availableCategories.map(c => c.name).join(", ");
        
      const availableContext = `

AVAILABLE TAGS (use exact names with set_tags):
${tagNames || "(none)"}

AVAILABLE CATEGORIES (use exact names with set_category):
${categoryNames || "(none)"}`;

      // Build system message with current state context
      const hasContent = currentState.title || currentState.content || currentState.description;
      const selectedTagNames = currentState.tagIds
        .map(id => availableTags.find(t => t.id === id)?.name)
        .filter(Boolean)
        .join(", ");
      const selectedCategoryName = availableCategories.find(c => c.id === currentState.categoryId)?.name;
      
      const stateContext = hasContent ? `

CURRENT PROMPT STATE:
- Title: ${currentState.title || "(not set)"}
- Description: ${currentState.description || "(not set)"}
- Content (FULL - DO NOT SHORTEN):
${currentState.content || "(not set)"}
- Type: ${currentState.type}
- Tags: ${selectedTagNames || "(none)"}
- Category: ${selectedCategoryName || "(none)"}
- Private: ${currentState.isPrivate}

CRITICAL: When editing content, you MUST preserve the FULL content above. Do NOT shorten, summarize, or truncate it. Only make the specific changes the user requested while keeping everything else exactly the same.` : "";

      // Convert messages to OpenAI format
      const openaiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
        { role: "system", content: SYSTEM_PROMPT + availableContext + stateContext },
      ];

      for (const msg of messages) {
        if (msg.role === "user") {
          openaiMessages.push({ role: "user", content: msg.content });
        } else if (msg.role === "assistant") {
          if (msg.toolCalls && msg.toolCalls.length > 0) {
            openaiMessages.push({
              role: "assistant",
              content: msg.content || null,
              tool_calls: msg.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: {
                  name: tc.name,
                  arguments: tc.arguments,
                },
              })),
            });

            if (msg.toolResults) {
              for (const tr of msg.toolResults) {
                openaiMessages.push({
                  role: "tool",
                  tool_call_id: tr.id,
                  content: JSON.stringify(tr.result),
                });
              }
            }
          } else {
            openaiMessages.push({ role: "assistant", content: msg.content });
          }
        }
      }

      // Agentic loop with streaming
      let state: PromptBuilderState = { ...currentState };
      let loopCount = 0;
      const maxLoops = 10;
      const allToolCalls: Array<{ id: string; name: string; arguments: string; result: unknown }> = [];

      while (loopCount < maxLoops) {
        loopCount++;

        // Use streaming for the final response
        const response = await openai.chat.completions.create({
          ...disableReasoning,
          model: GENERATIVE_MODEL,
          messages: openaiMessages,
          tools: PROMPT_BUILDER_TOOLS,
          tool_choice: "auto",
          temperature: 0.7,
          max_tokens: 2000,
          stream: true,
        });

        let fullContent = "";
        const toolCallsAccumulator: Map<number, { id: string; name: string; arguments: string }> = new Map();

        for await (const chunk of response) {
          const delta = chunk.choices[0]?.delta;

          // Stream text content
          if (delta?.content) {
            fullContent += delta.content;
            await send({ type: "text", content: delta.content });
          }

          // Accumulate tool calls - handle streaming chunks properly
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index;
              const existing = toolCallsAccumulator.get(idx);
              
              if (existing) {
                // Append to existing tool call
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name = tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              } else {
                // Create new tool call entry
                toolCallsAccumulator.set(idx, {
                  id: tc.id || "",
                  name: tc.function?.name || "",
                  arguments: tc.function?.arguments || "",
                });
              }
            }
          }
        }

        // Filter for valid tool calls (must have id and name)
        const toolCalls = Array.from(toolCallsAccumulator.values()).filter(tc => tc.id && tc.name);

        // If no tool calls, we're done
        if (toolCalls.length === 0) {
          await send({ type: "state", state });
          await send({ type: "done" });
          await writer.write(encoder.encode("data: [DONE]\n\n"));
          await writer.close();
          return;
        }

        // Process tool calls
        const toolResults: Array<{ id: string; name: string; result: unknown }> = [];

        for (const toolCall of toolCalls) {
          try {
            const args = JSON.parse(toolCall.arguments);
            const { result, newState } = await executeToolCall(
              toolCall.name,
              args,
              state,
              availableTags,
              availableCategories
            );
            state = newState;

            const toolCallResult = {
              id: toolCall.id,
              name: toolCall.name,
              arguments: toolCall.arguments,
              result,
            };

            toolResults.push({
              id: toolCall.id,
              name: toolCall.name,
              result,
            });

            allToolCalls.push(toolCallResult);

            // Stream tool call result
            await send({ type: "tool_call", toolCall: toolCallResult });
          } catch (e) {
            console.error("Tool call error:", e);
            // Always push a tool result so the next OpenAI turn remains valid
            toolResults.push({
              id: toolCall.id,
              name: toolCall.name,
              result: { error: "Failed to parse or execute tool call" },
            });
          }
        }

        // Add assistant message with tool calls to conversation
        openaiMessages.push({
          role: "assistant",
          content: fullContent || null,
          tool_calls: toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: {
              name: tc.name,
              arguments: tc.arguments,
            },
          })),
        });

        // Add tool results
        for (const tr of toolResults) {
          openaiMessages.push({
            role: "tool",
            tool_call_id: tr.id,
            content: JSON.stringify(tr.result),
          });
        }
      }

      // Max loops reached
      await send({ type: "text", content: "I've made several changes. Let me know if you need anything else!" });
      await send({ type: "state", state });
      await send({ type: "done" });
      await writer.write(encoder.encode("data: [DONE]\n\n"));
      await writer.close();
    } catch (error) {
      console.error("Prompt builder chat error:", error);
      await send({ type: "error", error: "Failed to process request" });
      await writer.close();
    }
  })();

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    },
  });
}
