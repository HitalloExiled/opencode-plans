/**
 * Where a plan for an item starts. Pure so the rule is tested without the UI.
 */

import type { Product, ProductRepo } from "./gui/contract.js";

/**
 * The item's own repository, else the product's primary, else the first.
 * A product always has at least one repository by construction.
 */
export function repoForItem(product: Product, repoID?: string | null): ProductRepo | undefined {
  const explicit = repoID ? product.repos.find((repo) => repo.id === repoID) : undefined;
  return explicit ?? product.repos.find((repo) => repo.primary) ?? product.repos[0];
}
