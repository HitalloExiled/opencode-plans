import { describe, expect, test } from "bun:test";
import { repoForItem } from "../src/server/work-plan";
import type { Product, ProductRepo } from "../src/server/contract";

const repo = (id: string, primary: boolean): ProductRepo => ({
  id,
  directory: `/work/${id}`,
  label: id,
  primary,
  position: 0,
});

const product = (repos: ProductRepo[]): Product => ({
  id: "p1",
  name: "P",
  createdAt: "",
  updatedAt: "",
  repos,
});

describe("repoForItem", () => {
  test("prefers the item's own repository", () => {
    const value = product([repo("a", true), repo("b", false)]);
    expect(repoForItem(value, "b")?.id).toBe("b");
  });

  test("falls back to the primary, then the first", () => {
    const value = product([repo("a", false), repo("b", true)]);
    expect(repoForItem(value, null)?.id).toBe("b");
    expect(repoForItem(value, "missing")?.id).toBe("b");

    const noPrimary = product([repo("a", false), repo("b", false)]);
    expect(repoForItem(noPrimary)?.id).toBe("a");
  });

  test("is undefined without repositories", () => {
    expect(repoForItem(product([]))).toBeUndefined();
  });
});
