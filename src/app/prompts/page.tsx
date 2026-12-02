import { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { getTranslations } from "next-intl/server";
import { unstable_cache } from "next/cache";
import { Suspense } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button"
import { InfinitePromptList } from "@/components/prompts/infinite-prompt-list";
import { PromptFilters } from "@/components/prompts/prompt-filters";
import { FilterProvider } from "@/components/prompts/filter-context";
import { PinnedCategories } from "@/components/categories/pinned-categories";
import { HFDataStudioDropdown } from "@/components/prompts/hf-data-studio-dropdown";
import { McpServerPopup } from "@/components/mcp/mcp-server-popup";
import { db } from "@/lib/db";
import { isAISearchEnabled, semanticSearch } from "@/lib/ai/embeddings";
import { isAIGenerationEnabled } from "@/lib/ai/generation";
import { aiSearchLimiter, getClientIp } from "@/lib/rate-limit";
import config from "@/../prompts.config";

const VALID_PROMPT_TYPES = new Set([
  "TEXT",
  "IMAGE",
  "VIDEO",
  "AUDIO",
  "STRUCTURED",
  "SKILL",
  "TASTE",
]);

export const revalidate = 60;

export const metadata: Metadata = {
  title: "Prompts",
  description: "Browse and discover AI prompts",
};

// Query for categories (cached)
const getCategories = unstable_cache(
  async () => {
    return db.category.findMany({
      orderBy: [{ order: "asc" }, { name: "asc" }],
      select: {
        id: true,
        name: true,
        slug: true,
        parentId: true,
      },
    });
  },
  ["categories"],
  { tags: ["categories"], revalidate: 60 }
);

// Query for pinned categories (cached)
const getPinnedCategories = unstable_cache(
  async () => {
    return db.category.findMany({
      where: { pinned: true },
      orderBy: [{ order: "asc" }, { name: "asc" }],
      select: {
        id: true,
        name: true,
        slug: true,
        icon: true,
      },
    });
  },
  ["pinned-categories"],
  { tags: ["categories"], revalidate: 60 }
);

// Query for tags (cached)
const getTags = unstable_cache(
  async () => {
    return db.tag.findMany({
      orderBy: { name: "asc" },
    });
  },
  ["tags"],
  { tags: ["tags"], revalidate: 60 }
);

// Shared prompt query helper — explicitly selects fields to exclude the heavy `embedding` JSON column
async function fetchPromptsPage(
  where: Record<string, unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderBy: any,
  perPage: number
) {
  const [promptsRaw, totalCount] = await Promise.all([
    db.prompt.findMany({
      where,
      orderBy,
      skip: 0,
      take: perPage,
      select: {
        id: true,
        title: true,
        slug: true,
        description: true,
        content: true,
        type: true,
        isPrivate: true,
        mediaUrl: true,
        viewCount: true,
        createdAt: true,
        updatedAt: true,
        authorId: true,
        categoryId: true,
        requiredMediaCount: true,
        requiredMediaType: true,
        requiresMediaUpload: true,
        structuredFormat: true,
        featuredAt: true,
        isFeatured: true,
        isUnlisted: true,
        bestWithModels: true,
        bestWithMCP: true,
        workflowLink: true,
        author: {
          select: {
            id: true,
            name: true,
            username: true,
            avatar: true,
            verified: true,
          },
        },
        category: {
          include: {
            parent: {
              select: { id: true, name: true, slug: true },
            },
          },
        },
        tags: {
          include: {
            tag: true,
          },
        },
        contributors: {
          select: {
            id: true,
            username: true,
            name: true,
            avatar: true,
          },
        },
        _count: {
          select: {
            votes: true,
            contributors: true,
            outgoingConnections: { where: { label: { not: "related" } } },
            incomingConnections: { where: { label: { not: "related" } } },
          },
        },
        userExamples: {
          take: 5,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            mediaUrl: true,
            user: {
              select: {
                username: true,
                name: true,
                avatar: true,
              },
            },
          },
        },
      },
    }),
    db.prompt.count({ where }),
  ]);

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prompts: promptsRaw.map((p: any) => ({
      ...p,
      voteCount: p._count.votes,
      contributorCount: p._count.contributors,
      contributors: p.contributors,
    })),
    total: totalCount,
  };
}

// Query for prompts list (cached for low-cardinality filter combinations)
function getCachedPrompts(
  where: Record<string, unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderBy: any,
  perPage: number
) {
  const cacheKey = JSON.stringify({ where, orderBy, perPage });

  return unstable_cache(
    () => fetchPromptsPage(where, orderBy, perPage),
    ["prompts", cacheKey],
    { tags: ["prompts"], revalidate: 60 }
  )();
}

interface PromptsPageProps {
  searchParams: Promise<{
    q?: string;
    type?: string;
    category?: string;
    tag?: string;
    sort?: string;
    page?: string;
    ai?: string;
  }>;
}

export default async function PromptsPage({ searchParams }: PromptsPageProps) {
  const t = await getTranslations("prompts");
  const tSearch = await getTranslations("search");
  const params = await searchParams;
  
  const perPage = 24;
  const sanitizedQuery = params.q?.trim().slice(0, 200);
  const validatedType = params.type && VALID_PROMPT_TYPES.has(params.type) ? params.type : undefined;
  const aiSearchAvailable = await isAISearchEnabled();
  const aiGenerationAvailable = await isAIGenerationEnabled();
  const useAISearch = aiSearchAvailable && params.ai === "1" && Boolean(sanitizedQuery);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prompts: any[] = [];
  let total = 0;

  if (useAISearch && sanitizedQuery) {
    // Rate-limit SSR AI semantic search by client IP before invoking OpenAI
    const reqHeaders = await headers();
    const rateLimit = aiSearchLimiter.check(getClientIp(reqHeaders));

    if (rateLimit.allowed) {
      try {
        // Join comma-separated keywords with spaces for a single semantic search
        const searchQuery = sanitizedQuery.split(",").map(k => k.trim()).filter(Boolean).join(" ");
        const aiResults = await semanticSearch(searchQuery, perPage);
        
        prompts = aiResults.map((p) => ({
          ...p,
          contributorCount: 0,
        }));
        total = prompts.length;
      } catch {
        // Fallback to regular search on error
      }
    }
  }
  
  // Regular search if AI search not used or failed
  if (!useAISearch || prompts.length === 0) {
    // Build where clause based on filters
    const where: Record<string, unknown> = {
      isPrivate: false,
      isUnlisted: false, // Exclude unlisted prompts
      deletedAt: null, // Exclude soft-deleted prompts
      // Exclude intermediate flow prompts (only show first prompts or standalone)
      // Note: "related" connections are AI-suggested similar prompts, not flow connections
      incomingConnections: { none: { label: { not: "related" } } },
    };
    
    if (sanitizedQuery) {
      // Handle comma-separated keywords
      const keywords = sanitizedQuery.split(",").map(k => k.trim()).filter(Boolean).slice(0, 10);
      if (keywords.length > 1) {
        // Multiple keywords - match any of them
        where.OR = keywords.flatMap(keyword => [
          { title: { contains: keyword, mode: "insensitive" } },
          { content: { contains: keyword, mode: "insensitive" } },
          { description: { contains: keyword, mode: "insensitive" } },
        ]);
      } else {
        // Single keyword
        where.OR = [
          { title: { contains: sanitizedQuery, mode: "insensitive" } },
          { content: { contains: sanitizedQuery, mode: "insensitive" } },
          { description: { contains: sanitizedQuery, mode: "insensitive" } },
        ];
      }
    }
    
    if (validatedType) {
      where.type = validatedType;
    }
    
    if (params.category) {
      where.categoryId = params.category;
    }
    
    // Handle tag parameter (can be comma-separated for multiple tags)
    if (params.tag) {
      // Handle multiple tags (comma-separated)
      const tagSlugs = params.tag.split(",").map(t => t.trim()).filter(Boolean);
      if (tagSlugs.length > 0) {
        where.AND = tagSlugs.map(slug => ({
          tags: {
            some: {
              tag: {
                slug,
              },
            },
          },
        }));
      }
    }
    
    // Build order by clause
    const isUpvoteSort = params.sort === "upvotes";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let orderBy: any = { createdAt: "desc" };
    if (params.sort === "oldest") {
      orderBy = { createdAt: "asc" };
    } else if (isUpvoteSort) {
      // Sort by vote count descending
      orderBy = { votes: { _count: "desc" } };
    }

    // Avoid polluting Next.js Data Cache with high-cardinality free-text search queries
    const result = sanitizedQuery
      ? await fetchPromptsPage(where, orderBy, perPage)
      : await getCachedPrompts(where, orderBy, perPage);
    prompts = result.prompts;
    total = result.total;
  }

  // Fetch categories, pinned categories, and tags for filter
  const [categories, pinnedCategories, tags] = await Promise.all([
    getCategories(),
    getPinnedCategories(),
    getTags(),
  ]);

  return (
    <div className="container py-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg font-semibold">{t("title")}</h1>
          <span className="text-xs text-muted-foreground">{tSearch("found", { count: total })}</span>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          {!config.homepage?.useCloneBranding && (
            <div className="flex items-center gap-2">
              <HFDataStudioDropdown aiGenerationEnabled={aiGenerationAvailable} />
              {config.features.mcp !== false && <McpServerPopup showOfficialBranding />}
            </div>
          )}
          <Button size="sm" className="h-8 text-xs w-full sm:w-auto" asChild>
            <Link href="/prompts/new">
              <Plus className="h-3.5 w-3.5 mr-1" />
              {t("create")}
            </Link>
          </Button>
        </div>
      </div>
      
      <FilterProvider>
        <Suspense fallback={null}>
          <div className="mb-4">
            <PinnedCategories 
              categories={pinnedCategories} 
              currentCategoryId={params.category} 
            />
          </div>
        </Suspense>
        <div className="flex flex-col lg:flex-row gap-6">
          <aside className="w-full lg:w-56 shrink-0 lg:sticky lg:top-16 lg:self-start lg:max-h-[calc(100vh-5rem)] lg:overflow-y-auto">
            <PromptFilters
              categories={categories}
              tags={tags}
              currentFilters={params}
              aiSearchEnabled={aiSearchAvailable}
            />
          </aside>
          <main className="flex-1 min-w-0">
            <InfinitePromptList
              initialPrompts={prompts}
              initialTotal={total}
              filters={{
                q: params.q,
                type: params.type,
                category: params.category,
                categorySlug: categories.find(c => c.id === params.category)?.slug,
                tag: params.tag,
                sort: params.sort,
              }}
            />
          </main>
        </div>
      </FilterProvider>
    </div>
  );
}
