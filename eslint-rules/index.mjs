/**
 * Lint rules for mistakes that have broken Beaver repeatedly and that no
 * published plugin knows about. Each rule's doc comment says what goes wrong;
 * tests/unit/lint/beaverRules.test.ts shows what it accepts and rejects.
 */
import baseField from "./rules/base-field.mjs";
import imeKeys from "./rules/ime-keys.mjs";
import loadedItemData from "./rules/loaded-item-data.mjs";
import noteSchema from "./rules/note-schema.mjs";
import observerLifetime from "./rules/observer-lifetime.mjs";
import queryRows from "./rules/query-rows.mjs";
import syncItemLookup from "./rules/sync-item-lookup.mjs";

export default {
    meta: { name: "eslint-plugin-beaver" },
    rules: {
        "base-field": baseField,
        "ime-keys": imeKeys,
        "loaded-item-data": loadedItemData,
        "note-schema": noteSchema,
        "observer-lifetime": observerLifetime,
        "query-rows": queryRows,
        "sync-item-lookup": syncItemLookup,
    },
};
