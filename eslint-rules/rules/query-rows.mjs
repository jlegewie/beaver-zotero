import { calleeName } from "../util.mjs";

/**
 * Rows returned by `queryAsync` are a Proxy that reads as empty outside the
 * main window's scope, so a result must be collected in `onRow`.
 */
export default {
    meta: {
        type: "problem",
        docs: { description: "Read query rows in the onRow callback, not from queryAsync's return value." },
        messages: {
            onRow: "Rows returned by queryAsync() read as empty outside the main window. Pass { onRow } and collect values with row.getResultByIndex(i).",
            column: "onRow receives a raw SQLite row, which has no '{{name}}' property. Use row.getResultByIndex(i) or row.getResultByName(name).",
        },
        schema: [],
    },
    create(context) {
        const hasOnRow = (options) =>
            options &&
            !(options.type === "Identifier" && options.name === "undefined") &&
            (options.type !== "ObjectExpression" ||
                options.properties.some(
                    (p) => p.type === "SpreadElement" || (p.key && (p.key.name ?? p.key.value) === "onRow"),
                ));
        return {
            "CallExpression[callee.property.name='queryAsync'] > ObjectExpression > Property[key.name='onRow'] > :function"(node) {
                const row = node.params[0];
                for (const { identifier } of row?.type === "Identifier" ? context.sourceCode.getDeclaredVariables(node).find((v) => v.name === row.name).references : []) {
                    const access = identifier.parent;
                    if (access.type !== "MemberExpression" || access.object !== identifier || access.computed) continue;
                    if (!/^(getResultBy|numEntries$)/.test(access.property.name)) context.report({ node: access, messageId: "column", data: { name: access.property.name } });
                }
            },
            CallExpression(node) {
                if (calleeName(node) !== "queryAsync") return;
                if (node.arguments.some((a) => a.type === "SpreadElement") || hasOnRow(node.arguments[2])) return;
                let outer = node;
                while (["AwaitExpression", "TSAsExpression", "ChainExpression", "TSNonNullExpression"].includes(outer.parent.type)) {
                    outer = outer.parent;
                }
                if (outer.parent.type === "ExpressionStatement") return;
                if (outer.parent.type === "UnaryExpression" && outer.parent.operator === "void") return;
                // A write has no rows; the statement text decides when it is visible.
                const sql = node.arguments[0];
                const text =
                    sql?.type === "Literal" ? String(sql.value) : sql?.type === "TemplateLiteral" ? sql.quasis[0].value.raw : null;
                if (text !== null && !/^\s*(SELECT|WITH|PRAGMA)\b/i.test(text)) return;
                context.report({ node, messageId: "onRow" });
            },
        };
    },
};
