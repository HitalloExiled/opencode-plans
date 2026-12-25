/**
 * US-02 — the user project is resolved from the session workspace: exact
 * match first, then the deepest ancestor at a path boundary.
 */

import { describe, expect, test } from "bun:test";

const { DatabaseSync } = (await import("node:sqlite")) as any;

import {
  createProduct,
  initSchema,
  isInsideWorkspace,
  resolveProduct,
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

describe("isInsideWorkspace", () => {
  test("matches at path boundaries only", () => {
    expect(isInsideWorkspace("/work/app/src", "/work/app")).toBe(true);
    expect(isInsideWorkspace("/work/app", "/work/app")).toBe(false);
    expect(isInsideWorkspace("/work/app2", "/work/app")).toBe(false);
    expect(isInsideWorkspace("/work", "/")).toBe(true);
    expect(isInsideWorkspace("/", "/")).toBe(false);
  });
});

describe("resolveProduct", () => {
  test("matches the workspace exactly", () => {
    const db = open();
    const app = project(db, "App", ["/work/app"]);
    const found = resolveProduct(db, "/work/app");
    expect(found?.product.id).toBe(app.id);
    expect(found?.repo.directory).toBe("/work/app");
    expect(found?.match).toBe("exact");
  });

  test("normalizes a trailing slash", () => {
    const db = open();
    const app = project(db, "App", ["/work/app"]);
    expect(resolveProduct(db, "/work/app/")?.product.id).toBe(app.id);
  });

  test("falls back to the ancestor for a subdirectory", () => {
    const db = open();
    const app = project(db, "App", ["/work/app"]);
    const found = resolveProduct(db, "/work/app/src/deep");
    expect(found?.product.id).toBe(app.id);
    expect(found?.match).toBe("ancestor");
  });

  test("does not match a sibling with a shared name prefix", () => {
    const db = open();
    project(db, "App", ["/work/app"]);
    expect(resolveProduct(db, "/work/app2/src")).toBeUndefined();
  });

  test("nested projects resolve by the most specific workspace", () => {
    const db = open();
    const work = project(db, "Work", ["/work"]);
    const app = project(db, "App", ["/work/app"]);

    expect(resolveProduct(db, "/work/app/src")?.product.id).toBe(app.id);
    expect(resolveProduct(db, "/work/app")?.product.id).toBe(app.id);
    expect(resolveProduct(db, "/work/app")?.match).toBe("exact");
    expect(resolveProduct(db, "/work/other")?.product.id).toBe(work.id);
    expect(resolveProduct(db, "/work")?.product.id).toBe(work.id);
    expect(resolveProduct(db, "/work")?.match).toBe("exact");
  });

  test("returns undefined when no workspace contains the directory", () => {
    const db = open();
    project(db, "App", ["/work/app"]);
    expect(resolveProduct(db, "/elsewhere")).toBeUndefined();
    expect(resolveProduct(db, "/")).toBeUndefined();
    expect(resolveProduct(db, "")).toBeUndefined();
  });

  test("the root workspace is an ancestor of everything and an exact match of itself", () => {
    const db = open();
    const root = project(db, "Root", ["/"]);
    expect(resolveProduct(db, "/anything/here")?.product.id).toBe(root.id);
    expect(resolveProduct(db, "/anything/here")?.match).toBe("ancestor");
    expect(resolveProduct(db, "/")?.product.id).toBe(root.id);
    expect(resolveProduct(db, "/")?.match).toBe("exact");
  });
});
