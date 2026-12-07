/**
 * Feature-credit tasks this client knows how to present.
 *
 * The server owns the task list, the amounts and whether a task is done
 * (`profile.feature_credits`); this registry only supplies the words and the
 * action each task teaches. Keys the server sends that are not listed here
 * are not shown, so the server can add a task before the client supports it.
 */

import type { Action } from '@beaver/agent-core/types/actions';
import { ALL_BUILTIN_ACTIONS } from '../types/builtinActions';

/** How the user organizes the library, used to pick fitting examples. */
export interface LibraryShape {
    /** Collections across the searchable libraries. */
    collectionCount: number;
    /** Whether any item in a searchable library has a manual tag. */
    usesTags: boolean;
}

/**
 * Stands for the topic in an example, so the example fits any library. It is
 * selected when the example is picked, so typing replaces it, and Send waits
 * until the user does.
 */
export const TOPIC_PLACEHOLDER = '[your topic]';

export interface FeatureTaskExample {
    /**
     * Put after the /command when picked; the user reviews it before sending.
     * A topic is written as `TOPIC_PLACEHOLDER`.
     */
    text: string;
    /** Shown only when this returns true for the user's library. */
    when?: (shape: LibraryShape) => boolean;
}

/**
 * The setup card's "what should Beaver do" step. It is optional: Send waits
 * only while a picked example still holds `TOPIC_PLACEHOLDER`.
 */
export interface FeatureTaskPrompt {
    heading: string;
    /** Under the heading, above the examples. */
    hint: string;
    /**
     * Set on a task that works on an attached collection's papers: shown
     * instead of `hint` and the examples while one is attached. `{collection}`
     * stands for what is attached.
     */
    collectionHint?: string;
    /**
     * Set on a task that works on attached papers: shown instead of `hint` and
     * the examples while two or more are attached and no collection is.
     * `{papers}` stands for them.
     */
    itemsHint?: string;
    /**
     * Set on a task with an `itemsHint`: shown instead of `hint` while a
     * single paper is attached, or none is and a single one is selected, which
     * is not enough for the task to work on. `{paper}` stands for it ("The
     * selected paper").
     */
    onePaperHint?: string;
    /**
     * Set on a task that works on a research table's papers: shown instead of
     * `hint` and the examples while a table is attached or open in its tab,
     * and no collection is attached. `{table}` stands for the table.
     */
    tableHint?: string;
}

export interface FeatureTaskDefinition {
    key: string;
    /** The action's title ("Compare papers in a table"), for the setup card. */
    title: string;
    /** The action's home screen button label ("Compare papers"). */
    label: string;
    /** The built-in action the setup card stages. */
    actionId: string;
    /**
     * `pdf`: the task works on an attached PDF, which the card asks for.
     * `none`: Beaver finds what to work on in the library. Whatever the chat
     * input carries is still sent, but the card does not ask for it.
     */
    attach: 'pdf' | 'none';
    /** The task does not run on the user's own API key. */
    requiresBeaverModel?: boolean;
    /**
     * The task works on papers already in the library, so it cannot start in a
     * small one (see `featureTaskUnavailableAtom`).
     */
    needsPapers?: boolean;
    /**
     * The setup card's "what should Beaver do" step. Without it the action
     * runs as is, and the card asks only for what it works on.
     */
    prompt?: FeatureTaskPrompt;
    examples: FeatureTaskExample[];
    /** Added after the reward line under the steps. */
    footnote?: string;
    /** The card shown once the task is earned. */
    completion: {
        /** One sentence on what to do with the answer, or what else the skill can do. */
        tip: string;
        /**
         * One sentence on how to run the action again. `{action}` stands for
         * how to start it: its home screen button, or the / menu when the
         * button is not on the user's home screen.
         */
        reuse: string;
        docsUrl: string;
        /**
         * Shown instead of the tip and the docs link once the note the run
         * wrote is in the library, followed by the export icon of the note's
         * card above.
         */
        noteTip?: string;
        /**
         * Shown instead of the tip and the docs link when the run made a
         * table: one sentence, then a link that opens the table.
         */
        tableTip?: { text: string; label: string };
        /**
         * A starter action of the user's own, offered instead of the docs
         * link: clicking saves it as a custom action and opens it for editing.
         * The tip runs on into its label, which ends the sentence.
         */
        customAction?: {
            label: string;
            template: Pick<Action, 'title' | 'description' | 'text' | 'argumentHint' | 'targets' | 'category'>;
        };
    };
}

const DOCS_BASE_URL = 'https://www.beaverapp.ai/docs';

type TaskWords = Omit<FeatureTaskDefinition, 'title' | 'label'>;

/**
 * The tasks, in the order of their home screen buttons. Each task is named by
 * its action (see `withActionNames`).
 */
const TASKS: TaskWords[] = [
    {
        // The key predates the action: the task once created a project
        // collection. Grant keys are persisted, so the key stays.
        key: 'start_project',
        actionId: 'builtin-find-papers',
        attach: 'none',
        prompt: {
            heading: 'What should Beaver search for?',
            hint: 'Type a topic or research question, or send as is and Beaver suggests topics from your library. Examples:',
            collectionHint: 'Beaver searches for papers missing from {collection}. Name a topic to search for something else instead.',
        },
        examples: [
            { text: `Key papers on ${TOPIC_PLACEHOLDER}` },
            { text: `Recent studies and reports on ${TOPIC_PLACEHOLDER}` },
        ],
        completion: {
            tip: 'Import the papers you want from the sources under the answer.',
            reuse: 'Next time, {action}, or select a collection first to find what it is missing.',
            docsUrl: `${DOCS_BASE_URL}/find-sources`,
        },
    },
    {
        key: 'literature_review',
        actionId: 'builtin-collection-literature-review',
        attach: 'none',
        prompt: {
            heading: 'What should the review cover?',
            hint: 'Type a topic, and a purpose or length if you like, or send as is and Beaver suggests topics from your library. Examples:',
            collectionHint: 'Beaver reviews the papers in {collection}. Add a purpose or length if you like, or send as is.',
            itemsHint: 'Beaver reviews {papers}. Add a purpose or length if you like, or send as is.',
            onePaperHint: '{paper} alone is not enough for a review. Type @ to add more papers or a collection, or type a topic. Examples:',
            tableHint: 'Beaver reviews the papers in {table}. Add a purpose or length if you like, or send as is.',
        },
        examples: [
            { text: `Background on ${TOPIC_PLACEHOLDER} for a grant proposal` },
            { text: `An outline of the research on ${TOPIC_PLACEHOLDER}` },
        ],
        completion: {
            tip: 'Click a citation to open the passage it cites.',
            reuse: 'Next time, select papers or a collection and {action}.',
            noteTip: 'Your literature review is stored as a note in Zotero. Export it as Word, PDF or LaTeX using',
            docsUrl: `${DOCS_BASE_URL}/notes`,
        },
    },
    {
        key: 'research_table',
        actionId: 'builtin-research-table',
        attach: 'none',
        needsPapers: true,
        requiresBeaverModel: true,
        prompt: {
            heading: 'What should the table compare?',
            hint: 'Type a topic and what to ask of each paper, or send as is and Beaver suggests topics from your library. Examples:',
            collectionHint: 'Beaver compares the papers in {collection}. Say what to ask of each, or send as is.',
            itemsHint: 'Beaver compares {papers}. Say what to ask of each, or send as is.',
            onePaperHint: '{paper} alone is not enough to compare. Type @ to add more papers or a collection, or type a topic and what to ask of each. Examples:',
        },
        examples: [
            { text: `Papers on ${TOPIC_PLACEHOLDER}: method, sample, and main finding` },
            { text: `Papers on ${TOPIC_PLACEHOLDER}: how each defines and measures its key concept` },
        ],
        completion: {
            tip: 'Click a citation to open the passage it cites.',
            reuse: 'Next time, select papers or a collection and {action}.',
            tableTip: { text: 'Click a cell in the table to see the quote behind it.', label: 'Open the table' },
            docsUrl: `${DOCS_BASE_URL}/research-tables`,
        },
    },
    {
        key: 'annotate',
        actionId: 'builtin-color-code',
        attach: 'pdf',
        needsPapers: true,
        examples: [],
        completion: {
            tip: 'For your own colors and categories,',
            reuse: 'To annotate another PDF, open it and {action}.',
            customAction: {
                label: 'create a custom action',
                template: {
                    title: 'My annotations',
                    description: 'Highlight a paper the way I like it.',
                    text: 'Highlight this document with my color scheme:\n- Yellow: the research question or central argument\n- Green: data and methods\n- Blue: main results\n- Purple: limitations and open questions\n\nHighlight only high-signal passages, and start each highlight\'s comment with its category.\n\nWhen finished, state the legend, then 1-2 sentences per color (🟨, 🟩, 🟦, 🟪) linking its most important highlights.',
                    argumentHint: 'Optional: what to focus on',
                    targets: ['attachment'],
                    category: 'annotate',
                },
            },
            docsUrl: `${DOCS_BASE_URL}/annotations`,
        },
    },
    {
        key: 'organize',
        actionId: 'builtin-tidy-up',
        attach: 'none',
        needsPapers: true,
        prompt: {
            heading: 'What should Beaver organize?',
            hint: 'Beaver looks over your whole library. Name a focus, or send as is. Examples:',
        },
        examples: [
            { text: 'File my unfiled papers into my collections', when: (shape) => shape.collectionCount >= 2 },
            { text: 'Tag my untagged papers', when: (shape) => shape.usesTags },
            { text: 'Fill in missing abstracts and DOIs' },
        ],
        footnote: 'You approve a large clean-up before it runs, and can undo every change.',
        completion: {
            tip: 'Beaver can also merge duplicates, split a big collection into sub-collections, and fill in missing metadata.',
            reuse: 'To tidy up again, {action}.',
            docsUrl: `${DOCS_BASE_URL}/library-management`,
        },
    },
];

/** A task named as its built-in action is: its title, and its home screen button's label. */
function withActionNames(task: TaskWords): FeatureTaskDefinition {
    const action = ALL_BUILTIN_ACTIONS.find((builtin) => builtin.id === task.actionId);
    const title = action?.title ?? task.key;
    return { ...task, title, label: action?.shortTitle ?? title };
}

export const FEATURE_CREDIT_TASKS: FeatureTaskDefinition[] = TASKS.map(withActionNames);

const TASKS_BY_KEY = new Map(FEATURE_CREDIT_TASKS.map((task) => [task.key, task]));

/** The client's definition of a task, or undefined for a key it does not know. */
export function getFeatureCreditTask(key: string): FeatureTaskDefinition | undefined {
    return TASKS_BY_KEY.get(key);
}

/**
 * The examples that fit the user's library: only those without a library
 * condition while its shape is unknown.
 */
export function examplesForLibrary(task: FeatureTaskDefinition, shape: LibraryShape | null): FeatureTaskExample[] {
    return task.examples.filter((example) => !example.when || (!!shape && example.when(shape)));
}
