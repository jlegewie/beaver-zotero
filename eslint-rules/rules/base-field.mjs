import { calleeName } from "../util.mjs";

/** Fields that some item types store under another name (a thesis's publisher is `university`). */
const BASE_FIELDS = new Set([
    "authority", "date", "medium", "number", "pages", "place", "publicationTitle",
    "publisher", "status", "title", "type", "volume",
]);

export default {
    meta: {
        type: "problem",
        fixable: "code",
        docs: { description: "Read base fields with includeBaseMapped, or type-specific variants come back empty." },
        messages: {
            mapped: "getField('{{field}}') is empty for item types that store it under another name (e.g. caseName, university). Pass includeBaseMapped: getField('{{field}}', false, true).",
        },
        schema: [],
    },
    create: (context) => ({
        CallExpression(node) {
            const [field, , mapped] = node.arguments;
            if (calleeName(node) !== "getField" || (mapped && mapped.value !== false)) return;
            if (field?.type === "Literal" && BASE_FIELDS.has(field.value)) {
                context.report({
                    node,
                    messageId: "mapped",
                    data: { field: field.value },
                    fix: (fixer) => mapped
                        ? fixer.replaceText(mapped, "true")
                        : fixer.insertTextAfter(node.arguments.at(-1), node.arguments.length === 1 ? ", false, true" : ", true"),
                });
            }
        },
    }),
};
