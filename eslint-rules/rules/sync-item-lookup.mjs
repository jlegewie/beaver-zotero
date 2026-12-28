import { calleeName, dottedName } from "../util.mjs";

/**
 * Zotero knows every item id at startup but loads a library's items only when
 * that library is first opened. Until then these synchronous lookups throw
 * UnloadedDataException, which a developer's own (opened) library never shows.
 */
export default {
    meta: {
        type: "problem",
        docs: { description: "Look items up asynchronously." },
        messages: { sync: "{{call}}() throws UnloadedDataException for items of a library not opened this session. Use Items.getAsync() or Items.getByLibraryAndKeyAsync(). If the library is certainly loaded here, disable this line and say why." },
        schema: [],
    },
    create: (context) => ({
        CallExpression(node) {
            const call = dottedName(node.callee);
            if (!call || !/(^|\.)Items\.(get|getByLibraryAndKey)$/.test(call) || calleeName(node) === null) return;
            context.report({ node, messageId: "sync", data: { call } });
        },
    }),
};
