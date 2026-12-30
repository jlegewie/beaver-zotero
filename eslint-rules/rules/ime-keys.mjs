import { calleeName, dottedName, isFunction, walk } from "../util.mjs";

const COMPOSITION_KEYS = new Set(["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
const TEXT_FIELDS = /^(HTMLInputElement|HTMLTextAreaElement)$/;

/** Whether the handler's event is typed `KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>`. */
function isTypedForTextField(handler) {
    const type = handler.params[0]?.typeAnnotation?.typeAnnotation;
    if (type?.type !== "TSTypeReference" || (type.typeName.right ?? type.typeName).name !== "KeyboardEvent") return false;
    return TEXT_FIELDS.test(type.typeArguments?.params[0]?.typeName?.name ?? "");
}

/** Whether the handler is written inline on an `<input>` or `<textarea>`. */
function isInlineOnTextField(handler) {
    const attribute = handler.parent.type === "JSXExpressionContainer" ? handler.parent.parent : null;
    return attribute?.name?.name === "onKeyDown" && ["input", "textarea"].includes(attribute.parent.name.name);
}

/** `if (e.key === "Enter") e.stopPropagation();` keeps a key from outer handlers without acting on it. */
function onlyStopsPropagation(branch) {
    if (branch?.type !== "IfStatement" || branch.alternate || branch.test.operator !== "===") return false;
    const body = branch.consequent.type === "BlockStatement" ? branch.consequent.body : [branch.consequent];
    return body.length === 1 && calleeName(body[0].expression) === "stopPropagation";
}

/**
 * While an input method composes Chinese, Japanese or Korean text it owns
 * Enter, Escape, Tab and the arrows. A handler that acts on them submits or
 * closes the field mid-word.
 */
export default {
    meta: {
        type: "problem",
        docs: { description: "Text-field key handlers must ignore keys an input method is using." },
        messages: { ime: "This text-field handler acts on {{key}} without first returning on isImeKeyEvent(e.nativeEvent) (@beaver/agent-ui/primitives/ime), so it interrupts Chinese, Japanese and Korean input." },
        schema: [],
    },
    create(context) {
        const keys = context.sourceCode.visitorKeys;
        return {
            ":function"(node) {
                if (!isTypedForTextField(node) && !isInlineOnTextField(node)) return;
                const tests = [];
                let checkedAt = Infinity;
                const test = (subject, value, branch) => {
                    if (onlyStopsPropagation(branch)) return;
                    if (/\.key$/.test(dottedName(subject) ?? "") && COMPOSITION_KEYS.has(value?.value)) tests.push(value);
                };
                walk(node.body, keys, (inner) => {
                    if (isFunction(inner)) return false;
                    if (inner.type === "CallExpression" && calleeName(inner) === "isImeKeyEvent") checkedAt = Math.min(checkedAt, inner.range[0]);
                    if (inner.type === "BinaryExpression") test(inner.left, inner.right, inner.parent);
                    if (inner.type === "SwitchStatement") inner.cases.forEach((clause) => test(inner.discriminant, clause.test));
                });
                const first = tests.sort((a, b) => a.range[0] - b.range[0])[0];
                if (first && checkedAt > first.range[0]) context.report({ node, messageId: "ime", data: { key: first.value } });
            },
        };
    },
};
