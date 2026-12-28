import { calleeName, dottedName } from "../util.mjs";

const REGISTER = /(^|\.)(Notifier|Prefs)\.registerObserver$/;

/**
 * Zotero's registries live as long as the app. An observer whose id is dropped
 * can never be removed: after a reload or a closed window it keeps running in a
 * dead realm, and a notifier observer that never settles stalls every save.
 */
export default {
    meta: {
        type: "problem",
        docs: { description: "Keep the id of an app-lifetime observer and unregister it in the same module." },
        messages: {
            dropped: "The id returned by {{call}}() is dropped, so this observer can never be removed. Keep it and call unregisterObserver(id) on teardown.",
            never: "This module registers a Zotero observer but never calls unregisterObserver().",
        },
        schema: [],
    },
    create(context) {
        let kept = null;
        let releases = false;
        return {
            CallExpression(node) {
                if (calleeName(node) === "unregisterObserver") releases = true;
                const call = dottedName(node.callee);
                if (!REGISTER.test(call ?? "")) return;
                const discarded = node.parent.type === "UnaryExpression" ? node.parent : node;
                if (discarded.parent.type === "ExpressionStatement") context.report({ node, messageId: "dropped", data: { call } });
                else kept ??= node;
            },
            "Program:exit"() {
                if (kept && !releases) context.report({ node: kept, messageId: "never" });
            },
        };
    },
};
