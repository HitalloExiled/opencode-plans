/**
 * Doctor tests — the server-process identity block `plans.doctor` reports.
 */

import { describe, expect, test } from "bun:test";

const { DatabaseSync } = (await import("node:sqlite")) as any;

import { doctorInfo, initSchema, renderDoctor, type Db, type Store } from "../src/server/store";

const open = (): Db => {
  const db = new DatabaseSync(":memory:") as Db;
  initSchema(db);
  return db;
};

const store = (): Store => ({ db: open(), driver: "native" });

describe("doctorInfo server block", () => {
  test("reports pid, hostname and the database path", () => {
    const info = doctorInfo(store());
    expect(info.server.pid).toBe(process.pid);
    expect(typeof info.server.hostname).toBe("string");
    expect(info.server.dbPath).toBe(info.dbPath);
    expect(info.server.appVersion).toBeUndefined();
  });

  test("carries the app version when given", () => {
    const info = doctorInfo(store(), "2.4.5");
    expect(info.server.appVersion).toBe("2.4.5");
  });
});

describe("renderDoctor", () => {
  test("includes the server line", () => {
    const out = renderDoctor(doctorInfo(store(), "2.4.5"));
    expect(out).toContain("server:");
    expect(out).toContain(`pid ${process.pid}`);
    expect(out).toContain("plans doctor");
  });
});