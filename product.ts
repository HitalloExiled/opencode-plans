/**
 * product — tool definitions (registration lives in ./index.ts under the
 * "product" namespace).
 *
 * A product is the user's grouping of needs across repositories. The agent
 * creates, lists and reads them here; editing (rename, description, overview)
 * stays in the panel. Work items are created with `work.save({ productID })`.
 */

import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { notificationLocale, type NotificationLocale } from "./src/server/notifications.js";
import {
  createProduct,
  getProduct,
  productMap,
  listProducts,
  listWorkItems,
  requireStore,
} from "./src/server/store.js";
import { emitPlanChange } from "./src/server/plan-events.js";
import { renderProductMap } from "./src/server/work-map.js";

type ToolResult = { content: string; metadata?: Record<string, unknown> };
type Ctx = Plugin.Context;

/** Catalog group label. Code Mode truncates this at ~119 characters. */
export const PRODUCT_NAMESPACE = {
  name: "product",
  description: "User products: groups of needs across repositories.",
} as const;

function fail(error: string): ToolResult {
  return { content: `❌ ${error}`, metadata: { rejected: true } };
}

const listInput = z.object({});

const createInput = z.object({
  name: z.string().min(1).max(200).describe("Product name."),
});

const getInput = z.object({
  id: z.string().min(1).describe("Product id."),
});

type GetText = {
  overview: string;
  items: string;
  repos: string;
  base: string;
  primary: string;
  blockedBy: string;
  more: string;
  empty: string;
};

const GET_TEXT: Record<NotificationLocale, GetText> = {
  "en-us": {
    overview: "Overview",
    items: "Items",
    repos: "Repositories",
    base: "Base branch",
    primary: "primary",
    blockedBy: "blocked by",
    more: "+{0} more items",
    empty: "No work items yet.",
  },
  "pt-br": {
    overview: "Visão geral",
    items: "Itens",
    repos: "Repositórios",
    base: "Branch base",
    primary: "principal",
    blockedBy: "bloqueado por",
    more: "+{0} itens",
    empty: "Nenhum work item ainda.",
  },
};

async function serverLocale(ctx: Ctx): Promise<NotificationLocale> {
  try {
    return notificationLocale((await ctx.storage.get("locale")) as string | null | undefined);
  } catch {
    return "en-us";
  }
}

export function listProductTool(ctx: Ctx) {
  return {
    name: "list",
    description: "List products: id, name, repositories and item counts.",
    input: listInput,
    async execute(_input: z.infer<typeof listInput>): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const products = listProducts(store.db);
        if (products.length === 0) {
          return {
            content: "Nenhum produto ainda. Crie o primeiro com product.create.",
            metadata: { count: 0 },
          };
        }
        const lines = products.map((product) => {
          const items = listWorkItems(store.db, product.id).length;
          return `- ${product.name} (id=${product.id}, ${items} itens, ${product.repos.length} repositórios)`;
        });
        return {
          content: [`Products (${products.length}):`, ...lines].join("\n"),
          metadata: {
            count: products.length,
            productIDs: products.map((product) => product.id),
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function createProductTool(ctx: Ctx) {
  return {
    name: "create",
    description: "Create a product from a name.",
    input: createInput,
    async execute(input: z.infer<typeof createInput>): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const result = createProduct(store.db, {
          name: input.name,
        });
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: "" });
        return {
          content: `Produto "${result.product.name}" criada (id=${result.product.id}). Repositórios entram pelo Planejar; use work.save com productID para criar itens.`,
          metadata: { productID: result.product.id, name: result.product.name },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/**
 * The overview plus the work map: what a planning session needs to place a
 * card in the product without already having the seed.
 */
export function getProductTool(ctx: Ctx) {
  return {
    name: "get",
    description: "Read a product: overview, repositories and the work map.",
    input: getInput,
    async execute(input: z.infer<typeof getInput>): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const product = getProduct(store.db, input.id);
        if (!product) return fail(`produto não encontrado: ${input.id}`);
        const text = GET_TEXT[await serverLocale(ctx)];
        const items = productMap(store.db, product.id);
        const map = renderProductMap(items, { blockedBy: text.blockedBy, more: text.more });
        const repos = product.repos.length
          ? product.repos
              .map((repo) => `${repo.directory}${repo.primary ? ` (${text.primary})` : ""}`)
              .join(", ")
          : "—";
        const lines = [
          `# ${product.name} (id=${product.id})`,
          "",
          `${text.repos}: ${repos}`,
          ...(product.base_branch ? [`${text.base}: ${product.base_branch}`] : []),
          ...(product.overview ? ["", `## ${text.overview}`, "", product.overview] : []),
          "",
          `## ${text.items} (${items.length})`,
          ...(map ? ["", map] : ["", text.empty]),
        ];
        return {
          content: lines.join("\n"),
          metadata: {
            productID: product.id,
            items: items.length,
            itemIDs: items.map((item) => item.id),
            hasOverview: Boolean(product.overview),
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}
