/**
 * Build export sources from this window's run history and citation state.
 *
 * The data boundary of file export: everything the plugin-realm exporter
 * needs is captured here as plain data — the response's markdown blocks and
 * the citation metadata its tags look up, including page data resolved locally
 * for locators the backend metadata does not cover (the same context note
 * export uses).
 */

import { createStore } from 'jotai';
import type { AgentRun, ToolCallPart } from '@beaver/agent-core/agents/types';
import { citationByKeyAtom, citationMapAtom, citationsAtom } from '@beaver/agent-core/citations/atoms';
import {
    externalReferenceItemMappingAtom,
    externalReferenceMappingAtom,
} from '@beaver/agent-core/citations/externalReferences';
import { hydrateItemLinkLibraryRefs } from '@beaver/agent-core/identity/itemLinks';
import { rewriteWebLinkTargets } from '@beaver/agent-core/identity/webPages';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { buildExportSource, buildResponseBlocks, buildThreadBlocks, noteFromToolCall } from '@beaver/agent-export/source/buildSource';
import { buildCitationSnapshot } from '@beaver/agent-export/source/citationSnapshot';
import type { ExportContent, ExportSource, ExportSourceBlock } from '@beaver/agent-export/types';
import { mergeRunToolResults, toolResultsMapAtom } from '@beaver/agent-core/run-state/atoms';
import { figuresOf } from '@beaver/agent-core/run-state/figures';
import { resolveToolCallLabelEnrichMap } from './toolCallLabelEnrich';
import { describeToolCall } from './threadContent';
import { libraryRefForLibraryID } from '../../src/utils/libraryIdentity';
import { currentThreadIdAtom, currentThreadNameAtom } from '../atoms/threads';
import { store } from '../store';
import { prepareCitationRenderContext } from './citationRenderContext';

const MAX_TITLE_LENGTH = 80;

/** Title for an exported response: the thread's name, else the question that started it. */
export function responseExportTitle(runs: AgentRun[], threadName: string | null | undefined): string {
    if (threadName?.trim()) return threadName.trim();
    const prompt = runs[0]?.user_prompt?.content?.trim().split('\n')[0] ?? '';
    if (!prompt) return 'Beaver response';
    return prompt.length > MAX_TITLE_LENGTH ? `${prompt.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…` : prompt;
}

/**
 * The thread-scoped state an export reads, captured in one synchronous step.
 * Export awaits (tool labels, page data); the reader may open another thread
 * meanwhile, and the export must still describe the thread it started from.
 */
function captureThreadState(runs: AgentRun[]) {
    return {
        title: responseExportTitle(runs, store.get(currentThreadNameAtom)),
        threadId: store.get(currentThreadIdAtom),
        figures: figuresOf(store.get(toolResultsMapAtom).values()),
        citationContext: {
            citationDataMap: store.get(citationMapAtom),
            externalMapping: store.get(externalReferenceItemMappingAtom),
            externalReferencesMap: store.get(externalReferenceMappingAtom),
        },
    };
}

/** Capture the citation state the blocks need. */
async function citationSnapshotFor(
    blocks: ExportSourceBlock[],
    citationContext: ReturnType<typeof captureThreadState>['citationContext'],
) {
    const content = blocks.map(block => (block.type === 'activity' || block.type === 'user' ? '' : block.markdown)).join('\n\n');
    // File exports show the printed page numbers.
    const context = await prepareCitationRenderContext(content, citationContext, 'printed');
    // Key the merged metadata exactly as the chat looks it up.
    const keyStore = createStore();
    keyStore.set(citationsAtom, Object.values(context?.citationDataMap ?? {}));
    return buildCitationSnapshot({
        blocks,
        citationsByKey: keyStore.get(citationByKeyAtom),
        externalReferences: context?.externalReferencesMap ?? {},
        externalItemMapping: context?.externalMapping ?? {},
        pageLabelsByAttachmentId: context?.pageLabelsByAttachmentId ?? {},
    });
}

/** Links in agent text must work outside the chat: portable item links, and web page links as URLs. */
function withExportableLinks(pages: Record<string, ExternalReference>) {
    return (block: ExportSourceBlock): ExportSourceBlock => block.type === 'markdown' || block.type === 'note'
        ? { ...block, markdown: exportableLinks(block.markdown, pages) }
        : block;
}

/** Older history names libraries by device-local id, and a web page link names the page by its id. */
function exportableLinks(markdown: string, pages: Record<string, ExternalReference>): string {
    return rewriteWebLinkTargets(hydrateItemLinkLibraryRefs(markdown, libraryRefForLibraryID), (webId) => pages[webId]?.url);
}

/**
 * Labels for the tool calls of a response, as the chat shows them (from each
 * call's result view and host-resolved names), with their full search.
 */
async function toolCallDescriber(runs: AgentRun[]): Promise<(part: ToolCallPart) => string | null> {
    const toolResults = mergeRunToolResults(runs);
    const enrich = await resolveToolCallLabelEnrichMap(runs, toolResults);
    return (part) => describeToolCall(part, toolResults, enrich);
}

/**
 * Export source for one response. `runs` is the response's resume chain (a
 * response continued after an error spans several runs). `content` picks the
 * final answer or the full response with its tool activity.
 */
export async function buildResponseExportSource(
    runs: AgentRun[],
    content: ExportContent = 'final',
): Promise<ExportSource> {
    const threadState = captureThreadState(runs);
    const describe = content === 'full' ? await toolCallDescriber(runs) : undefined;
    const blocks = buildResponseBlocks(runs, { content, describeToolCall: describe, figures: threadState.figures }).map(withExportableLinks(threadState.citationContext.externalReferencesMap));
    return buildExportSource({
        kind: 'response',
        title: threadState.title,
        blocks,
        citations: await citationSnapshotFor(blocks, threadState.citationContext),
        threadId: threadState.threadId,
        runIds: runs.map(run => run.id),
    });
}

/**
 * Export source for a whole thread: every run in order, each user prompt
 * followed by the full response — its text, the notes it wrote, and its tool
 * calls as activity lines.
 */
export async function buildThreadExportSource(runs: AgentRun[], options: { runLinks?: boolean } = {}): Promise<ExportSource> {
    const threadState = captureThreadState(runs);
    const describe = await toolCallDescriber(runs);
    const { threadId } = threadState;
    const runLink = options.runLinks && threadId
        ? (run: AgentRun) => `zotero://beaver/thread/${threadId}/run/${run.id}`
        : undefined;
    const blocks = buildThreadBlocks(runs, { content: 'full', describeToolCall: describe, runLink, figures: threadState.figures }).map(withExportableLinks(threadState.citationContext.externalReferencesMap));
    return buildExportSource({
        kind: 'thread',
        title: threadState.title,
        blocks,
        citations: await citationSnapshotFor(blocks, threadState.citationContext),
        threadId: threadState.threadId,
        runIds: runs.map(run => run.id),
    });
}

/**
 * Export source for a note the agent wrote with `create_note`: the note's
 * title and markdown as the agent wrote them (with their citations), or null
 * when the run has no such call.
 */
export async function buildNoteExportSource(run: AgentRun, toolCallId: string): Promise<ExportSource | null> {
    const threadState = captureThreadState([run]);
    let note: { title: string; markdown: string } | null = null;
    for (const message of run.model_messages) {
        if (message.kind !== 'response') continue;
        for (const part of message.parts) {
            if (part.part_kind === 'tool-call' && part.tool_call_id === toolCallId) note = noteFromToolCall(part);
        }
    }
    if (!note) return null;
    const blocks: ExportSourceBlock[] = [{
        type: 'markdown',
        markdown: exportableLinks(note.markdown, threadState.citationContext.externalReferencesMap),
    }];
    return buildExportSource({
        kind: 'note',
        title: note.title || 'Beaver note',
        blocks,
        citations: await citationSnapshotFor(blocks, threadState.citationContext),
        threadId: threadState.threadId,
        runIds: [run.id],
    });
}


/**
 * A response as Copy puts it on the clipboard: what a Markdown export of the
 * full response writes, without a title. Copy and file exports share the
 * source, the citation formatting and the sources list.
 */
export async function copyResponseMarkdown(runs: AgentRun[]): Promise<string> {
    const source = await buildResponseExportSource(runs, 'full');
    return Zotero.Beaver.exporter.renderMarkdown({ ...source, title: '' });
}

/** A whole thread as Copy puts it on the clipboard, each prompt linking to its run. */
export async function copyThreadMarkdown(runs: AgentRun[]): Promise<string> {
    return Zotero.Beaver.exporter.renderMarkdown(await buildThreadExportSource(runs, { runLinks: true }));
}
