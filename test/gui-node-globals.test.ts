import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";

// Node globals that do not exist in the Psychoscript VM. The GUI bundle (esbuild
// → gui/dist/init.js) is what the VM loads; an unguarded reference to one of
// these at the module top level crashes the whole GUI on load (this is why the
// Plans pill was missing). The convention (see src/server/plan-reminder.ts) is
// to guard such references with `typeof <global>`.
const NODE_GLOBALS = ["process", "global", "Buffer", "setImmediate", "clearImmediate"];

const pluginDir = path.join(__dirname, "..");
const bundlePath = path.join(pluginDir, "gui", "dist", "init.js");

// The guard runs against the built bundle. Build the bundle first if it is
// missing (fresh clone).
function loadBundle(): string {
  if (!fs.existsSync(bundlePath)) {
    execSync("bun run gui:build", { cwd: pluginDir, stdio: "inherit" });
  }
  return fs.readFileSync(bundlePath, "utf8");
}

describe("GUI bundle: no unguarded Node globals", () => {
  test("does not reference Node globals without a typeof guard", () => {
    const bundle = loadBundle();
    const violations: string[] = [];
    for (const global of NODE_GLOBALS) {
      const used = new RegExp(`\\b${global}\\b`).test(bundle);
      if (!used) continue;
      const guarded = new RegExp(`\\btypeof\\s+${global}\\b`).test(bundle);
      if (!guarded) violations.push(global);
    }
    expect(violations).toEqual([]);
  });
});
