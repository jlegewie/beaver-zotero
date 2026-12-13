import { isStoredAction } from '@beaver/agent-core/types/actions';
import { describe, expect, it } from 'vitest';
import {
    addPapersOffer,
    combineDocumentStatuses,
    createdHighlights,
    pdfSource,
    rewardRunOutcome,
    sendHoldHint,
    setupSteps,
    type AttachedPaper,
    type DocumentStatus,
    type SetupInput,
    withRequest,
} from '../../../react/utils/featureCredits';
import { FEATURE_CREDIT_TASKS, examplesForLibrary, getFeatureCreditTask } from '../../../react/constants/featureCreditTasks';
import { ALL_BUILTIN_ACTIONS } from '../../../react/types/builtinActions';
import { DEFAULT_HOME_ACTION_IDS } from '../../../react/utils/homeActions';

const papers = (...names: string[]): AttachedPaper[] => names.map((name) => ({ name, document: 'readable' }));
const withFiles = (...documents: DocumentStatus[]): AttachedPaper[] =>
    documents.map((document, index) => ({ name: `Paper ${index + 1}`, document }));

describe('setup card: the PDF to annotate', () => {
    it('asks for a PDF as the missing input', () => {
        expect(pdfSource([])).toEqual({
            state: 'missing',
            text: 'Open a PDF in Zotero, or type @ to add one.',
        });
    });

    it('names the attached PDF once it is readable', () => {
        expect(pdfSource(papers('Smith 2020'))).toEqual({ state: 'ready', text: 'Smith 2020 is attached.' });
        expect(pdfSource(papers('A', 'B', 'C'))).toEqual({ state: 'ready', text: '3 papers are attached.' });
    });

    it('checks the attached paper has a readable file before taking it', () => {
        expect(pdfSource(withFiles('checking'))).toEqual({ state: 'checking', text: 'Checking Paper 1…' });
        expect(pdfSource(withFiles('none'))).toEqual({
            state: 'missing',
            text: 'Paper 1 has no PDF, EPUB or snapshot. Open another PDF, or type @ to add one.',
        });
        expect(pdfSource(withFiles('unreadable')).text)
            .toBe("Beaver can't read the text of Paper 1. Open another PDF, or type @ to add one.");
    });

    it('is ready once one attached paper is readable, and says how many are skipped', () => {
        expect(pdfSource(withFiles('readable', 'checking'))).toEqual({ state: 'ready', text: '2 papers are attached.' });
        expect(pdfSource(withFiles('readable', 'none', 'unreadable')).text)
            .toBe('3 papers are attached. 2 papers without a readable PDF, EPUB or snapshot are skipped.');
    });

    it('rates a paper by its best file', () => {
        expect(combineDocumentStatuses([])).toBe('none');
        expect(combineDocumentStatuses(['none', 'unreadable', 'readable'])).toBe('readable');
        expect(combineDocumentStatuses(['unreadable', 'checking'])).toBe('checking');
        expect(combineDocumentStatuses(['none', 'unreadable'])).toBe('unreadable');
        expect(combineDocumentStatuses(['scan', 'unreadable'])).toBe('scan');
        expect(combineDocumentStatuses(['scan', 'readable'])).toBe('readable');
    });

    it('does not take a scan, which Beaver can read but not highlight', () => {
        expect(pdfSource(withFiles('scan'))).toEqual({
            state: 'missing',
            text: "Paper 1 is a scan, so Beaver can't highlight it. Open another PDF, or type @ to add one.",
        });
        expect(pdfSource(withFiles('scan', 'scan')).text).toContain("2 papers are scans, so Beaver can't highlight them");
        expect(pdfSource(withFiles('readable', 'scan')).text)
            .toBe('2 papers are attached. 1 paper without a readable PDF, EPUB or snapshot is skipped.');
    });
});

describe('setup card steps and Send', () => {
    const steps = (key: string, input: Partial<Omit<SetupInput, 'definition'>> = {}) => setupSteps({
        definition: getFeatureCreditTask(key)!,
        papers: [],
        onBeaverModel: true,
        hasInstruction: false,
        ...input,
    });
    const summary = (key: string, input?: Partial<Omit<SetupInput, 'definition'>>) =>
        steps(key, input).map(({ key: step, status, requiredHint }) => `${step}:${status}${requiredHint ? '' : ':optional'}`);
    const holding = (key: string, input?: Partial<Omit<SetupInput, 'definition'>>) => sendHoldHint(steps(key, input));

    it('asks only for a PDF before an annotation can be sent: color-coding needs no instruction', () => {
        expect(summary('annotate')).toEqual(['source:active']);
        expect(holding('annotate')).toBe('Choose a PDF');
        expect(holding('annotate', { hasInstruction: true })).toBe('Choose a PDF');
        expect(summary('annotate', { papers: papers('A') })).toEqual(['source:done']);
        expect(holding('annotate', { papers: papers('A') })).toBeNull();
        expect(holding('annotate', { papers: papers('A'), hasInstruction: true })).toBeNull();
    });

    it('holds Send while the attached PDF is still being checked', () => {
        expect(summary('annotate', { papers: withFiles('checking'), hasInstruction: true })).toEqual(['source:checking']);
        expect(holding('annotate', { papers: withFiles('checking'), hasInstruction: true })).toBe('Checking the PDF…');
        expect(holding('annotate', { papers: withFiles('unreadable'), hasInstruction: true })).toBe('Choose a PDF');
    });

    it('lets a task that starts from a topic go without one: Beaver suggests topics', () => {
        for (const key of ['start_project', 'research_table', 'literature_review']) {
            expect(summary(key)).toEqual(['prompt:pending:optional']);
            expect(holding(key)).toBeNull();
            expect(summary(key, { hasInstruction: true })).toEqual(['prompt:done:optional']);
        }
        for (const key of ['start_project', 'research_table', 'literature_review']) {
            expect(steps(key)[0].text).toMatch(/send as is .*topics from your library/);
        }
    });

    it('works on an attached collection for a table or review, and says so instead of asking for a topic', () => {
        const [table] = steps('research_table', { collections: ['School choice'] });
        expect(table).toMatchObject({
            status: 'done',
            text: 'Beaver compares the papers in the “School choice” collection. Say what to ask of each, or send as is.',
        });
        const [review] = steps('literature_review', { collections: ['A', 'B'] });
        expect(review.text).toBe('Beaver reviews the papers in the 2 attached collections. Add a purpose or length, or send as is.');
        // A view such as Unfiled Items stands where a collection would.
        expect(steps('literature_review', { views: ['Unfiled Items'] })[0].text)
            .toBe('Beaver reviews the papers in “Unfiled Items”. Add a purpose or length, or send as is.');
        // Finding papers searches for what the collection is missing.
        expect(steps('start_project', { collections: ['Thesis'] })[0]).toMatchObject({
            status: 'done',
            text: 'Beaver looks for papers missing from the “Thesis” collection. To search for something else, type a topic.',
        });
        // Organizing does not work on a collection: its step reads as before.
        expect(steps('organize', { collections: ['A'] })[0]).toEqual(steps('organize')[0]);
    });

    it('works on two or more attached papers for a table or review, unless a collection is attached', () => {
        expect(steps('research_table', { paperCount: 4 })[0]).toMatchObject({
            status: 'done',
            text: 'Beaver compares the 4 attached papers. Say what to ask of each, or send as is.',
        });
        expect(steps('literature_review', { paperCount: 2, tables: ['A'] })[0].text)
            .toBe('Beaver reviews the 2 attached papers. Add a purpose or length, or send as is.');
        // A collection comes first.
        expect(steps('research_table', { paperCount: 3, collections: ['Thesis'] })[0].text).toContain('the “Thesis” collection');
        // Finding papers and organizing do not work on attached papers.
        for (const key of ['start_project', 'organize']) {
            expect(steps(key, { paperCount: 3 })[0]).toEqual(steps(key)[0]);
        }
    });

    it('says one attached paper is too few for a table or review, and still takes a topic', () => {
        expect(steps('research_table', { paperCount: 1 })[0]).toMatchObject({
            status: 'pending',
            text: 'One paper isn’t enough to compare. Type @ to add more papers or a collection, or type a topic.',
        });
        expect(steps('literature_review', { paperCount: 1 })[0].text)
            .toBe('One paper isn’t enough for a review. Type @ to add more papers or a collection, or type a topic.');
        // A collection settles it.
        expect(steps('literature_review', { paperCount: 1, collections: ['Thesis'] })[0].text).toContain('the “Thesis” collection');
        // A topic still settles it.
        expect(steps('research_table', { paperCount: 1, hasInstruction: true })[0].status).toBe('done');
        // Tasks that do not work on attached papers say nothing about one.
        for (const key of ['start_project', 'organize']) {
            expect(steps(key, { paperCount: 1 })[0]).toEqual(steps(key)[0]);
        }
    });

    it('reviews the papers of an attached or open table, unless a collection is attached', () => {
        const [review] = steps('literature_review', { tables: ['Education & Inequality'] });
        expect(review).toMatchObject({
            status: 'done',
            text: 'Beaver reviews the papers in the “Education & Inequality” table. Add a purpose or length, or send as is.',
        });
        expect(steps('literature_review', { tables: ['A', 'B'] })[0].text).toContain('the 2 attached tables');
        expect(steps('literature_review', { tables: ['A'], collections: ['Thesis'] })[0].text)
            .toContain('the “Thesis” collection');
        // Finding papers looks for what belongs in the table.
        expect(steps('start_project', { tables: ['A'] })[0]).toMatchObject({
            status: 'done',
            text: 'Beaver looks for papers that belong in the “A” table. To search for something else, type a topic.',
        });
        // A table does not settle what another task works on.
        for (const key of ['research_table', 'organize']) {
            expect(steps(key, { tables: ['A'] })[0]).toEqual(steps(key)[0]);
        }
    });

    it('requires the Beaver model only for a table, first', () => {
        expect(summary('research_table', { onBeaverModel: false })).toEqual(['model:active', 'prompt:pending:optional']);
        expect(holding('research_table', { onBeaverModel: false, hasInstruction: true })).toBe('Switch to the Beaver model');
        for (const key of ['annotate', 'start_project', 'literature_review', 'organize']) {
            expect(summary(key, { onBeaverModel: false })).not.toContain('model:active');
        }
    });

    it('lets organizing go without an instruction', () => {
        expect(summary('organize')).toEqual(['prompt:pending:optional']);
        expect(holding('organize')).toBeNull();
        expect(summary('organize', { hasInstruction: true })).toEqual(['prompt:done:optional']);
    });
});

describe('task registry', () => {
    it('has the five tasks in the order of their home screen buttons, each with the action the server checks for', () => {
        const taught = new Set(FEATURE_CREDIT_TASKS.map((task) => task.actionId));
        expect(FEATURE_CREDIT_TASKS.map((task) => task.actionId)).toEqual(DEFAULT_HOME_ACTION_IDS.filter((id) => taught.has(id)));
        expect(FEATURE_CREDIT_TASKS.map((task) => [task.key, task.actionId])).toEqual([
            // The key predates Find papers, which took the task's place.
            ['start_project', 'builtin-find-papers'],
            ['literature_review', 'builtin-collection-literature-review'],
            ['research_table', 'builtin-research-table'],
            ['annotate', 'builtin-color-code'],
            ['organize', 'builtin-tidy-up'],
        ]);
        expect(getFeatureCreditTask('note')).toBeUndefined();
        expect(getFeatureCreditTask('unknown')).toBeUndefined();
    });

    it('teaches each task with a built-in action that exists, and names it as the action and its button', () => {
        const builtinIds = new Set(ALL_BUILTIN_ACTIONS.map((action) => action.id));
        for (const task of FEATURE_CREDIT_TASKS) expect(builtinIds.has(task.actionId)).toBe(true);
        expect(FEATURE_CREDIT_TASKS.map((task) => [task.title, task.label])).toEqual([
            ['Find papers', 'Find papers'],
            ['Write a literature review', 'Literature review'],
            ['Compare papers in a table', 'Compare papers'],
            ['Annotate with colors', 'Annotate'],
            ['Organize my library', 'Organize'],
        ]);
    });

    it('points to the export of the literature review note, with the notes docs as fallback', () => {
        const review = getFeatureCreditTask('literature_review')!;
        expect(review.completion.noteTip).toContain('Word, PDF or LaTeX');
        expect(review.completion.docsUrl).toBe('https://www.beaverapp.ai/docs/notes');
    });

    it('says how to run each action again, from its button or the / menu', () => {
        for (const task of FEATURE_CREDIT_TASKS) {
            expect(task.completion.reuse).toContain('{action}');
            // The tip leaves the home screen to the reuse sentence.
            expect(task.completion.tip).not.toMatch(/home screen/);
        }
    });

    it('points to the table a table task made', () => {
        expect(getFeatureCreditTask('research_table')!.completion.tableTip).toEqual({
            text: 'Click a cell to see the quote behind it.',
            label: 'Open the table',
        });
    });

    it('fits the organize examples to how the library is organized', () => {
        const organize = getFeatureCreditTask('organize')!;
        const texts = (shape: Parameters<typeof examplesForLibrary>[1]) => examplesForLibrary(organize, shape).map((e) => e.text);
        expect(texts({ collectionCount: 0, usesTags: false })).toEqual(['Fill in missing abstracts and DOIs']);
        expect(texts({ collectionCount: 3, usesTags: true })).toHaveLength(3);
        expect(texts(null)).toEqual(['Fill in missing abstracts and DOIs']);
    });
});

describe('completion starter actions', () => {
    it('offers a starter annotation action that stores as a valid action', () => {
        const starter = getFeatureCreditTask('annotate')!.completion.customAction!;
        expect(isStoredAction({ id: 'custom-x', ...starter.template })).toBe(true);
        expect(starter.template.category).toBe('annotate');
    });
});

describe('setup card examples', () => {
    it('offers no examples for tasks that ask for a topic: the topic goes in the chat input', () => {
        for (const key of ['start_project', 'literature_review', 'research_table']) {
            expect(examplesForLibrary(getFeatureCreditTask(key)!, { collectionCount: 5, usesTags: true })).toEqual([]);
        }
    });
});

describe('what a finished task added', () => {
    const applied = (action_type: string, result_data: Record<string, unknown>) =>
        ({ action_type, status: 'applied', result_data }) as any;

    it('tells a run the user stopped from one that failed or was cut off', () => {
        const run = (status: string, reason_code?: string) => ({ status, ...(reason_code ? { error: { reason_code } } : {}) }) as any;
        expect(rewardRunOutcome(run('completed'))).toBeNull();
        expect(rewardRunOutcome(run('parked'))).toBeNull();
        expect(rewardRunOutcome(run('canceled', 'client_cancel'))).toBe('stopped');
        expect(rewardRunOutcome(run('canceled'))).toBe('stopped');
        expect(rewardRunOutcome(run('canceled', 'server_shutdown'))).toBe('unfinished');
        expect(rewardRunOutcome(run('canceled', 'connection_lost'))).toBe('unfinished');
        expect(rewardRunOutcome(run('error'))).toBe('unfinished');
    });

    it('lists the highlights an answer added in page order', () => {
        const batch = (created: unknown[]) => applied('create_highlight_annotations', { created });
        expect(createdHighlights([
            batch([{ library_id: 1, zotero_key: 'PAGE0009', page_idx: 8 }, { library_id: 1, zotero_key: 'NOPAGE00' }]),
            batch([{ library_id: 1, zotero_key: 'PAGE0003', page_idx: 2 }]),
            applied('edit_annotations', { created: [{ library_id: 1, zotero_key: 'EDITED00', page_idx: 0 }] }),
        ])).toEqual([
            { library_id: 1, zotero_key: 'PAGE0003' },
            { library_id: 1, zotero_key: 'PAGE0009' },
            { library_id: 1, zotero_key: 'NOPAGE00' },
        ]);
    });
});

describe('a first table capped by its task', () => {
    const addPapers = getFeatureCreditTask('research_table')!.completion.addPapers!;

    it('caps the first table at the backend scope note limit', () => {
        expect(addPapers.rows).toBe(12);
    });

    it('offers to add the rest while the table has the capped papers', () => {
        expect(addPapersOffer(addPapers, 12, false)).toEqual({
            text: 'This first table compares 12 papers so it finishes quickly. Beaver can add the rest and fill them, and shows the cost first.',
            action: 'compose',
            label: 'Add more papers',
        });
    });

    it('sends a user without credits to get some instead', () => {
        expect(addPapersOffer(addPapers, 12, true)).toEqual({
            text: 'This first table compares 12 papers so it finishes quickly. Filling more papers uses credits, and you have none left.',
            action: 'credits',
            label: 'Get credits',
        });
    });

    it('offers nothing once the table has another number of papers, or cannot be read', () => {
        expect(addPapersOffer(addPapers, 40, false)).toBeNull();
        expect(addPapersOffer(addPapers, 11, false)).toBeNull();
        expect(addPapersOffer(addPapers, null, false)).toBeNull();
    });

    it('puts the request in the chat input without dropping what the user wrote', () => {
        const request = addPapers.prompt;
        expect(withRequest('', request)).toBe(request);
        expect(withRequest('  ', request)).toBe(request);
        expect(withRequest('Also add a column on sample size.', request)).toBe(`Also add a column on sample size.\n${request}`);
        expect(withRequest('```\ncode\n```\n', request)).toBe(`\`\`\`\ncode\n\`\`\`\n${request}`);
        expect(withRequest(`${request} `, request)).toBe(`${request} `);
    });
});
