/**
 * `/work <title>`: capture a need without a model turn.
 *
 * The product is resolved from the session directory (created on first
 * use), and the item starts in the backlog, owned by the user.
 */

import {
  createWorkItem,
  ensureProductForDirectory,
  type Db,
  type Product,
  type WorkItemRow,
} from "./store.js";

export type CaptureWorkInput = {
  directory: string;
  title: string;
  body?: string | undefined;
};

export type CaptureWorkResult =
  | { ok: true; item: WorkItemRow; product: Product; createdProduct: boolean }
  | { ok: false; error: string };

export function captureWorkItem(db: Db, input: CaptureWorkInput): CaptureWorkResult {
  const title = input.title.trim();
  if (!title) return { ok: false, error: "o título do work item é obrigatório" };

  const ensured = ensureProductForDirectory(db, input.directory);
  if (!ensured.ok) return ensured;

  const item = createWorkItem(db, {
    productID: ensured.product.id,
    repoID: ensured.repo.id,
    title,
    body: input.body,
    origin: "user",
  });
  if (!item.ok) return item;

  return {
    ok: true,
    item: item.item,
    product: ensured.product,
    createdProduct: ensured.created,
  };
}
