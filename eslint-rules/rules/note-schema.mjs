import { calleeName, resolveVariable, unwrap } from "../util.mjs";

const WRAPPER_CALL = /\b(wrapWithSchemaVersion|wrapNewNoteHtml)\(/;

/** The note editor reads a note's schema version to know how to upgrade it. Without one it treats new HTML as an old note. */
export default {
    meta: {
        type: "problem",
        docs: { description: "New notes need the note editor's schema-version wrapper." },
        messages: { wrap: "A new note needs HTML from wrapWithSchemaVersion(), or it is saved without the schema version the note editor upgrades notes by." },
        schema: [],
    },
    create: (context) => ({
        CallExpression(node) {
            if (calleeName(node) !== "setNote" || node.callee.type !== "MemberExpression" || node.callee.object.type !== "Identifier") return;
            const scope = context.sourceCode.getScope(node);
            const note = unwrap(resolveVariable(scope, node.callee.object.name)?.defs[0]?.node?.init);
            if (note?.type !== "NewExpression" || !/Item$/.test(note.callee.property?.name ?? note.callee.name ?? "")) return;
            const html = unwrap(node.arguments[0]);
            // HTML handed in from elsewhere (a parameter, a prepared object) is wrapped by whoever made it.
            if (html?.type === "MemberExpression") return;
            const sources = html?.type === "Identifier"
                ? (resolveVariable(scope, html.name)?.references.map((r) => r.writeExpr).filter(Boolean) ?? [])
                : [html];
            if (!sources.length || sources.some((source) => WRAPPER_CALL.test(context.sourceCode.getText(source)))) return;
            context.report({ node, messageId: "wrap" });
        },
    }),
};
