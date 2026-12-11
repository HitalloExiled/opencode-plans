/**
 * The context a planning session starts with: where it runs, which product
 * the item belongs to, the product's overview and the map of cards.
 *
 * Pure and localized through `t`, because the same block feeds the native and
 * the dedicated seeds and must be testable without the UI. It goes in the seed
 * (a user message), never in the persisted `<plans-flow>` role.
 */

import type { Product, WorkMapEntry } from "./contract";
import type { Translate } from "./execute";
import { renderProductMap } from "../work-map.js";

const OVERVIEW_LIMIT = 6000;
const MAP_LIMIT = 40;

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit).trimEnd()}…`;
}

export type PlanContextInput = {
  /** The repository the session runs in, when known. */
  repo?: string | undefined;
  product: Pick<Product, "name" | "overview">;
  map: readonly WorkMapEntry[];
};

/**
 * The product part of a session context: repository, product, overview
 * and the work map. Shared by the planning context and the work-item context.
 */
export function productContextLines(input: PlanContextInput, t: Translate): string[] {
  const lines: string[] = [t("work.plan.context.title")];
  if (input.repo) lines.push(t("work.plan.context.repo", input.repo));
  lines.push(t("work.plan.context.product", input.product.name));

  const overview = input.product.overview?.trim();
  if (overview) {
    lines.push("", t("work.plan.context.overview"), "", truncate(overview, OVERVIEW_LIMIT));
  }

  const map = renderProductMap(
    input.map,
    { blockedBy: t("work.map.blockedBy"), more: t("work.map.more") },
    MAP_LIMIT,
  );
  if (map) lines.push("", t("work.plan.context.map", input.map.length), "", map);

  return lines;
}

export function planContext(input: PlanContextInput, t: Translate): string {
  const lines = productContextLines(input, t);
  lines.push("", t("work.plan.context.read"), t("work.plan.context.touches"));
  return lines.join("\n");
}
