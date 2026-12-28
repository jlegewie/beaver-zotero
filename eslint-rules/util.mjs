/** Helpers shared by the Beaver lint rules. */

export const isFunction = (node) =>
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression";

/** The name a call goes by: `foo()`, `x.foo()` and `x?.foo()` are all "foo". */
export function calleeName(call) {
    const callee = call?.callee;
    if (callee?.type === "Identifier") return callee.name;
    if (callee?.type === "MemberExpression" && !callee.computed) return callee.property.name;
    return null;
}

/** Dotted source of a plain member chain (`Zotero.Items.getAsync`), else null. */
export function dottedName(node) {
    if (node?.type === "ChainExpression" || node?.type === "TSNonNullExpression") return dottedName(node.expression);
    if (node?.type === "TSAsExpression") return dottedName(node.expression);
    if (node?.type === "Identifier") return node.name;
    if (node?.type === "ThisExpression") return "this";
    if (node?.type === "MemberExpression" && !node.computed) {
        const object = dottedName(node.object);
        return object && `${object}.${node.property.name}`;
    }
    return null;
}

export function enclosingFunction(node) {
    let current = node.parent;
    while (current && !isFunction(current)) current = current.parent;
    return current ?? null;
}

/** Strips `await`, casts, `!` and optional chaining. */
export function unwrap(node) {
    let current = node;
    while (
        current &&
        ["AwaitExpression", "TSAsExpression", "TSNonNullExpression", "ChainExpression", "TSTypeAssertion"].includes(current.type)
    ) {
        current = current.type === "AwaitExpression" ? current.argument : current.expression;
    }
    return current;
}

/** Visits every node below `root`; `enter` returns false to skip a subtree. */
export function walk(root, visitorKeys, enter) {
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (!node || enter(node) === false) continue;
        for (const key of visitorKeys[node.type] ?? []) {
            const child = node[key];
            if (Array.isArray(child)) stack.push(...child.filter(Boolean));
            else if (child) stack.push(child);
        }
    }
}

/** The variable an identifier refers to, resolved through enclosing scopes. */
export function resolveVariable(scope, name) {
    for (let current = scope; current; current = current.upper) {
        const variable = current.set.get(name);
        if (variable) return variable;
    }
    return null;
}
