/**
 * Build an export source from agent run history.
 *
 * Exports work from the raw model output persisted in `run.model_messages`
 * (markdown with citation tags), not from anything rendered. A response is
 * exported either as its final answer — what the agent wrote after its last
 * tool call — or in full: everything it wrote, with each tool call as a short
 * activity line so the reader can follow what it searched and read. Reasoning
 * and tool results are never exported.
 *
 * This is the one reader of run history for content that leaves the chat:
 * file exports, Copy and Save as note all build on these blocks, so model text
 * is normalized here once (citation marker characters removed).
 */

import type { AgentRun, ToolCallPart } from '@beaver/agent-core/agents/types';
import { isAutoLoadingToolCall, isRenderableMessage } from '@beaver/agent-core/agents/messageVisibility';
import { parseArgs } from '@beaver/agent-core/run-state/toolCallRequest';
import { figureExportMarkdown, figuresOf, replaceFigureReferences } from '@beaver/agent-core/run-state/figures';
import { mergeRunToolResults } from '@beaver/agent-core/run-state/atoms';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { stripCitationMarkerChars } from '@beaver/agent-core/citations/citationGrammar';
import type { CitationSnapshot, ExportContent, ExportSource, ExportSourceBlock } from '../types';
import { unwrapLegacyNoteTags } from '../render/legacyNoteTags';

export interface ResponseBlockOptions {
    /** Include notes the agent created (`create_note`) as sections. Default true. */
    includeNotes?: boolean;
    /** The final answer only, or the full response. Default `full`. */
    content?: ExportContent;
    /**
     * Display label of a tool call for full-response exports, or null to leave
     * the call out. Without it, tool calls are not shown.
     */
    describeToolCall?: (part: ToolCallPart) => string | null;
    /** Figures captured earlier in the thread, by id. Those of the exported runs are always known. */
    figures?: ReadonlyMap<string, FigureView>;
}

/** One step of a response, in order. */
type ResponseEvent =
    | { kind: 'text'; markdown: string }
    | { kind: 'note'; title: string; markdown: string }
    | { kind: 'toolCall'; part: ToolCallPart };

export interface ThreadBlockOptions extends ResponseBlockOptions {
    /** Include each run's user prompt. Default true. */
    includeUserPrompts?: boolean;
    /** A link to the run in the chat, written with its prompt where the format can hold it. */
    runLink?: (run: AgentRun) => string | null;
}

function pushMarkdown(blocks: ExportSourceBlock[], markdown: string): void {
    if (!markdown.trim()) return;
    const last = blocks[blocks.length - 1];
    if (last?.type === 'markdown') {
        last.markdown = `${last.markdown}\n\n${markdown}`;
    } else {
        blocks.push({ type: 'markdown', markdown });
    }
}

/** The note a `create_note` call wrote, or null for any other call. */
export function noteFromToolCall(part: ToolCallPart): { title: string; markdown: string } | null {
    if (part.tool_name !== 'create_note') return null;
    const args = parseArgs(part);
    const markdown = typeof args.content === 'string' ? stripCitationMarkerChars(args.content) : '';
    if (!markdown.trim()) return null;
    const title = typeof args.title === 'string' ? stripCitationMarkerChars(args.title).trim() : '';
    return { title, markdown };
}

/** The text, notes and tool calls of a response, in order. */
function responseEvents(runs: AgentRun[], includeNotes: boolean, earlierFigures?: ReadonlyMap<string, FigureView>): ResponseEvent[] {
    const ownFigures = figuresOf(mergeRunToolResults(runs).values());
    const nameFigure = (id: string) => {
        const figure = ownFigures.get(id) ?? earlierFigures?.get(id);
        return figure ? figureExportMarkdown(figure) : '';
    };
    const events: ResponseEvent[] = [];
    for (const run of runs) {
        for (const message of run.model_messages) {
            if (!isRenderableMessage(message)) continue;
            for (const part of message.parts) {
                if (part.part_kind === 'text') {
                    // Older threads wrote notes as `<note title="…">` sections: their title becomes a heading.
                    const markdown = replaceFigureReferences(unwrapLegacyNoteTags(stripCitationMarkerChars(part.content ?? '')), nameFigure);
                    if (markdown.trim()) events.push({ kind: 'text', markdown });
                } else if (part.part_kind === 'tool-call') {
                    // Follow-up suggestions and backend plumbing are neither work nor content.
                    if (part.tool_name === 'return_suggestions' || isAutoLoadingToolCall(part)) continue;
                    // A note the agent wrote is content, not activity.
                    const note = noteFromToolCall(part);
                    if (note) {
                        if (includeNotes) events.push({ kind: 'note', ...note });
                    } else {
                        events.push({ kind: 'toolCall', part });
                    }
                }
            }
        }
    }
    return events;
}

/**
 * The final answer: what follows the last tool call. When a response ends
 * with a tool call (a canceled run), the answer is the last stretch of text
 * and notes between tool calls that has any content, kept whole.
 */
function finalAnswer(events: ResponseEvent[]): ResponseEvent[] {
    const segments: ResponseEvent[][] = [[]];
    for (const event of events) {
        if (event.kind === 'toolCall') segments.push([]);
        else segments[segments.length - 1].push(event);
    }
    const hasContent = (segment: ResponseEvent[]) =>
        segment.some(event => event.kind !== 'toolCall' && event.markdown.trim());
    return [...segments].reverse().find(hasContent) ?? [];
}

/**
 * The blocks of one response. A response that was continued after an error
 * spans several runs (its resume chain); pass them in order.
 */
export function buildResponseBlocks(
    runs: AgentRun[],
    options: ResponseBlockOptions = {},
): ExportSourceBlock[] {
    const events = responseEvents(runs, options.includeNotes ?? true, options.figures);
    const selected = (options.content ?? 'full') === 'final' ? finalAnswer(events) : events;
    const blocks: ExportSourceBlock[] = [];
    for (const event of selected) {
        if (event.kind === 'text') {
            pushMarkdown(blocks, event.markdown);
        } else if (event.kind === 'note') {
            blocks.push({ type: 'note', title: event.title, markdown: event.markdown });
        } else {
            const label = options.describeToolCall?.(event.part)?.trim();
            if (!label) continue;
            // Consecutive tool calls form one activity block.
            const last = blocks[blocks.length - 1];
            if (last?.type === 'activity') last.calls.push(label);
            else blocks.push({ type: 'activity', calls: [label] });
        }
    }
    return blocks.map(block => (block.type === 'activity' ? { ...block, calls: collapseRepeats(block.calls) } : block));
}

/** Runs of the same call label as one line with a count (`Create collection ×10`). */
function collapseRepeats(calls: string[]): string[] {
    const out: string[] = [];
    let index = 0;
    while (index < calls.length) {
        let end = index + 1;
        while (end < calls.length && calls[end] === calls[index]) end++;
        out.push(end - index > 1 ? `${calls[index]} ×${end - index}` : calls[index]);
        index = end;
    }
    return out;
}

/** The blocks of a whole thread: each run's prompt followed by its response. */
export function buildThreadBlocks(
    runs: AgentRun[],
    options: ThreadBlockOptions = {},
): ExportSourceBlock[] {
    const includeUserPrompts = options.includeUserPrompts ?? true;
    const blocks: ExportSourceBlock[] = [];
    for (const run of runs) {
        // A continuation run carries no prompt of its own.
        const prompt = run.user_prompt?.content?.trim();
        const link = options.runLink?.(run);
        if (includeUserPrompts && prompt) blocks.push({ type: 'user', text: prompt, ...(link ? { link } : {}) });
        blocks.push(...buildResponseBlocks([run], options));
    }
    return blocks;
}

export interface BuildSourceInput {
    kind: ExportSource['kind'];
    title: string;
    blocks: ExportSourceBlock[];
    citations: CitationSnapshot;
    threadId?: string | null;
    runIds: string[];
}

export function buildExportSource(input: BuildSourceInput): ExportSource {
    return {
        kind: input.kind,
        title: input.title,
        blocks: input.blocks,
        citations: input.citations,
        provenance: { threadId: input.threadId ?? null, runIds: input.runIds },
    };
}
