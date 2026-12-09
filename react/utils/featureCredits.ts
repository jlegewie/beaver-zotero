/**
 * Feature credits: wording and bookkeeping that does not touch Zotero.
 */
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { isRunFinished, type AgentRun } from '@beaver/agent-core/agents/types';
import { isInterruptedRun } from '@beaver/agent-core/run-state/runResumeHelpers';
import type { FeatureCreditsStatus } from '@beaver/agent-core/types/profile';
import { getFeatureCreditTask, type FeatureTaskDefinition } from '../constants/featureCreditTasks';

/**
 * Whether an attached paper has a file Beaver can annotate (a PDF, EPUB or
 * snapshot), from the readability check the chat input runs on attachments.
 * `none`: no such file; `unreadable`: none of its files has text Beaver can read;
 * `scan`: a PDF whose text Beaver reads through OCR, with no text layer of its
 * own for a highlight to attach to.
 */
export type DocumentStatus = 'readable' | 'checking' | 'scan' | 'unreadable' | 'none';

export interface AttachedPaper {
    /** Display name, e.g. "Smith 2020". */
    name: string;
    document: DocumentStatus;
}

/**
 * One status for a paper from those of its PDF, EPUB and snapshot files:
 * a single readable file is enough.
 */
export function combineDocumentStatuses(statuses: DocumentStatus[]): DocumentStatus {
    if (statuses.includes('readable')) return 'readable';
    if (statuses.includes('checking')) return 'checking';
    if (statuses.includes('scan')) return 'scan';
    if (statuses.includes('unreadable')) return 'unreadable';
    return 'none';
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const FIND_ANOTHER = 'Open another PDF, or type @ to add one.';

/** The "Choose a PDF" step of a task that works on attached PDFs. */
interface PdfSource {
    /** `ready`: a readable paper is attached; `checking`: its files are still being read. */
    state: 'ready' | 'checking' | 'missing';
    /** One sentence: what is attached, or how to add it. */
    text: string;
}

/** Papers count only once Beaver can read one of their files. */
export function pdfSource(papers: AttachedPaper[]): PdfSource {
    if (papers.length === 0) {
        return { state: 'missing', text: 'Open a PDF in Zotero, or type @ to add one.' };
    }
    const label = papers.length === 1 ? papers[0].name : plural(papers.length, 'paper');
    const many = papers.length > 1;
    const count = (status: DocumentStatus) => papers.filter((paper) => paper.document === status).length;
    const readable = count('readable');
    const checking = count('checking');
    if (readable > 0) {
        const skipped = papers.length - readable - checking;
        const note = skipped > 0 && checking === 0
            ? ` ${plural(skipped, 'paper')} without a readable PDF, EPUB or snapshot ${skipped === 1 ? 'is' : 'are'} skipped.`
            : '';
        return { state: 'ready', text: `${label} ${many ? 'are' : 'is'} attached.${note}` };
    }
    if (checking > 0) return { state: 'checking', text: `Checking ${label}…` };
    if (count('scan') > 0 && count('unreadable') === 0) {
        return {
            state: 'missing',
            text: `${label} ${many ? 'are scans' : 'is a scan'} with no text to highlight. ${FIND_ANOTHER}`,
        };
    }
    const noFile = count('none') === papers.length;
    return {
        state: 'missing',
        text: noFile
            ? `${label} ${many ? 'have' : 'has'} no PDF, EPUB or snapshot. ${FIND_ANOTHER}`
            : `Beaver can't read the text of ${label}. ${FIND_ANOTHER}`,
    };
}

/**
 * A setup card step's state. `done` shows a check, `active` (the step to act
 * on next) an accented number, `checking` a spinner; otherwise a plain number.
 * A card with a single step shows only the check and the spinner.
 */
export type StepStatus = 'done' | 'active' | 'checking' | 'pending';

export interface SetupStep {
    key: 'model' | 'source' | 'prompt';
    title: string;
    /** Under the title; the card adds the model link and the prompt examples. */
    text: string;
    status: StepStatus;
    /** Set on a required step, which holds Send until done: Send's tooltip meanwhile. */
    requiredHint?: string;
}

export interface SetupInput {
    definition: FeatureTaskDefinition;
    /** The papers the chat input carries, for a task that works on a PDF. */
    papers: AttachedPaper[];
    onBeaverModel: boolean;
    /** Whether the message has text besides its /command. */
    hasInstruction: boolean;
    /** The names of the collections the chat input carries. */
    collections?: string[];
    /** The names of the saved searches and views (Unfiled Items, ...) it carries. */
    views?: string[];
    /** The names of the research tables it carries, attached or open in their tab. */
    tables?: string[];
    /** How many papers it carries, for a task that works on attached papers. */
    paperCount?: number;
}

/** How a task's `collectionHint` names the collections and views attached. */
function attachedCollections(collections: string[], views: string[]): string {
    const count = collections.length + views.length;
    if (count > 1) return `the ${count} attached collections`;
    return collections.length === 1 ? `the “${collections[0]}” collection` : `“${views[0]}”`;
}

/** Papers settle what a task with an `itemsHint` works on from this many. */
const MIN_ATTACHED_PAPERS = 2;

/** How a task's `tableHint` names the tables it works on. */
function attachedTables(names: string[]): string {
    return names.length === 1 ? `the “${names[0]}” table` : `the ${names.length} attached tables`;
}

/**
 * The steps of a task's setup card: the Beaver model for a task that only
 * runs on it (starting a task selects it, so the step shows only after a
 * switch away), the PDF for a task that works on one, and what Beaver should
 * do for a task that asks. The first required step not yet done is `active`.
 *
 * What Beaver should do is optional, since the task can find it out itself.
 * What is attached settles it (a collection, then for a task that takes them
 * two or more papers, then a research table), and a single attached paper is
 * named as too few for such a task.
 */
export function setupSteps({
    definition, papers, onBeaverModel, hasInstruction, collections = [], views = [], tables = [], paperCount = 0,
}: SetupInput): SetupStep[] {
    const steps: SetupStep[] = [];
    if (definition.requiresBeaverModel && !onBeaverModel) {
        steps.push({
            key: 'model',
            title: 'Use the Beaver model',
            text: 'This task uses Beaver credits, not your own API key.',
            status: 'pending',
            requiredHint: 'Switch to the Beaver model',
        });
    }
    if (definition.attach === 'pdf') {
        const source = pdfSource(papers);
        steps.push({
            key: 'source',
            title: 'Choose a PDF',
            text: source.text,
            status: source.state === 'ready' ? 'done' : source.state === 'checking' ? 'checking' : 'pending',
            requiredHint: source.state === 'checking' ? 'Checking the PDF…' : 'Choose a PDF',
        });
    }
    const { prompt } = definition;
    if (prompt) {
        // What is attached settles what the task works on: a collection, else
        // papers, else a table.
        const onCollection = !!prompt.collectionHint && collections.length + views.length > 0;
        const onPapers = !onCollection && !!prompt.itemsHint && paperCount >= MIN_ATTACHED_PAPERS;
        const onTable = !onCollection && !onPapers && !!prompt.tableHint && tables.length > 0;
        const settled = onCollection || onPapers || onTable;
        // One attached paper is too few for a task that works on several: say
        // why it is not what the task works on.
        const onePaper = !settled && !!prompt.onePaperHint && paperCount === 1;
        steps.push({
            key: 'prompt',
            title: prompt.heading,
            text: onCollection
                ? prompt.collectionHint!.replace('{collection}', attachedCollections(collections, views))
                : onPapers
                    ? prompt.itemsHint!.replace('{papers}', `the ${paperCount} attached papers`)
                    : onTable
                        ? prompt.tableHint!.replace('{table}', attachedTables(tables))
                        : onePaper
                            ? prompt.onePaperHint!
                            : prompt.hint,
            status: hasInstruction || settled ? 'done' : 'pending',
        });
    }
    const next = steps.find((step) => step.requiredHint && step.status === 'pending');
    if (next) next.status = 'active';
    return steps;
}

/** Send's tooltip from the first required step not yet done; null when the message can be sent. */
export function sendHoldHint(steps: SetupStep[]): string | null {
    return steps.find((step) => step.requiredHint && step.status !== 'done')?.requiredHint ?? null;
}

/**
 * How an earning answer ended, for its reward card: `stopped` when the user
 * stopped it, `unfinished` when it failed or was cut off (a lost connection or
 * a server restart is stored as canceled too), null when it finished.
 */
export function rewardRunOutcome(run: AgentRun | undefined): 'stopped' | 'unfinished' | null {
    if (!run || isRunFinished(run)) return null;
    return run.status === 'canceled' && !isInterruptedRun(run) ? 'stopped' : 'unfinished';
}

/** The highlights a finished answer added, in page order. */
export function createdHighlights(
    actions: ReadonlyArray<Pick<AgentAction, 'action_type' | 'status' | 'result_data'>>,
): { library_id: number; zotero_key: string }[] {
    const highlights: { library_id: number; zotero_key: string; page: number }[] = [];
    for (const { action_type, status, result_data } of actions) {
        if (action_type !== 'create_highlight_annotations' || status !== 'applied') continue;
        for (const created of Array.isArray(result_data?.created) ? result_data.created : []) {
            if (typeof created?.library_id !== 'number' || typeof created?.zotero_key !== 'string') continue;
            const page = typeof created.page_idx === 'number' ? created.page_idx : Number.MAX_SAFE_INTEGER;
            highlights.push({ library_id: created.library_id, zotero_key: created.zotero_key, page });
        }
    }
    return highlights
        .sort((a, b) => a.page - b.page)
        .map(({ library_id, zotero_key }) => ({ library_id, zotero_key }));
}

/**
 * Whether the account has a task this client knows and has not earned yet.
 * `status` is null for an account that cannot earn credits.
 */
export function hasOpenFeatureTasks(status: FeatureCreditsStatus | null | undefined): boolean {
    return !!status?.tasks?.some((task) => !task.completed_at && !!getFeatureCreditTask(task.key));
}

type AddPapers = NonNullable<FeatureTaskDefinition['completion']['addPapers']>;

/**
 * The reward card's offer to add more papers to a table the answer made with
 * the `rows` papers the task caps a first table at: its sentence and whether
 * its link puts the request in the chat input or opens Plan & Usage. Null once
 * the table has another number of papers (the rest were added, or papers
 * removed) or cannot be read (`liveRows` null).
 */
export function addPapersOffer(
    addPapers: AddPapers,
    liveRows: number | null,
    noCredits: boolean,
): { text: string; action: 'compose' | 'credits'; label: string } | null {
    if (liveRows !== addPapers.rows) return null;
    const sentence = noCredits ? addPapers.noCredits : addPapers.text;
    return {
        text: sentence.replace('{count}', String(liveRows)),
        action: noCredits ? 'credits' : 'compose',
        label: noCredits ? 'Get credits' : addPapers.label,
    };
}

/**
 * The chat input once a request is put in it: the request alone in an empty
 * input, else on its own line after what the user already wrote, which stays
 * as typed. An input already ending in the request stays as it is.
 */
export function withRequest(content: string, request: string): string {
    if (!content.trim()) return request;
    if (content.trimEnd().endsWith(request)) return content;
    return content.endsWith('\n') ? `${content}${request}` : `${content}\n${request}`;
}
