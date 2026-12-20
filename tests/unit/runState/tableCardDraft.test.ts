import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
    WSTableCardRequest,
    WSTableCardResponse,
    WSTableCreateCardRequest,
    WSTableFillCardRequest,
} from '@beaver/agent-core/protocol/tableCardProtocol';
import { isCreateCard, isFillCard } from '@beaver/agent-core/protocol/tableCardProtocol';
import {
    cardDestination,
    cardRowCount,
    setSourceItemIds,
    stepCount,
    addColumn,
    addItems,
    addLibrarySource,
    addScreening,
    cardTotals,
    draftCost,
    fillScopeLine,
    tableFillCardResponse,
    fillCardTrialRows,
    createCardTrialRows,
    CREATE_TRIAL_MIN_ROWS,
    columnProblem,
    costBreakdown,
    costNotice,
    costReceipt,
    createChoice,
    createRunOption,
    createBlocker,
    createBlockerReason,
    destinationLine,
    draftOptions,
    initialTableCardDraft,
    insertOptions,
    itemsSource,
    mergeLine,
    currentPreview,
    draftSourceEntries,
    draftSourcesKey,
    setDraftPreview,
    singlePaperHint,
    nextStep,
    overCapMessage,
    overCapSources,
    pasteIntoOption,
    previousStep,
    removeColumn,
    removeItem,
    removeScreening,
    removeSource,
    setFillNow,
    setInstructions,
    setSourceResolved,
    stepSummary,
    tableCardDecline,
    tableCardResponse,
    tableCardSteps,
    undoRemoveItem,
    updateColumn,
} from '@beaver/agent-core/run-state/tableCardDraft';

const FIXTURES = join(__dirname, '../../fixtures/artifacts/table-cards');

interface CardFixture {
    description: string;
    request: WSTableCreateCardRequest;
    reply?: WSTableCardResponse;
}

function fixture(name: string): CardFixture {
    return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
}

function fillFixture(name: string): { request: WSTableFillCardRequest; reply?: WSTableCardResponse } {
    return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
}

const resolved = (count: number, total = count, extra = {}) => ({
    count,
    total,
    truncated: total > count,
    without_pdf: 0,
    sample: [],
    ...extra,
});

describe('table card draft', () => {
    it('reads every shared fixture', () => {
        for (const file of readdirSync(FIXTURES)) {
            const { request } = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as { request: WSTableCardRequest };
            // Every card is one the client shows: a create card or a fill card.
            expect(isCreateCard(request) || isFillCard(request), file).toBe(true);
            const draft = initialTableCardDraft(request);
            expect(draft.sources).toHaveLength(request.sources.length);
            expect(draft.columns).toHaveLength(request.columns.length);
        }
    });

    it('sends the proposal unchanged with a single Create while cost is null', () => {
        const { request, reply } = fixture('create-items');
        const uncosted = { ...request, cost: null };
        const draft = initialTableCardDraft(uncosted);
        expect(createRunOption(draft, uncosted)).toBeNull();
        expect(createChoice(draft, uncosted)).toBe('create');
        expect(createBlocker(draft, uncosted)).toBeNull();
        const response = tableCardResponse(draft, uncosted, 'create');
        expect(response).toMatchObject({
            card_id: reply!.card_id,
            approved: true,
            choice: 'create',
            title: reply!.title,
            sources: [{ type: 'items', ids: request.sources[0].ids }],
            criteria: [],
        });
        expect(response.columns).toEqual(reply!.columns);
    });

    it('replies as the backend fixture does, with no estimate', () => {
        const { request, reply } = fixture('create-items');
        const draft = initialTableCardDraft(request);
        const response = tableCardResponse(draft, request, 'create');
        expect(response).not.toHaveProperty('estimate_id');
        expect(response.choice).toBe(reply!.choice);
    });

    it('creates and fills only the trial, or only the first rows, when the backend offers them', () => {
        const { request, reply } = fixture('create-trial');
        const draft = initialTableCardDraft(request);
        expect(createCardTrialRows(request, request.cost)).toBe(5);
        expect(tableCardResponse(draft, request, 'create_and_run', request.cost, { trial: true })).toEqual(reply);
        const limited = tableCardResponse(draft, request, 'create_and_run', request.cost, { limit: 12 });
        expect(limited).toMatchObject({ choice: 'create_and_run', limit: 12 });
        expect(limited).not.toHaveProperty('trial');
        // Creating alone starts no fill, so it names no part of one.
        expect(tableCardResponse(draft, request, 'create', request.cost, { limit: 12 })).not.toHaveProperty('limit');
        // An older backend offers neither: the approval fills everything it approves.
        const older = { ...request, trial_rows: null, accepts_limit: null };
        expect(createCardTrialRows(older, request.cost)).toBeNull();
        expect(tableCardResponse(draft, older, 'create_and_run', request.cost, { trial: true, limit: 12 })).not.toHaveProperty('trial');
        expect(tableCardResponse(draft, older, 'create_and_run', request.cost, { limit: 12 })).not.toHaveProperty('limit');
        // A fill too small for a trial to help.
        expect(createCardTrialRows(request, { ...request.cost!, rows: CREATE_TRIAL_MIN_ROWS - 1 })).toBeNull();
        expect(createCardTrialRows(request, null)).toBeNull();
    });

    it('offers the run as a ticked checkbox named for what runs once the card carries a cost', () => {
        const { request } = fixture('create-items');
        const costed = { ...request, cost: { rows: 2, documents: 2, title_abstract: 0, no_input: 0, credits: 0.4 } };
        const draft = initialTableCardDraft(costed);
        expect(draft.fillNow).toBe(true);
        expect(createRunOption(draft, costed)).toBe('Fill the table now');
        expect(createChoice(draft, costed)).toBe('create_and_run');
        // Unticked, Create table only creates.
        expect(createChoice(setFillNow(draft, false), costed)).toBe('create');
        const screening = { ...draft, criteria: ['Adults only'] };
        expect(createRunOption(screening, costed)).toBe('Screen and fill now');
        expect(createRunOption({ ...screening, columns: [] }, costed)).toBe('Screen the sources now');
    });

    it('produces the edited reply the backend fixture expects', () => {
        const { request, reply } = fixture('create-items-edited');
        let draft = initialTableCardDraft(request);
        draft = { ...draft, title: reply!.title! };
        draft = removeItem(draft, request.sources[0].ids![1]);
        draft = addLibrarySource(draft, { kind: 'collection', library_ref: 'u', key: 'CASHTRN2' }).draft;
        draft = updateColumn(draft, draft.columns[0].key, { description: reply!.columns![0].description! });
        const response = tableCardResponse(draft, request, 'create');
        expect(response.title).toBe(reply!.title);
        expect(response.sources).toEqual([
            { type: 'items', ids: [request.sources[0].ids![0]] },
            { type: 'library', scope: { kind: 'collection', library_ref: 'u', key: 'CASHTRN2' } },
        ]);
        expect(response.columns).toEqual(reply!.columns);
    });

    it('steps through Sources and Columns, with Screening only once added', () => {
        const { request } = fixture('create-items');
        let draft = initialTableCardDraft(request);
        expect(tableCardSteps(draft)).toEqual(['sources', 'columns']);
        draft = nextStep(draft);
        expect(draft.step).toBe('columns');
        expect(nextStep(draft).step).toBe('columns');
        draft = previousStep(draft);
        expect(draft.step).toBe('sources');
        draft = addScreening(draft);
        expect(tableCardSteps(draft)).toEqual(['sources', 'screening', 'columns']);
        expect(draft.step).toBe('screening');
        expect(stepSummary(draft, 'screening', request)).toBe('No criteria');
        expect(tableCardResponse(draft, request, 'create').criteria).toEqual([]);
        draft = removeScreening(draft);
        expect(draft.step).toBe('sources');
        expect(tableCardSteps(draft)).toEqual(['sources', 'columns']);
    });

    it('summarises completed steps in one line', () => {
        const { request } = fixture('create-merge-across-sources');
        const draft = initialTableCardDraft(request);
        // The backend's merged count for the proposal as sent.
        expect(stepSummary(draft, 'sources', request)).toBe('2 items from 2 sources');
        expect(stepSummary(draft, 'columns', request)).toBe('2 questions');
    });

    it('shows the destination line', () => {
        expect(destinationLine(fixture('create-items').request.destination)).toBe('My Library');
        expect(destinationLine(fixture('create-collection-destination').request.destination)).toBe(
            'My Library › Cash transfers',
        );
    });

    it("uses the backend's merge line until the sources are edited", () => {
        const { request } = fixture('create-merge-across-sources');
        let draft = initialTableCardDraft(request);
        expect(mergeLine(draft, request)).toBe('2 items across sources; found in more than one source, merged −1');
        draft = removeItem(draft, request.sources[0].ids![0]);
        draft = undoRemoveItem(draft, request.sources[0].ids![0]);
        expect(mergeLine(draft, request)).toBe('3 items across sources; duplicates are merged on create');
        expect(mergeLine(initialTableCardDraft(fixture('create-items').request), fixture('create-items').request)).toBeNull();
    });

    it("takes the plugin's preview of edited sources for the merge line, rows and an exact cost", () => {
        const { request } = fixture('create-merge-across-sources');
        let draft = removeItem(initialTableCardDraft(request), request.sources[0].ids![0]);
        draft = undoRemoveItem(draft, request.sources[0].ids![0]);
        const preview = { sourcesKey: draftSourcesKey(draft), rows: 2, duplicates: 1, documents: 1, title_abstract: 0, no_input: 1 };
        draft = setDraftPreview(draft, preview);
        expect(currentPreview(draft)).toEqual(preview);
        expect(mergeLine(draft, request)).toBe('2 items across sources; found in more than one source, merged −1');
        expect(cardRowCount(draft, request)).toBe(2);
        const cost = draftCost(draft, { ...request, cost: request.cost ?? { rows: 2, documents: 1, title_abstract: 1, no_input: 0, credits: 0.25 } }, { document: 0.2, title_abstract: 0.05 });
        expect(cost).toEqual({ cost: { rows: 2, documents: 1, title_abstract: 0, no_input: 1, credits: 0.2 }, upperBound: false });
        // A preview of other sources no longer applies.
        draft = removeItem(draft, request.sources[0].ids![0]);
        expect(currentPreview(draft)).toBeNull();
        expect(draftSourceEntries(draft).map((entry) => entry.id)).toEqual(draftSourceEntries(draft).map((_, i) => `s${i + 1}`));
    });

    it('removes items from the Selected items card with undo', () => {
        const { request } = fixture('create-items');
        const id = request.sources[0].ids![0];
        let draft = removeItem(initialTableCardDraft(request), id);
        expect(itemsSource(draft)!.ids).not.toContain(id);
        expect(itemsSource(draft)!.removed).toEqual([id]);
        expect(createBlocker(draft, request)).toBe('Counting items…');
        draft = undoRemoveItem(draft, id);
        expect(itemsSource(draft)!.ids).toContain(id);
        draft = setSourceResolved(draft, 'items', resolved(1));
        expect(tableCardResponse(draft, request, 'create').sources![0].ids).toHaveLength(2);
    });

    it('collects picked items into one Selected items card', () => {
        const { request } = fixture('create-collection-destination');
        let draft = addItems(initialTableCardDraft(request), ['u-PAPER001', 'u-PAPER001']);
        draft = addItems(draft, ['u-PAPER001', 'u-PAPER004']);
        expect(draft.sources.filter((s) => s.type === 'items')).toHaveLength(1);
        expect(itemsSource(draft)!.ids).toEqual(['u-PAPER001', 'u-PAPER004']);
    });

    it('counts a collection added on the card once its count lands', () => {
        const { request } = fixture('create-items');
        const scope = { kind: 'collection' as const, library_ref: 'u', key: 'CASHTRN2' };
        const added = addLibrarySource(initialTableCardDraft(request), scope);
        expect(addLibrarySource(added.draft, scope).key).toBeNull();
        expect(createBlocker(added.draft, request)).toBe('Counting items…');
        const counted = setSourceResolved(added.draft, added.key!, resolved(14));
        expect(cardTotals(counted)).toEqual({ count: 16, total: 16 });
        expect(createBlocker(counted, request)).toBeNull();
        expect(removeSource(counted, added.key!).sources).toHaveLength(1);
    });

    it('warns on the over-cap card and disables Create', () => {
        const { request } = fixture('create-over-cap');
        const draft = initialTableCardDraft(request);
        const [key] = overCapSources(draft, request);
        expect(key).toBe(draft.sources[0].key);
        expect(overCapMessage(draft, request)).toBe(
            'This table would have 1,840 items; the maximum is 500. Remove sources to continue.',
        );
        expect(createBlocker(draft, request)).toBe(overCapMessage(draft, request));
        // The step reports the source's full size, not the rows the cap left.
        expect(stepCount(draft, 'sources', request)).toBe(1840);
        expect(stepSummary(draft, 'sources', request)).toBe('1,840 items from 1 source');
    });

    it('warns once with the neutral message when only the sum is over the cap', () => {
        const { request } = fixture('create-items');
        let draft = initialTableCardDraft(request);
        const a = addLibrarySource(draft, { kind: 'tag', library_ref: 'u', tag: 'a' });
        draft = setSourceResolved(a.draft, a.key!, resolved(600));
        const b = addLibrarySource(draft, { kind: 'tag', library_ref: 'u', tag: 'b' });
        draft = setSourceResolved(b.draft, b.key!, resolved(500));
        expect(overCapSources(draft, request)).toEqual([a.key]);
        // The same neutral message, whichever source tipped the table over.
        expect(overCapMessage(draft, request)).toBe(
            'This table would have 1,102 items; the maximum is 500. Remove sources to continue.',
        );
    });

    it('creates without questions, and needs any column it has to be finished', () => {
        const { request } = fixture('create-without-columns');
        let draft = initialTableCardDraft(request);
        expect(createBlocker(draft, request)).toBeNull();
        expect(createRunOption(draft, request)).toBeNull();
        expect(createChoice(draft, request)).toBe('create');
        const added = addColumn(draft);
        draft = added.draft;
        // The blocker names the column and what it still needs.
        expect(createBlocker(draft, request)).toBe('A column needs a name.');
        expect(createBlockerReason(draft, request)).toMatchObject({ part: 'columns' });
        draft = updateColumn(draft, added.key, { header: 'Design', description: 'What design?', type: 'select' });
        expect(createBlocker(draft, request)).toBe('Design: Add at least one option.');
        draft = updateColumn(draft, added.key, { options: draftOptions(['RCT', ' rct ']) });
        expect(createBlocker(draft, request)).toBe('Design: Options must differ.');
        const second = addColumn(draft);
        expect(createBlocker(second.draft, request)).toBe('2 columns are incomplete.');
        draft = updateColumn(draft, added.key, { options: draftOptions(['RCT', 'Other', '']) });
        expect(createBlocker(draft, request)).toBeNull();
        expect(tableCardResponse(draft, request, 'create').columns).toEqual([
            { header: 'Design', type: 'select', description: 'What design?', options: [{ label: 'RCT' }, { label: 'Other' }] },
        ]);
        expect(removeColumn(draft, added.key).columns).toHaveLength(0);
    });

    it('declines with instructions only when the user typed them', () => {
        const { request } = fixture('create-items');
        const draft = initialTableCardDraft(request);
        expect(tableCardDecline(draft, request)).toEqual({
            type: 'table_card_response',
            card_id: request.card_id,
            approved: false,
            user_instructions: null,
        });
        expect(tableCardDecline({ ...draft, instructions: ' Use a note ' }, request).user_instructions).toBe('Use a note');
    });

    it('never sends instructions with an approval', () => {
        const { request } = fixture('create-items');
        const draft = setInstructions(initialTableCardDraft(request), 'Use a note');
        expect(tableCardResponse(draft, request, 'create')).not.toHaveProperty('user_instructions');
    });

    it('blocks Create while a source cannot be resolved', () => {
        const { request } = fixture('create-items');
        const added = addLibrarySource(initialTableCardDraft(request), { kind: 'collection', library_ref: 'u', key: 'NQSUCHC2' });
        const draft = setSourceResolved(added.draft, added.key!, resolved(0, 0, { error: 'Collection not found' }));
        expect(createBlocker(draft, request)).toBe('Remove the source that cannot be used.');
    });

    it("measures the cap against the backend's merged rows for the proposal as sent", () => {
        const { request } = fixture('create-merge-across-sources');
        const overlapping = {
            ...request,
            row_cap: 900,
            merge: { rows: 700, duplicates: 700 },
            sources: request.sources.map((source) => ({
                ...source,
                resolved: { ...source.resolved!, count: 700, total: 700, truncated: false },
            })),
        };
        const draft = initialTableCardDraft(overlapping);
        expect(overCapSources(draft, overlapping)).toEqual([]);
        expect(createBlocker(draft, overlapping)).toBeNull();
        // After an edit the card cannot merge, so it counts every source's rows.
        const edited = removeItem(draft, overlapping.sources[0].ids![0]);
        const counted = setSourceResolved(edited, 'items', resolved(700));
        expect(overCapSources(counted, overlapping)).toHaveLength(1);
    });

    it('warns on a source the cap cut short even when the merged rows fit', () => {
        const { request } = fixture('create-over-cap');
        const draft = initialTableCardDraft({ ...request, merge: { rows: 1000, duplicates: 0 } });
        expect(overCapSources(draft, request)).toEqual([draft.sources[0].key]);
    });

    it('folds several item entries into the one Selected items source', () => {
        const { request } = fixture('create-items');
        const two = {
            ...request,
            sources: [
                { id: 's1', type: 'items' as const, ids: ['u-AAAAAAAA'] },
                { id: 's2', type: 'items' as const, ids: ['u-BBBBBBBB', 'u-AAAAAAAA'] },
            ],
        };
        let draft = initialTableCardDraft(two);
        expect(draft.sources).toHaveLength(1);
        expect(itemsSource(draft)!.ids).toEqual(['u-AAAAAAAA', 'u-BBBBBBBB']);
        expect(itemsSource(draft)!.counting).toBe(true);
        draft = addItems(draft, ['u-CCCCCCCC']);
        expect(tableCardResponse(draft, two, 'create').sources).toEqual([
            { type: 'items', ids: ['u-AAAAAAAA', 'u-BBBBBBBB', 'u-CCCCCCCC'] },
        ]);
    });

    it("counts a paper in two edited sources once when every source's items are known", () => {
        const { request } = fixture('create-items');
        const added = addLibrarySource(initialTableCardDraft(request), { kind: 'collection', library_ref: 'u', key: 'CASHTRN2' });
        let draft = setSourceResolved(added.draft, added.key!, resolved(3), ['u-PAPER001', 'u-PAPER003', 'u-PAPER004']);
        // Until the Selected items' own items are known, the counts are summed.
        expect(cardRowCount(draft, request)).toBe(5);
        draft = setSourceItemIds(draft, 'items', ['u-PAPER001', 'u-PAPER002']);
        expect(cardRowCount(draft, request)).toBe(4);
        expect(mergeLine(draft, request)).toBe('4 items across sources; duplicates are merged on create');
        expect(stepCount(draft, 'sources', request)).toBe(4);
    });

    it('puts an undone item back where it was', () => {
        const { request } = fixture('create-items');
        const [first, second] = request.sources[0].ids!;
        let draft = removeItem(initialTableCardDraft(request), first);
        draft = undoRemoveItem(draft, first);
        expect(itemsSource(draft)!.ids).toEqual([first, second]);
    });

    describe('select options, checked as the backend checks the reply', () => {
        const select = (options: (string | { label: string; description?: string })[]) => ({
            key: 'c', header: 'Design', type: 'select' as const, description: 'Which design?', options: draftOptions(options),
        });

        it('treats labels that differ only in case, spacing, dashes or trailing punctuation as one option', () => {
            expect(columnProblem(select(['Yes', 'Yes.']))).toBe('Options must differ.');
            expect(columnProblem(select(['low-risk', 'low risk']))).toBe('Options must differ.');
            expect(columnProblem(select(['Yes', 'No']))).toBeNull();
        });

        it('allows at most 50 options of at most 60 characters', () => {
            const many = Array.from({ length: 51 }, (_, i) => `Option ${i}`);
            expect(columnProblem(select(many))).toContain('at most 50');
            expect(columnProblem(select(many.slice(0, 50)))).toBeNull();
            expect(columnProblem(select(['x'.repeat(61)]))).toContain('60 characters');
            // Code points, as Python counts them: 60 emoji are 120 UTF-16 units.
            expect(columnProblem(select(['😀'.repeat(60)]))).toBeNull();
        });

        it('caps definitions at 300 characters each and 3,000 per column, and needs their labels', () => {
            expect(columnProblem(select([{ label: 'RCT', description: 'x'.repeat(300) }]))).toBeNull();
            expect(columnProblem(select([{ label: 'RCT', description: 'x'.repeat(301) }]))).toContain('300 characters');
            // Code points, as Python counts them.
            expect(columnProblem(select([{ label: 'RCT', description: '😀'.repeat(300) }]))).toBeNull();
            const ten = Array.from({ length: 10 }, (_, i) => ({ label: `L${i}`, description: 'y'.repeat(300) }));
            expect(columnProblem(select(ten))).toBeNull();
            expect(columnProblem(select([...ten, { label: 'L10', description: 'z' }]))).toContain('3,000 characters');
            expect(columnProblem(select(['RCT', { label: ' ', description: 'Orphan.' }]))).toBe(
                'Add a label to each defined option.',
            );
        });

        it('blocks Create above the question-column cap', () => {
            const { request } = fixture('create-items');
            let draft = initialTableCardDraft(request);
            while (draft.columns.length <= 20) {
                const added = addColumn(draft);
                draft = updateColumn(added.draft, added.key, { header: 'H', description: 'Q?' });
            }
            expect(createBlocker(draft, request)).toContain('at most 20 question columns');
        });

        it('blocks Create when the papers times the questions exceed the answer cap', () => {
            const { request } = fixture('create-items');
            const wide = { ...request, merge: { ...request.merge, rows: 400 } };
            let draft = initialTableCardDraft(wide);
            while (draft.columns.length < 12) {
                const added = addColumn(draft);
                draft = updateColumn(added.draft, added.key, { header: 'H', description: 'Q?' });
            }
            // 400 × 12 = 4,800 is within the cap; a thirteenth question is not.
            expect(createBlocker(draft, wide) ?? '').not.toContain('answers');
            const added = addColumn(draft);
            draft = updateColumn(added.draft, added.key, { header: 'H', description: 'Q?' });
            expect(createBlocker(draft, wide)).toBe(
                '400 items × 13 questions would be 5,200 answers; a table holds at most 5,000. Remove sources or questions to continue.',
            );
        });
    });

    describe('option definitions', () => {
        it('reads proposed definitions, sends them trimmed and drops empty ones', () => {
            const { request, reply } = fixture('create-items-with-definitions');
            const draft = initialTableCardDraft(request);
            const design = draft.columns.find((column) => column.header === 'Design')!;
            expect(design.options.map((o) => [o.label, o.description])).toEqual([
                ['RCT', 'Units are randomly assigned to arms by the researchers or a lottery.'],
                ['Observational', 'Exposure is not assigned; the study observes who has it.'],
                ['Other', ''],
            ]);
            expect(new Set(design.options.map((o) => o.key)).size).toBe(3);
            expect(tableCardResponse(draft, request, 'create').columns).toEqual(reply!.columns);
            const padded = updateColumn(draft, design.key, {
                options: design.options.map((o) => ({ ...o, description: ` ${o.description}  ` })),
            });
            expect(tableCardResponse(padded, request, 'create').columns).toEqual(reply!.columns);
        });

        it('produces the edited-definition reply the backend fixture expects', () => {
            const { request, reply } = fixture('create-items-definition-edited');
            let draft = initialTableCardDraft(request);
            const design = draft.columns.find((column) => column.header === 'Design')!;
            const edited: Record<string, string> = {
                RCT: 'Units are randomly assigned to arms by the researchers.',
                Observational: '',
                Other: 'Any design that is neither randomised nor observational.',
            };
            draft = updateColumn(draft, design.key, {
                options: design.options.map((o) => ({ ...o, description: edited[o.label] })),
            });
            expect(tableCardResponse(draft, request, 'create').columns).toEqual(reply!.columns);
        });

        it('reads bare labels from an older request as options without definitions', () => {
            expect(draftOptions(['A', { label: 'B', description: null }])).toEqual([
                { key: 'o0', label: 'A', description: '' },
                { key: 'o1', label: 'B', description: '' },
            ]);
        });

        it('inserts rows with fresh keys, and splits a multi-line paste into rows', () => {
            const options = draftOptions(['RCT', 'Other']);
            const inserted = insertOptions(options, 1, ['', 'Cohort']);
            expect(inserted.options.map((o) => o.label)).toEqual(['RCT', '', 'Cohort', 'Other']);
            expect(new Set(inserted.options.map((o) => o.key)).size).toBe(4);
            expect(inserted.keys).toEqual([inserted.options[1].key, inserted.options[2].key]);

            const pasted = pasteIntoOption(options, 'o0', 'Randomised\r\n\n Cohort \nCase study\n', 0, 3);
            expect(pasted!.options.map((o) => o.label)).toEqual(['Randomised', 'Cohort', 'Case study', 'Other']);
            expect(pasted!.focusKey).toBe(pasted!.options[2].key);
            // One line pastes as usual.
            expect(pasteIntoOption(options, 'o0', 'Randomised', 0, 3)).toBeNull();
        });
    });

    describe('destination', () => {
        const libraries: Record<string, { name: string; writable: boolean }> = {
            u: { name: 'My Library', writable: true },
            g42: { name: 'Lab', writable: true },
            g77: { name: 'Archive', writable: false },
        };
        const libraryOf = (ref: string) => libraries[ref] ?? null;
        const groupCollection = { kind: 'collection' as const, library_ref: 'g42', key: 'LABPAPR2', name: 'Lab papers' };

        it('follows the edited sources when it was derived', () => {
            const { request } = fixture('create-collection-destination');
            let draft = initialTableCardDraft(request);
            expect(cardDestination(draft, request, libraryOf)).toEqual(request.destination);
            draft = addItems(draft, ['u-PAPER001']);
            expect(cardDestination(draft, request, libraryOf)).toEqual({
                library_ref: 'u', library_name: 'My Library', explicit: false,
            });
        });

        it('stays fixed when the model named it', () => {
            const { request } = fixture('create-collection-destination');
            const explicit = { ...request, destination: { ...request.destination, explicit: true } };
            const draft = addItems(initialTableCardDraft(explicit), ['g42-GROUP001']);
            expect(cardDestination(draft, explicit, libraryOf)).toEqual(explicit.destination);
        });

        it('moves from a group to the user library when the group source is removed', () => {
            const { request } = fixture('create-items');
            const group = {
                ...request,
                sources: [{ id: 's1', type: 'library' as const, scope: groupCollection }],
                destination: { library_ref: 'g42', library_name: 'Lab', collection_key: 'LABPAPR2', collection_name: 'Lab papers', explicit: false },
            };
            let draft = initialTableCardDraft(group);
            draft = addItems(draft, ['u-PAPER001']);
            draft = removeSource(draft, draft.sources[0].key);
            expect(cardDestination(draft, group, libraryOf)).toEqual({ library_ref: 'u', library_name: 'My Library', explicit: false });
        });

        it('files one group collection in the group, and a read-only library in the user library', () => {
            const { request } = fixture('create-items');
            let draft = removeSource(initialTableCardDraft(request), 'items');
            draft = addLibrarySource(draft, groupCollection).draft;
            expect(cardDestination(draft, request, libraryOf)).toEqual({
                library_ref: 'g42', library_name: 'Lab', collection_key: 'LABPAPR2', collection_name: 'Lab papers', explicit: false,
            });
            draft = addLibrarySource(removeSource(draft, draft.sources[0].key), { kind: 'tag', library_ref: 'g77', tag: 'old' }).draft;
            expect(cardDestination(draft, request, libraryOf)!.library_ref).toBe('u');
        });

        it('has nowhere to go, and blocks Create, when the user library cannot take the fallback', () => {
            const { request } = fixture('create-items');
            const noUser = (ref: string) => (ref === 'u' ? null : libraryOf(ref));
            let draft = initialTableCardDraft(request);
            draft = addLibrarySource(draft, groupCollection).draft;
            expect(cardDestination(draft, request, noUser)).toBeNull();
            expect(createBlocker(draft, request, noUser)).toContain('My Library cannot hold the table');
            // The proposal as sent keeps the backend's destination.
            expect(cardDestination(initialTableCardDraft(request), request, noUser)).toEqual(request.destination);
        });
    });

    describe('cost', () => {
        const PRICES = { document: 0.2, title_abstract: 0.05 };

        it('keeps the proposal\'s cost until the sources change; a question edit changes nothing', () => {
            const { request } = fixture('create-items');
            let draft = initialTableCardDraft(request);
            expect(draftCost(draft, request, PRICES)).toEqual({ cost: request.cost, upperBound: false });
            draft = updateColumn(draft, draft.columns[0].key, { header: 'Renamed', description: 'Another question?' });
            draft = addColumn(draft).draft;
            expect(draftCost(draft, request, PRICES)).toEqual({ cost: request.cost, upperBound: false });
        });

        it('computes the cost of edited sources at the user\'s prices, as an upper bound', () => {
            const { request } = fixture('create-items');
            let draft = addLibrarySource(initialTableCardDraft(request), { kind: 'collection', library_ref: 'u', key: 'CASHTRN2' }).draft;
            draft = setSourceResolved(draft, draft.sources[1].key, resolved(40, 40, { without_pdf: 4 }));
            const { cost, upperBound } = draftCost(draft, request, PRICES);
            expect(upperBound).toBe(true);
            // The proposal's two items (one without a document) and the collection's 40 (4 without).
            expect(cost).toEqual({ rows: 42, documents: 37, title_abstract: 5, no_input: 0, credits: 7.65 });
            // Without prices the card cannot price the edit.
            expect(draftCost(draft, request, null)).toEqual({ cost: null, upperBound: true });
        });

        it('stays an upper bound however the papers two sources share split', () => {
            const { request } = fixture('create-items');
            let draft = initialTableCardDraft(request);
            draft = removeSource(draft, draft.sources[0].key);
            const a = addLibrarySource(draft, { kind: 'collection', library_ref: 'u', key: 'COLLAAAA' });
            draft = setSourceResolved(a.draft, a.key, resolved(4, 4, { without_pdf: 2 }), ['u-D1', 'u-D2', 'u-A1', 'u-A2']);
            const b = addLibrarySource(draft, { kind: 'tag', library_ref: 'u', tag: 'shared' });
            // The second source repeats the two papers without a document.
            draft = setSourceResolved(b.draft, b.key, resolved(2, 2, { without_pdf: 2 }), ['u-A1', 'u-A2']);
            const { cost } = draftCost(draft, request, PRICES);
            expect(cost).toMatchObject({ rows: 4, documents: 2, title_abstract: 2 });
            // What filling those four papers costs at most: two documents, two abstracts.
            expect(cost!.credits).toBeGreaterThanOrEqual(0.5);
        });

        it('has no cost without columns or for a proposal that could not be filled', () => {
            const { request } = fixture('create-items');
            const draft = initialTableCardDraft(request);
            expect(draftCost({ ...draft, columns: [] }, request, PRICES).cost).toBeNull();
            expect(createChoice({ ...draft, columns: [] }, request)).toBe('create');
            const uncosted = { ...request, cost: null };
            expect(draftCost(addColumn(initialTableCardDraft(uncosted)).draft, uncosted, PRICES).cost).toBeNull();
            expect(createChoice(addColumn(initialTableCardDraft(uncosted)).draft, uncosted)).toBe('create');
        });

        it('writes the receipt as papers read and credits, with "Up to" while not exact', () => {
            const cost = { rows: 180, documents: 150, title_abstract: 18, no_input: 12, credits: 30.9 };
            expect(costReceipt(cost)).toEqual({ papers: '168 items', credits: '30.9 credits' });
            expect(costReceipt(cost, true)).toEqual({ papers: 'Up to 168 items', credits: '30.9 credits' });
            expect(costReceipt({ rows: 1, documents: 1, title_abstract: 0, no_input: 0, credits: 0.2 }).papers).toBe('1 item');
        });

        it('has a line of its own only for papers without full text', () => {
            expect(costNotice({ rows: 12, documents: 12, title_abstract: 0, no_input: 0, credits: 2.4 })).toBeNull();
            expect(costNotice({ rows: 12, documents: 10, title_abstract: 2, no_input: 0, credits: 2.1 })).toBe(
                '2 items have no full text and are read from their abstracts.',
            );
            expect(costNotice({ rows: 2, documents: 1, title_abstract: 0, no_input: 1, credits: 0.2 })).toBe(
                '1 item has no full text or abstract and is skipped.',
            );
            // Both kinds lack full text: one line says what happens to each.
            expect(costNotice({ rows: 3, documents: 1, title_abstract: 1, no_input: 1, credits: 0.25 })).toBe(
                '2 items have no full text: 1 is read from its abstract, 1 is skipped.',
            );
        });

        it('lists the papers by how they are read, each with its rate, for the pricing popover', () => {
            expect(costBreakdown({ rows: 3, documents: 1, title_abstract: 1, no_input: 1, credits: 0.25 }, PRICES)).toEqual([
                { label: 'Full text', papers: '1 item', rate: '0.2 each' },
                { label: 'Title and abstract only', papers: '1 item', rate: '0.05 each' },
                { label: 'Skipped', papers: '1 item', rate: 'free' },
            ]);
            // Only the groups the table has; no rate until the prices are known.
            expect(costBreakdown({ rows: 5, documents: 5, title_abstract: 0, no_input: 0, credits: 1 }, null)).toEqual([
                { label: 'Full text', papers: '5 items', rate: null },
            ]);
        });

    });

    describe('the fill card', () => {
        it('approves with fill: exactly the plan it shows', () => {
            const { request, reply } = fillFixture('fill-with-credits');
            expect(isFillCard(request)).toBe(true);
            expect(isCreateCard(request)).toBe(false);
            expect(tableFillCardResponse(request)).toEqual({
                type: 'table_card_response',
                card_id: reply!.card_id,
                approved: true,
                choice: reply!.choice,
            });
            expect(fillScopeLine(request)).toBe('Fill 2 columns');
            expect(fillScopeLine({ ...request, columns: request.columns.slice(0, 1) })).toBe('Fill 1 column');
            expect(costReceipt(request.cost)).toEqual({ papers: '32 items', credits: '6.1 credits' });
        });

        it('approves only the trial the request offered with trial', () => {
            const { request, reply } = fillFixture('fill-trial');
            expect(fillCardTrialRows(request)).toBe(5);
            expect(tableFillCardResponse(request, { trial: true })).toEqual(reply);
            expect(tableFillCardResponse(request)).not.toHaveProperty('trial');
            // No trial on offer, or none smaller than the fill: the approval fills the plan.
            expect(fillCardTrialRows({ ...request, trial_rows: null })).toBeNull();
            expect(tableFillCardResponse({ ...request, trial_rows: null }, { trial: true })).not.toHaveProperty('trial');
            expect(fillCardTrialRows({ ...request, cost: { ...request.cost, rows: 5 } })).toBeNull();
        });

        it('approves only the first rows with a limit, and only for a backend that takes one', () => {
            const { request, reply } = fillFixture('fill-limit');
            expect(request.accepts_limit).toBe(true);
            expect(tableFillCardResponse(request, { limit: 7 })).toEqual(reply);
            // An older backend would ignore the limit and fill everything.
            expect(tableFillCardResponse({ ...request, accepts_limit: null }, { limit: 7 })).not.toHaveProperty('limit');
        });

        it('declines with the instructions typed', () => {
            const { request, reply } = fillFixture('fill-declined');
            const draft = setInstructions(initialTableCardDraft(request), 'Try three papers first');
            expect(tableCardDecline(draft, request)).toEqual(reply);
        });
    });
});

describe('a table of one paper', () => {
    it('notes that a table compares papers once one paper is left, and only then', () => {
        const { request } = fixture('create-merge-across-sources');
        let draft = initialTableCardDraft(request);
        expect(singlePaperHint(draft, request)).toBeNull();
        draft = removeItem(draft, request.sources[0].ids![0]);
        draft = setDraftPreview(draft, { sourcesKey: draftSourcesKey(draft), rows: 1, duplicates: 0, documents: 1, title_abstract: 0, no_input: 0 });
        expect(singlePaperHint(draft, request)).toMatch(/compares papers side by side/);
    });
});
