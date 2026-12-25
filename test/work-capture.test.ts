import { describe, expect, test } from "bun:test";

const { DatabaseSync } = (await import("node:sqlite")) as any;

import { createProduct, initSchema, listProducts, type Db } from "../src/server/store";
import { captureWorkItem } from "../src/server/work-capture";

const open = (): Db => {
  const db = new DatabaseSync(":memory:") as Db;
  initSchema(db);
  return db;
};

describe("captureWorkItem", () => {
  test("requires a title and writes nothing without it", () => {
    const db = open();
    expect(captureWorkItem(db, { directory: "/work/app", title: "   " })).toEqual({
      ok: false,
      error: "o título do work item é obrigatório",
    });
    expect(listProducts(db)).toHaveLength(0);
  });

  test("creates the project on first use and starts the item in the backlog", () => {
    const db = open();
    const result = captureWorkItem(db, {
      directory: "/work/new-repo",
      title: "  First need  ",
      body: "  what needs to exist  ",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.createdProduct).toBe(true);
    expect(result.product.name).toBe("new-repo");
    expect(result.product.repos.map((repo) => repo.directory)).toEqual(["/work/new-repo"]);
    expect(result.item.title).toBe("First need");
    expect(result.item.body).toBe("what needs to exist");
    expect(result.item.status).toBe("backlog");
    expect(result.item.origin).toBe("user");
    expect(result.item.product_id).toBe(result.product.id);
    expect(result.item.repo_id).toBe(result.product.repos[0]!.id);
  });

  test("reuses the project (and its workspace) for a subdirectory", () => {
    const db = open();
    const created = createProduct(db, { name: "App", repos: [{ directory: "/work/app" }] });
    if (!created.ok) throw new Error(created.error);

    const result = captureWorkItem(db, { directory: "/work/app/src", title: "Inside the repo" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.createdProduct).toBe(false);
    expect(result.product.id).toBe(created.product.id);
    expect(result.item.repo_id).toBe(created.product.repos[0]!.id);
    expect(listProducts(db)).toHaveLength(1);
  });

  test("surfaces a workspace error without writing", () => {
    const db = open();
    expect(captureWorkItem(db, { directory: "relative", title: "Need" })).toEqual({
      ok: false,
      error: "o repositório precisa de um caminho absoluto: relative",
    });
    expect(listProducts(db)).toHaveLength(0);
  });
});
