import type { PromptOrigin } from '@beaver/agent-core/agents/types';

/** The built-in "Explain" prompt; also the `readerExplainPrompt` pref default in `addon/prefs.js`. */
export const DEFAULT_READER_EXPLAIN_PROMPT = 'Explain the selected passage or annotation(s) from this paper in plain language. '
    + 'Provide context for any technical terms, statistical methods, or domain-specific concepts. '
    + 'If it references other work, briefly explain that context too.';

/**
 * The message the reader's "Explain" command sends. The built-in prompt is
 * tagged with the `reader_explain` origin, since the user typed none of it; a
 * customized prompt is the user's own words and goes without one.
 */
export function readerExplainMessage(prefValue: string | undefined | null): { prompt: string; origin?: PromptOrigin } {
    const custom = prefValue?.trim();
    if (!custom || custom === DEFAULT_READER_EXPLAIN_PROMPT) {
        return { prompt: DEFAULT_READER_EXPLAIN_PROMPT, origin: { kind: 'reader_explain' } };
    }
    return { prompt: custom };
}
