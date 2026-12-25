/**
 * US-03 — a workspace without a project gets one on first use, idempotently.
 */

import { describe, expect, test } from "bun:test";

const { DatabaseSync } = (await import("node:sqlite")) as any;

import {
  addProductRepo,
  createProduct,
  ensureProductForDirectory,
  initSchema,
  listProducts,
  productNameForDirectory,
  type Db,
} from "../src/server/store";

const open = (): Db => {
  const db = new DatabaseSync(":memory:") as Db;
  initSchema(db);
  return db;
};

function project(db: Db, name: string, repos: string[]) {
  const result = createProduct(db, { name, repos: repos.map((directory) => ({ directory })) });
  if (!result.ok) throw new Error(result.error);
  return result.product;
}

describe("productNameForDirectory", () => {
  test("uses the basename, falling back to a readable name", () => {
    expect(productNameForDirectory("/work/opencode-tools/")).toBe("opencode-tools");
    expect(productNameForDirectory("/")).toBe("Workspace");
  });
});

describe("ensureProductForDirectory", () => {
  test("creates a project named after the workspace on first use", () => {
    const db = open();
    const result = ensureProductForDirectory(db, "/work/new-repo");
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.created).toBe(true);
    expect(result.product.name).toBe("new-repo");
    expect(result.product.repos.map((repo) => repo.directory)).toEqual(["/work/new-repo"]);
    expect(result.repo.directory).toBe("/work/new-repo");
    expect(listProducts(db)).toHaveLength(1);
  });

  test("is idempotent, including with a trailing slash", () => {
    const db = open();
    const first = ensureProductForDirectory(db, "/work/new-repo");
    const second = ensureProductForDirectory(db, "/work/new-repo/");
    if (!first.ok || !second.ok) throw new Error("expected both calls to succeed");

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.product.id).toBe(first.product.id);
    expect(listProducts(db)).toHaveLength(1);
  });

  test("reuses the ancestor project instead of creating one for a subdirectory", () => {
    const db = open();
    const work = project(db, "Work", ["/work"]);
    const result = ensureProductForDirectory(db, "/work/app/src");
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.created).toBe(false);
    expect(result.product.id).toBe(work.id);
    expect(result.repo.directory).toBe("/work");
    expect(listProducts(db)).toHaveLength(1);
    // No new workspace was registered for the subdirectory.
    expect(result.product.repos).toHaveLength(1);
  });

  test("reuses an exact workspace", () => {
    const db = open();
    const app = project(db, "App", ["/work/app"]);
    const result = ensureProductForDirectory(db, "/work/app");
    expect(result.ok && result.created === false && result.product.id === app.id).toBe(true);
  });

  test("fails on a relative or empty directory without writing", () => {
    const db = open();
    expect(ensureProductForDirectory(db, "work/app")).toEqual({
      ok: false,
      error: "o repositório precisa de um caminho absoluto: work/app",
    });
    expect(ensureProductForDirectory(db, "   ")).toEqual({
      ok: false,
      error: "o diretório do repositório é obrigatório",
    });
    expect(listProducts(db)).toHaveLength(0);
  });

  test("a root workspace becomes a 'Workspace' project", () => {
    const db = open();
    const result = ensureProductForDirectory(db, "/");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(true);
    expect(result.product.name).toBe("Workspace");
    expect(result.repo.directory).toBe("/");
  });

  test("does not touch an existing project's other workspaces", () => {
    const db = open();
    const app = project(db, "App", ["/work/app"]);
    addProductRepo(db, app.id, { directory: "/work/docs" });
    const result = ensureProductForDirectory(db, "/work/app/src");
    expect(result.ok && result.product.repos.length === 2).toBe(true);
  });
});
