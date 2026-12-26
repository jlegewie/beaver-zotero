import { AgentRun, ToolCallPart } from '@beaver/agent-core/agents/types';
import { figuresOf } from '@beaver/agent-core/run-state/figures';
import { buildResponseBlocks } from '@beaver/agent-export/source/buildSource';
import type { ExportSourceBlock } from '@beaver/agent-export/types';
import { getToolCallLabel, toolCallSearchText, type ToolCallLabelEnrich } from '@beaver/agent-core/run-state/toolLabels';
import { parseArgs } from '@beaver/agent-core/run-state/toolCallRequest';
import { getToolCallResultView } from './toolCallLabelEnrich';

/**
 * The section headings of a chat saved as a note. They are interface text,
 * not content, so the note keeps them in its reader's direction
 * (`TextDirectionOptions.labels`).
 */
export const NOTE_SECTION_LABELS = { user: 'User', beaver: 'Beaver' } as const;

/**
 * A tool call as content that leaves the chat shows it: its label, with the
 * full search when the label cuts it (`Literature search: "…"`).
 *
 * `enrichMap` carries the host-resolved names the view model does not supply
 * (library/collection scope names for list_* tools, item names for pending or
 * failed calls), keyed by tool_call_id — see `resolveToolCallLabelEnrichMap`.
 * Without it the label degrades to the raw arg (a library ref like "u").
 */
export function describeToolCall(
    part: ToolCallPart,
    toolResultsMap: Map<string, any>,
    enrichMap?: Map<string, ToolCallLabelEnrich> | null
): string {
    // The view-derived label already bakes in the name/locator and the count
    // suffix, so we don't append a separate result count here (that would
    // double-count).
    const view = getToolCallResultView(part, toolResultsMap);
    const label = getToolCallLabel(part, 'completed', {
        view,
        enrich: enrichMap?.get(part.tool_call_id) ?? null,
    });
    // Database searches and lookups: their full search, which the label may cut.
    const args = parseArgs(part);
    const raw = toolCallSearchText(part, view)
        ?? (args.query || args.q || args.keywords || args.topic || args.search_term);
    const query = (Array.isArray(raw) ? raw.join(', ') : typeof raw === 'string' ? raw : '').trim();
    // Skip the query only when the label already shows all of it.
    return query && !label.includes(query) ? `${label}: "${query}"` : label;
}

/** A tool call as a saved note shows it: `[label]`. */
export function getToolCallDetails(
    part: ToolCallPart,
    toolResultsMap: Map<string, any>,
    enrichMap?: Map<string, ToolCallLabelEnrich> | null
): string {
    return `[${describeToolCall(part, toolResultsMap, enrichMap)}]`;
}

/** A block of a response as note markdown. */
function blockMarkdown(block: ExportSourceBlock): string {
    switch (block.type) {
        case 'markdown':
            return block.markdown;
        case 'note':
            // Blank lines around --- keep them thematic breaks (not setext headings).
            return `\n\n---\n${block.title ? `## ${block.title}\n\n` : '\n'}${block.markdown}\n\n---`;
        case 'activity':
            return block.calls.join('\n\n');
        default:
            return '';
    }
}

/**
 * A run's text, notes and tool calls as note markdown, read from run history
 * as every export reads it (`buildResponseBlocks`): only what the chat shows,
 * with citation marker characters removed.
 */
export function extractRunResponseContent(
    run: AgentRun,
    toolResultsMap: Map<string, any>,
    enrichMap?: Map<string, ToolCallLabelEnrich> | null
): string {
    const blocks = buildResponseBlocks([run], {
        content: 'full',
        describeToolCall: part => getToolCallDetails(part, toolResultsMap, enrichMap),
        figures: figuresOf(toolResultsMap.values()),
    });
    return blocks.map(blockMarkdown).filter(Boolean).join('\n\n');
}

export interface ExtractThreadContentOptions {
    /** Thread title to use as H1 heading */
    threadName?: string | null;
    /** Wrap user messages in blockquotes */
    userMessageAsBlockquote?: boolean;
    /** Host-resolved tool-call label names, keyed by tool_call_id */
    enrichMap?: Map<string, ToolCallLabelEnrich> | null;
}

/**
 * Combine all runs in a thread into note markdown (Save as note).
 * Format:
 *   # Thread Title
 *
 *   ## User
 *   <user message>
 *   ---
 *   ## Beaver
 *   <response>
 *   ---
 */
export function extractThreadContent(
    runs: AgentRun[],
    toolResultsMap: Map<string, any>,
    options: ExtractThreadContentOptions = {}
): string {
    const { threadName, userMessageAsBlockquote = false, enrichMap } = options;
    const sections: string[] = [];

    if (threadName) {
        sections.push(`# ${threadName}`);
    }

    for (const run of runs) {
        const userMessage = run.user_prompt.content;
        const responseContent = extractRunResponseContent(run, toolResultsMap, enrichMap);

        if (userMessage) {
            const formattedMessage = userMessageAsBlockquote
                ? `> ${userMessage.replace(/\n/g, '\n> ')}`
                : userMessage;
            sections.push(`## ${NOTE_SECTION_LABELS.user}\n\n${formattedMessage}`);
        }
        if (responseContent) {
            sections.push(`## ${NOTE_SECTION_LABELS.beaver}\n\n${responseContent}`);
        }
    }

    return sections.join('\n\n---\n\n');
}
