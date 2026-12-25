/**
 * Unit tests for the default model resolution (pinned → last used → undefined).
 */

import { describe, expect, test } from "bun:test";
import { parseStoredModel, resolveSessionModel } from "../src/server/session-model.js";

const MODEL_A = { id: "model-a", providerID: "provider-1" };
const MODEL_B = { id: "model-b", providerID: "provider-2", variant: "preview" };

function makeCtx(overrides: {
  storage?: Record<string, unknown> | undefined;
  models?: { id: string; providerID: string; name?: string }[];
  sessions?: { id: string; model?: unknown }[];
  modelListError?: boolean;
  sessionListError?: boolean;
}) {
  const stored = overrides.storage ?? {};
  const modelListError = overrides.modelListError ?? false;
  const sessionListError = overrides.sessionListError ?? false;

  return {
    storage: {
      get: async (key: string) => (key in stored ? stored[key] : undefined),
      set: async (_key: string, _value: unknown) => {},
      remove: async (_key: string) => {},
    },
    model: {
      list: async () => {
        if (modelListError) throw new Error("model list unavailable");
        return { location: {}, data: overrides.models ?? [] };
      },
    },
    session: {
      list: async (_opts: unknown) => {
        if (sessionListError) throw new Error("session list unavailable");
        return { data: overrides.sessions ?? [], cursor: null };
      },
    },
  } as never;
}

describe("parseStoredModel", () => {
  test("parses a valid model", () => {
    expect(parseStoredModel({ id: "a", providerID: "p" })).toEqual({ id: "a", providerID: "p" });
    expect(parseStoredModel({ id: "a", providerID: "p", variant: "v" })).toEqual({
      id: "a",
      providerID: "p",
      variant: "v",
    });
  });

  test("rejects missing fields", () => {
    expect(parseStoredModel({ id: "a" })).toBeUndefined();
    expect(parseStoredModel({ providerID: "p" })).toBeUndefined();
  });

  test("rejects non-string fields", () => {
    expect(parseStoredModel({ id: 1, providerID: "p" })).toBeUndefined();
    expect(parseStoredModel({ id: "a", providerID: "p", variant: 1 })).toBeUndefined();
  });

  test("returns undefined for null and undefined", () => {
    expect(parseStoredModel(null)).toBeUndefined();
    expect(parseStoredModel(undefined)).toBeUndefined();
  });
});

describe("resolveSessionModel", () => {
  test("returns the pinned model when it exists in the list", async () => {
    const ctx = makeCtx({
      storage: { defaultModel: MODEL_A },
      models: [{ id: "model-a", providerID: "provider-1", name: "A" }, { id: "model-b", providerID: "provider-2", name: "B" }],
      sessions: [{ id: "s1", model: MODEL_B }],
    });
    expect(await resolveSessionModel(ctx)).toEqual(MODEL_A);
  });

  test("falls through to last used when pinned model no longer exists", async () => {
    const ctx = makeCtx({
      storage: { defaultModel: { id: "model-ghost", providerID: "provider-x" } },
      models: [{ id: "model-a", providerID: "provider-1", name: "A" }],
      sessions: [{ id: "s1", model: MODEL_A }],
    });
    expect(await resolveSessionModel(ctx)).toEqual(MODEL_A);
  });

  test("falls through to last used when pinned model is stale and list fails", async () => {
    const ctx = makeCtx({
      storage: { defaultModel: MODEL_A },
      models: [],
      modelListError: true,
      sessions: [{ id: "s1", model: MODEL_B }],
    });
    expect(await resolveSessionModel(ctx)).toEqual(MODEL_B);
  });

  test("returns the last used model when no pin is set", async () => {
    const ctx = makeCtx({
      storage: {},
      models: [{ id: "model-a", providerID: "provider-1", name: "A" }],
      sessions: [
        { id: "s1", model: undefined },
        { id: "s2", model: MODEL_A },
        { id: "s3", model: undefined },
      ],
    });
    expect(await resolveSessionModel(ctx)).toEqual(MODEL_A);
  });

  test("returns undefined when nothing is pinned and no session has a model", async () => {
    const ctx = makeCtx({
      storage: {},
      models: [{ id: "model-a", providerID: "provider-1", name: "A" }],
      sessions: [{ id: "s1", model: undefined }],
    });
    expect(await resolveSessionModel(ctx)).toBeUndefined();
  });

  test("returns undefined when both pin and session list fail", async () => {
    const ctx = makeCtx({
      storage: {},
      models: [],
      sessionListError: true,
    });
    expect(await resolveSessionModel(ctx)).toBeUndefined();
  });

  test("returns undefined when storage is empty and no sessions", async () => {
    const ctx = makeCtx({
      storage: {},
      models: [],
      sessions: [],
    });
    expect(await resolveSessionModel(ctx)).toBeUndefined();
  });
});
