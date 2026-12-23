/**
 * The product selected in the overlay, persisted between openings. The
 * Product screen sets it when opening Work; Work's selector changes it.
 */

import { Schema } from "effect";
import type { Context, Persisted } from "@opencode/plugin/gui";

const Selection = Schema.Struct({ id: Schema.NullOr(Schema.String) });
type SelectionValue = { id: string | null };

const stores = new Map<Context, Persisted<SelectionValue>>();

export function productSelection(ctx: Context): Persisted<SelectionValue> {
  let store = stores.get(ctx);
  if (!store) {
    // Legacy GUI (dead since the Psychoscript migration): ctx.storage's types
    // moved in 2.6.1; the cast keeps the reference code compiling until
    // src/gui is removed.
    store = ctx.storage.store("work:product", { schema: Selection, initial: { id: null } } as never) as unknown as Persisted<SelectionValue>;
    stores.set(ctx, store);
  }
  return store;
}
