import { calleeName, dottedName, enclosingFunction, isFunction, resolveVariable, unwrap } from "../util.mjs";

/** Lookups that resolve with only an item's primary data loaded. */
const LAZY_LOOKUP = /(^|\.)Items\.(getAsync|getByLibraryAndKeyAsync)$/;
/** Reads that throw UnloadedDataException, and the data types each one needs. */
const READS = {
    getField: "itemData", getDisplayTitle: "itemData", getNoteTitle: "itemData", setField: "itemData",
    toJSON: "itemData creators tags collections relations",
    getCreators: "creators", getCreator: "creators", getCreatorsJSON: "creators", numCreators: "creators", setCreators: "creators",
    getTags: "tags", hasTag: "tags", getCollections: "collections", inCollection: "collections",
    getNote: "note", setNote: "note",
    getAttachments: "childItems", getNotes: "childItems", getAnnotations: "childItems",
    // Choosing the best one compares its URL with the parent's.
    getBestAttachment: "childItems itemData", getBestAttachments: "childItems itemData", getBestAttachmentState: "childItems itemData",
    annotationText: "annotation", annotationComment: "annotation", annotationPageLabel: "annotation",
    annotationPosition: "annotationDeferred",
    // Another item, which none of this item's own data types load.
    parentItem: "parent", topLevelItem: "parent",
};
/** Anything named like a loader counts: `ensureLibraryItemsLoaded`, `loadItemDisplayData`, `hydrateItems`. */
const LOADER = /^(load|ensure|hydrate|preload)/i;
/** Zotero's own loaders, which load only this item. */
const ITEM_LOADER = /^load(DataTypes?|AllData|PrimaryData)$/;

/** Whether a call to a loader makes `needed` (any data, if empty) readable; an unreadable list of types gets the benefit of the doubt. */
function loads(call, needed) {
    const name = calleeName(call) ?? "";
    if (!ITEM_LOADER.test(name)) return LOADER.test(name);
    if (needed === "parent") return false;
    const types = call.arguments.at(-1);
    if (!name.startsWith("loadDataType") || !needed) return true;
    if (types?.type === "Literal") return types.value === needed;
    return types?.type !== "ArrayExpression" || types.elements.some((type) => type?.value === needed) ||
        (name === "loadDataTypes" && call.arguments.length === 1);
}
const STATE_SETTER = /^set([A-Z]|$)/;

/**
 * `Zotero.Items.getAsync()` loads primary data only. Reading fields, creators,
 * notes or children, or handing the item to a render that will, throws for any
 * item the session has not opened. It works on a developer's own library and
 * fails on a user's group library.
 */
export default {
    meta: {
        type: "problem",
        docs: { description: "Load an item's data types before reading or storing it." },
        messages: {
            read: "'{{name}}' has only its primary data loaded, so {{read}} throws for items not opened this session. Await loadDataType(s) or a src/utils/zoteroDataLoading helper first.",
            store: "'{{name}}' is stored in state with only its primary data loaded, so renders that read its title or creators throw. Await loadDataType(s) or a src/utils/zoteroDataLoading helper first.",
        },
        schema: [],
    },
    create(context) {
        const source = context.sourceCode;

        const isLazyLookup = (node) => {
            const call = unwrap(node);
            return call?.type === "CallExpression" && LAZY_LOOKUP.test(dottedName(call.callee) ?? "");
        };
        function isUnloadedItem(variable) {
            const definition = variable?.defs.length === 1 ? variable.defs[0] : null;
            if (definition?.type === "Variable") return definition.node.id.type === "Identifier" && isLazyLookup(definition.node.init);
            // Items.getAsync(id).then((item) => …)
            const callback = definition?.type === "Parameter" ? definition.node : null;
            return (
                isFunction(callback) && callback.parent.type === "CallExpression" && calleeName(callback.parent) === "then" &&
                callback.parent.arguments[0] === callback && isLazyLookup(callback.parent.callee.object)
            );
        }
        /** Whether loaders for all the needed data were called with, or on, the item earlier in the source. */
        function loadedBefore(variable, node, needed) {
            const fn = enclosingFunction(node);
            const loaders = [];
            for (const { identifier } of variable.references) {
                if (identifier.range[0] >= node.range[0]) continue;
                for (let current = identifier.parent; current && current !== fn && !/Statement$|Declaration$/.test(current.type); current = current.parent) {
                    if (current.type === "CallExpression") loaders.push(current);
                }
            }
            return needed.split(" ").every((type) => loaders.some((call) => loads(call, type)));
        }
        function check(node, identifier, messageId, needed = "", data = {}) {
            const variable = resolveVariable(source.getScope(node), identifier.name);
            if (isUnloadedItem(variable) && !loadedBefore(variable, node, needed)) {
                context.report({ node, messageId, data: { name: identifier.name, ...data } });
            }
        }
        return {
            MemberExpression(node) {
                if (node.computed || node.object.type !== "Identifier") return;
                const name = node.property.name;
                const called = node.parent.type === "CallExpression" && node.parent.callee === node;
                const needed = Object.hasOwn(READS, name) ? READS[name] : null;
                const isProperty = needed === "parent" || needed?.startsWith("annotation");
                if (needed && called !== isProperty) check(node, node.object, "read", needed, { read: called ? `${name}()` : name });
            },
            CallExpression(node) {
                if (node.callee.type !== "Identifier" || !STATE_SETTER.test(node.callee.name)) return;
                for (const value of node.arguments.flatMap((a) => (a.type === "ArrayExpression" ? a.elements : [a]))) {
                    if (value?.type === "Identifier") check(node, value, "store");
                }
            },
        };
    },
};
