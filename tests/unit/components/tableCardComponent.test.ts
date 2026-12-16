// @vitest-environment jsdom

/**
 * The table card: one Create table button, the destination line, the live
 * count of a collection added on the card, the over-cap warning disabling
 * Create table, and the reply it sends; with a cost, the run checkbox and its
 * receipt in the footer, the pricing popover, the warnings that appear only
 * when true, and the cost computed on the card after an edit at the user's
 * prices.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider } from 'jotai';
import type {
    WSTableCardResponse,
    WSTableCreateCardRequest,
    WSTableFillCardRequest,
} from '@beaver/agent-core/protocol/tableCardProtocol';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    resolveLibraryScope: vi.fn(),
    resolveItems: vi.fn(),
    describeItems: vi.fn(async (ids: string[]) => ids.map((id) => ({ item_id: id, display_name: `Paper ${id}`, has_pdf: true }))),
    target: null as any,
    openPreferencesWindow: vi.fn(),
    /** Whether the card's window reads as short (max-height: 500px). */
    shortWindow: false,
    /** The account's credit balance. */
    balance: 6,
}));

// The card's window answers the short-window media query from `mocks.shortWindow`.
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({
    useSurfaceWindow: () => ({
        matchMedia: () => ({ matches: mocks.shortWindow, addEventListener: () => {}, removeEventListener: () => {} }),
        addEventListener: () => {},
        removeEventListener: () => {},
    }),
}));

vi.mock('../../../react/components/tables/card/liveSources', () => ({
    resolveLibraryScope: mocks.resolveLibraryScope,
    resolveItems: mocks.resolveItems,
    describeItems: mocks.describeItems,
}));

vi.mock('../../../react/components/ui/menus/AddSourcesMenu', () => ({
    default: React.forwardRef((props: any, _ref) => {
        mocks.target = props.target;
        return React.createElement('button', { type: 'button' }, props.triggerLabel);
    }),
}));

vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return {
        searchableLibraryIdsAtom: atom([1, 5]),
        profileWithPlanAtom: atom({ available_subscription_credits: 5, available_purchased_credits: 1 }),
        remainingBeaverCreditsAtom: atom(() => mocks.balance),
    };
});

vi.mock('../../../react/ui/openPreferencesWindow', () => ({
    openPreferencesWindow: mocks.openPreferencesWindow,
}));

vi.mock('../../../react/utils/selectItem', () => ({
    selectCollection: vi.fn(),
    selectTagFilter: vi.fn(),
    selectView: vi.fn(),
}));

vi.mock('../../../src/utils/libraryIdentity', () => ({
    resolveLibraryRef: (ref: { library_ref?: string }) => (ref.library_ref === 'u' ? 1 : ref.library_ref === 'g5' ? 5 : null),
    libraryRefForLibraryID: (id: number) => (id === 1 ? 'u' : id === 5 ? 'g5' : null),
    resolveObjectId: (id: string) => {
        const [ref, key] = id.split('-');
        return { library_ref: ref, library_id: ref === 'u' ? 1 : 0, zotero_key: key };
    },
}));

import { setHost } from '@beaver/agent-ui/host';
import { tableCardDraftsAtom } from '@beaver/agent-core/run-state/pendingTableCards';
import { initialTableCardDraft } from '@beaver/agent-core/run-state/tableCardDraft';
import { TableCard } from '../../../react/components/tables/card/TableCard';
import { TableFillCard } from '../../../react/components/tables/card/TableFillCard';
import { searchableLibraryIdsAtom } from '../../../react/atoms/profile';
import { openChatSession } from '../../helpers/windowRunSession';

const FIXTURES = join(__dirname, '../../fixtures/artifacts/table-cards');
const read = (name: string) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
/** A create card as the backend sent it before the filler: no cost, a single Create. */
const fixture = (name: string): WSTableCreateCardRequest => ({ ...read(name).request, cost: null });
/** A create card with its cost, as the backend sends it now. */
const costedFixture = (name: string): WSTableCreateCardRequest => read(name).request;

let root: Root | null = null;
let container: HTMLDivElement;
let sent: WSTableCardResponse[];

/** The store of the run session the window shows, as the card writes its draft there. */
function withRunSession() {
    return openChatSession().store;
}

function render(request: WSTableCreateCardRequest, store = withRunSession()) {
    sent = [];
    act(() => {
        root = createRoot(container);
        root.render(
            React.createElement(
                Provider,
                { store },
                React.createElement(TableCard, { request, onSubmit: (r: WSTableCardResponse) => sent.push(r) }),
            ),
        );
    });
}

function button(label: string): HTMLButtonElement | undefined {
    return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
        | HTMLButtonElement
        | undefined;
}

/** The one-line summary a completed step folds into. */
function doneStep(step: string): string | undefined {
    const line = container.querySelector(`button[aria-label^="${step}: "]`);
    return line?.getAttribute('aria-label')?.slice(step.length + 2).replace(/\. Edit$/, '');
}

async function clickElement(target: Element | null) {
    if (!target) throw new Error('No element to click');
    await act(async () => {
        (target as HTMLElement).click();
    });
}

async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    await act(async () => {
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function press(field: Element, key: string) {
    await act(async () => {
        field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
}

/** A drag event carrying Zotero drag data, as Zotero's trees set it. */
function dragEvent(type: string, data: Record<string, string>): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
        value: { types: Object.keys(data), getData: (t: string) => data[t] ?? '', dropEffect: 'none' },
    });
    return event;
}

function instructionsField(): HTMLTextAreaElement {
    return container.querySelector('textarea[aria-label="What Beaver should do instead (optional)"]') as HTMLTextAreaElement;
}

async function click(label: string) {
    const target = button(label);
    if (!target) throw new Error(`No button ${label}: ${[...container.querySelectorAll('button')].map((b) => b.textContent).join(' | ')}`);
    await act(async () => {
        target.click();
    });
}

beforeEach(() => {
    // Selected items resolve to themselves unless a test says otherwise.
    mocks.resolveItems.mockImplementation(async (ids: string[]) => {
        const rows = await mocks.describeItems(ids);
        return { resolved: { count: rows.length, total: ids.length, truncated: false, without_pdf: 0, sample: [] }, rows };
    });
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    const zotero = (globalThis as any).Zotero;
    zotero.Collections = {
        get: (id: number) => (id === 41 ? { id: 41, key: 'CASHTRN2', libraryID: 1, name: 'Cash transfers' } : false),
        getByLibraryAndKey: (_l: number, key: string) => (key === 'CASHTRN2' ? { id: 41, key, libraryID: 1, name: 'Cash transfers', hasChildCollections: () => true } : false),
    };
    zotero.Tags = { getID: () => false };
    zotero.Libraries = { get: () => ({ name: 'My Library', editable: true, filesEditable: true }) };
});

afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container.remove();
});

describe('TableCard', () => {
    it('shows the destination line and a single Create on the last step', async () => {
        render(fixture('create-collection-destination'));
        expect(container.textContent).toContain('My Library › Cash transfers');
        expect(container.textContent).toContain('Collection, incl. subcollections · My Library');
        expect(button('Next')).toBeTruthy();
        // Screening arrives with P4; until then the card offers no step for it.
        expect(button('Add screening')).toBeUndefined();
        await click('Next');
        expect(button('Create table')).toBeTruthy();
        // Nothing to run without a cost: no run checkbox, no receipt.
        expect(container.querySelector('.table-card-decision')).toBeNull();
        expect(button('Back')).toBeTruthy();
        expect(doneStep('Sources')).toBe('2 items from 1 source');
        await click('Create table');
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
            approved: true,
            choice: 'create',
            sources: [{ type: 'library', scope: { kind: 'collection', library_ref: 'u', key: 'CASHTRN2' } }],
        });
    });

    it('counts a collection added through "+ Source" before Create can be pressed', async () => {
        let finish: (value: unknown) => void = () => {};
        mocks.resolveLibraryScope.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
        render(fixture('create-items'));
        await act(async () => {
            mocks.target.pickCollection(41);
        });
        expect(mocks.resolveLibraryScope).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'collection', library_ref: 'u', key: 'CASHTRN2' }),
        );
        await click('Next');
        expect(button('Create table')!.disabled).toBe(true);
        expect(container.textContent).toContain('Counting items…');
        // Waiting on a count is a quiet status, not a warning.
        expect(container.querySelector('.table-card-footer [role="status"]')?.textContent).toContain('Counting items…');
        expect(container.querySelector('.table-card-footer [role="alert"]')).toBeNull();
        await act(async () => {
            finish({
                resolved: { count: 14, total: 14, truncated: false, without_pdf: 3, sample: [] },
                rows: Array.from({ length: 14 }, (_, i) => ({ item_id: `u-COLL${String(i).padStart(4, '0')}`, display_name: `C${i}` })),
                name: 'Cash transfers',
            });
        });
        expect(button('Create table')!.disabled).toBe(false);
        expect(doneStep('Sources')).toBe('16 items from 2 sources');
        await click('Create table');
        expect(sent[0].sources).toHaveLength(2);
    });

    it('adds a saved search picked through "+ Source" as a source, checks it, and a second pick removes it', async () => {
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 2, total: 2, truncated: false, without_pdf: 0, sample: [] },
            rows: ['u-SRCH0101', 'u-SRCH0102'].map((id) => ({ item_id: id, display_name: id })),
            name: 'Recent RCTs',
        });
        render(fixture('create-items'));
        const search = { libraryID: 1, key: 'SRCH0001', name: 'Recent RCTs', deleted: false };
        expect(mocks.target.isSavedSearchPicked(search)).toBe(false);
        await act(async () => { mocks.target.pickSavedSearch(search); });
        expect(mocks.resolveLibraryScope).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'saved_search', library_ref: 'u', key: 'SRCH0001', name: 'Recent RCTs' }),
        );
        expect(mocks.target.isSavedSearchPicked(search)).toBe(true);
        await click('Next');
        expect(doneStep('Sources')).toBe('4 items from 2 sources');
        await click('Back');

        await act(async () => { mocks.target.pickSavedSearch(search); });
        expect(mocks.target.isSavedSearchPicked(search)).toBe(false);
        await click('Next');
        expect(doneStep('Sources')).toBe('2 items from 1 source');
    });

    it('counts merged papers from the same items the source counts, without one trashed since the proposal', async () => {
        // PAPER002 went to the trash while the card was open.
        mocks.resolveItems.mockImplementation(async (ids: string[]) => {
            const rows = (await mocks.describeItems(ids)).filter((row) => row.item_id !== 'u-PAPER002');
            return { resolved: { count: rows.length, total: ids.length, truncated: false, without_pdf: 0, sample: [] }, rows };
        });
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 3, total: 3, truncated: false, without_pdf: 0, sample: [] },
            rows: ['u-COLL0001', 'u-COLL0002', 'u-COLL0003'].map((id) => ({ item_id: id, display_name: id })),
            name: 'Cash transfers',
        });
        render(fixture('create-items'));
        await act(async () => { mocks.target.pickCollection(41); });
        await click('Next');
        expect(mocks.resolveItems).toHaveBeenCalledWith(['u-PAPER001', 'u-PAPER002']);
        expect(doneStep('Sources')).toBe('4 items from 2 sources');
    });

    it('warns on the over-cap card and keeps Create disabled', async () => {
        render(fixture('create-over-cap'));
        expect(container.textContent).toContain('This table would have 1,840 items; the maximum is 500. Remove sources to continue.');
        await click('Next');
        expect(button('Create table')!.disabled).toBe(true);
        expect(button('Create table')!.title).toBe('This table would have 1,840 items; the maximum is 500. Remove sources to continue.');
    });

    it('declines from the cancel view and sends typed instructions with it', async () => {
        render(fixture('create-items'));
        await click('Cancel');
        expect(button('Next')).toBeUndefined();
        expect(button('Cancel table')).toBeDefined();
        await typeInto(instructionsField(), 'Use a note instead');
        await click('Send');
        expect(sent).toEqual([
            { type: 'table_card_response', card_id: fixture('create-items').card_id, approved: false, user_instructions: 'Use a note instead' },
        ]);
        await click('Send').catch(() => {});
        expect(sent).toHaveLength(1);
    });

    it('cancels without instructions when nothing was typed', async () => {
        render(fixture('create-items'));
        await click('Cancel');
        await click('Cancel table');
        expect(sent).toEqual([
            { type: 'table_card_response', card_id: fixture('create-items').card_id, approved: false, user_instructions: null },
        ]);
    });

    it('goes back to the table with the text kept, and Create never sends it', async () => {
        render(fixture('create-items'));
        await click('Cancel');
        await typeInto(instructionsField(), 'Use a note instead');
        await click('Back to table');
        expect(button('Send')).toBeUndefined();
        await click('Cancel');
        expect(instructionsField().value).toBe('Use a note instead');
        await click('Back to table');
        await click('Next');
        await click('Create table');
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ approved: true, choice: 'create' });
        expect(sent[0]).not.toHaveProperty('user_instructions');
    });

    it('goes back to the table on Escape', async () => {
        render(fixture('create-items'));
        await click('Cancel');
        await press(instructionsField(), 'Escape');
        expect(button('Next')).toBeDefined();
        expect(sent).toEqual([]);
    });

    it('stays in the cancel view when Escape dismisses an IME candidate', async () => {
        render(fixture('create-items'));
        await click('Cancel');
        const field = instructionsField();
        await typeInto(field, '日本語');
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
        await act(async () => {
            field.dispatchEvent(escape);
        });
        expect(escape.defaultPrevented).toBe(false);
        expect(instructionsField()).toBe(field);
        expect(field.value).toBe('日本語');
        expect(button('Next')).toBeUndefined();
    });

    describe('category options as rows', () => {
        const option = (n: number) =>
            container.querySelector(`input[aria-label="Column 2 option ${n}"]`) as HTMLInputElement;
        const labels = () =>
            [...container.querySelectorAll('input[aria-label^="Column 2 option "]')].map(
                (input) => (input as HTMLInputElement).value,
            );
        const openDesign = async (name = 'create-items') => {
            render(fixture(name));
            await click('Next');
            await clickElement(container.querySelectorAll('.table-card-column')[1]);
        };
        async function paste(field: HTMLInputElement, text: string) {
            await act(async () => {
                const event = new Event('paste', { bubbles: true, cancelable: true });
                Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
                field.dispatchEvent(event);
            });
        }

        it('adds a row below on Enter and removes an empty row on Backspace', async () => {
            await openDesign();
            expect(labels()).toEqual(['RCT', 'Observational', 'Other']);
            await press(option(1), 'Enter');
            expect(labels()).toEqual(['RCT', '', 'Observational', 'Other']);
            expect(container.ownerDocument.activeElement).toBe(option(2));
            await typeInto(option(2), 'Before, after');
            await press(option(2), 'Enter');
            await press(option(3), 'Backspace');
            expect(labels()).toEqual(['RCT', 'Before, after', 'Observational', 'Other']);
            expect(container.ownerDocument.activeElement).toBe(option(2));
            // A label with text is edited by Backspace, not removed.
            await press(option(2), 'Backspace');
            expect(labels()).toHaveLength(4);
            await click('Create table');
            expect(sent[0].columns![1].options).toEqual([
                { label: 'RCT' }, { label: 'Before, after' }, { label: 'Observational' }, { label: 'Other' },
            ]);
        });

        it('splits a multi-line paste into rows', async () => {
            await openDesign();
            const field = option(3);
            field.setSelectionRange(0, field.value.length);
            await paste(field, 'Cohort\n\nCase study\nCross-sectional');
            expect(labels()).toEqual(['RCT', 'Observational', 'Cohort', 'Case study', 'Cross-sectional']);
            expect(container.ownerDocument.activeElement).toBe(option(5));
        });

        it('leaves Enter and Backspace to an IME that is composing', async () => {
            await openDesign();
            await press(option(1), 'Enter');
            const composing = (key: string) =>
                new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true });
            let enter!: KeyboardEvent;
            await act(async () => {
                enter = composing('Enter');
                option(1).dispatchEvent(enter);
            });
            expect(enter.defaultPrevented).toBe(false);
            expect(labels()).toEqual(['RCT', '', 'Observational', 'Other']);
            let backspace!: KeyboardEvent;
            await act(async () => {
                backspace = composing('Backspace');
                option(2).dispatchEvent(backspace);
            });
            expect(backspace.defaultPrevented).toBe(false);
            expect(labels()).toEqual(['RCT', '', 'Observational', 'Other']);
        });

        it('adds a definition behind Define and sends it with the option', async () => {
            await openDesign();
            expect(container.querySelector('textarea[aria-label="Definition of RCT"]')).toBeNull();
            await clickElement(container.querySelector('button[aria-label="Add a definition for RCT"]'));
            const definition = container.querySelector('textarea[aria-label="Definition of RCT"]') as HTMLTextAreaElement;
            expect(container.ownerDocument.activeElement).toBe(definition);
            await typeInto(definition, ' Random assignment to arms. ');
            await click('Done');
            const chip = [...container.querySelectorAll('.table-card-option')].find((c) => c.textContent === 'RCT')!;
            expect(chip.getAttribute('title')).toBe('RCT: Random assignment to arms.');
            // A chip without a definition still names its full label, which the row may shorten.
            const plain = [...container.querySelectorAll('.table-card-option')].find((c) => c.textContent === 'Observational')!;
            expect(plain.getAttribute('title')).toBe('Observational');
            await click('Create table');
            expect(sent[0].columns![1].options![0]).toEqual({ label: 'RCT', description: 'Random assignment to arms.' });
        });

        it('opens no definition field on a new row that reuses a removed row\'s key', async () => {
            await openDesign();
            await click('Add option');
            await typeInto(option(4), 'Cohort');
            await clickElement(container.querySelector('button[aria-label="Add a definition for Cohort"]'));
            await typeInto(container.querySelector('textarea[aria-label="Definition of Cohort"]') as HTMLTextAreaElement, 'Followed.');
            await clickElement(container.querySelector('button[aria-label="Remove Cohort"]'));
            await click('Add option');
            expect(labels()).toEqual(['RCT', 'Observational', 'Other', '']);
            expect(container.querySelector('textarea[aria-label="Definition of option 4"]')).toBeNull();
            expect(container.querySelector('button[aria-label="Add a definition for option 4"]')).not.toBeNull();
        });

        it('shows proposed definitions and lets the user clear one', async () => {
            await openDesign('create-items-with-definitions');
            const rct = container.querySelector('textarea[aria-label="Definition of RCT"]') as HTMLTextAreaElement;
            expect(rct.value).toBe('Units are randomly assigned to arms by the researchers or a lottery.');
            expect(container.querySelector('button[aria-label="Add a definition for Other"]')).not.toBeNull();
            await act(async () => rct.focus());
            await typeInto(rct, '');
            // Cleared to be retyped: the focused field stays.
            expect(container.querySelector('textarea[aria-label="Definition of RCT"]')).toBe(rct);
            expect(container.ownerDocument.activeElement).toBe(rct);
            // Nor does a blur collapse it: the blur comes at mousedown, before the click lands.
            await act(async () => rct.blur());
            expect(container.querySelector('textarea[aria-label="Definition of RCT"]')).toBe(rct);
            await click('Add option');
            expect(labels()).toEqual(['RCT', 'Observational', 'Other', '']);
            // Closing the editor forgets the empty field.
            await click('Done');
            await clickElement(container.querySelectorAll('.table-card-column')[1]);
            expect(container.querySelector('textarea[aria-label="Definition of RCT"]')).toBeNull();
            await click('Create table');
            expect(sent[0].columns![1].options).toEqual([
                { label: 'RCT' },
                { label: 'Observational', description: 'Exposure is not assigned; the study observes who has it.' },
                { label: 'Other' },
            ]);
        });
    });

    it('adds a tag beside an existing collection instead of replacing it', async () => {
        mocks.resolveLibraryScope.mockImplementation(async (scope: any) =>
            scope.kind === 'tag'
                ? {
                    resolved: { count: 3, total: 3, truncated: false, without_pdf: 0, sample: [] },
                    rows: [{ item_id: 'u-TAG00001', display_name: 'T1' }, { item_id: 'u-TAG00002', display_name: 'T2' }, { item_id: 'u-TAG00003', display_name: 'T3' }],
                }
                : {
                    resolved: { count: 2, total: 2, truncated: false, without_pdf: 0, sample: [] },
                    rows: [{ item_id: 'u-COLL0001', display_name: 'C1' }, { item_id: 'u-COLL0002', display_name: 'C2' }],
                },
        );
        render(fixture('create-collection-destination'));
        await act(async () => {
            mocks.target.pickTag({ id: 9, tag: 'review', libraryId: 1, type: 0, color: '' });
        });
        await click('Next');
        expect(doneStep('Sources')).toBe('5 items from 2 sources');
        await click('Create table');
        expect(sent[0].sources).toEqual([
            { type: 'library', scope: { kind: 'collection', library_ref: 'u', key: 'CASHTRN2', name: 'Cash transfers' } },
            { type: 'library', scope: { kind: 'tag', library_ref: 'u', tag: 'review' } },
        ]);
    });

    it.each([
        [true, 'Lab group'],
        [false, 'My Library'],
    ])('derives an edited group destination only when the group allows file edits (%s)', async (filesEditable, line) => {
        const zotero = (globalThis as any).Zotero;
        zotero.Libraries = {
            get: (id: number) => (id === 5
                ? { name: 'Lab group', editable: true, filesEditable }
                : { name: 'My Library', editable: true, filesEditable: true }),
        };
        zotero.Collections = {
            get: (id: number) => (id === 42 ? { id: 42, key: 'LABCOLL1', libraryID: 5, name: 'Lab papers' } : false),
            getByLibraryAndKey: () => false,
        };
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 1, total: 1, truncated: false, without_pdf: 0, sample: [] },
            rows: [{ item_id: 'g5-LABPAPR1', display_name: 'L1' }],
            name: 'Lab papers',
        });
        const request = fixture('create-items');
        request.destination = { library_ref: 'g5', library_name: 'Lab group', collection_key: null, collection_name: null, explicit: false };
        request.sources[0].ids = ['g5-PAPER001', 'g5-PAPER002'];
        render(request);
        await act(async () => {
            mocks.target.pickCollection(42);
        });
        expect(container.textContent).toContain(line);
    });

    it('offers papers in "+ Source", and attachments by their paper, but not notes or standalone files', async () => {
        const paper = { id: 5, key: 'PAPER005', libraryID: 1, isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isAnnotation: () => false };
        const pdf = { id: 6, key: 'ATTACH06', libraryID: 1, parentItemID: 5, isRegularItem: () => false, isAttachment: () => true, isNote: () => false, isAnnotation: () => false };
        const loose = { id: 7, key: 'ATTACH07', libraryID: 1, parentItemID: null, isRegularItem: () => false, isAttachment: () => true, isNote: () => false, isAnnotation: () => false };
        const note = { id: 8, key: 'NOTE0008', libraryID: 1, isRegularItem: () => false, isAttachment: () => false, isNote: () => true, isAnnotation: () => false };
        const excluded = { id: 9, key: 'PAPER009', libraryID: 2, isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isAnnotation: () => false };
        (globalThis as any).Zotero.Items = { get: (id: number) => (id === 5 ? paper : false) };
        render(fixture('create-collection-destination'));
        const { canAdd, asSourceItem } = mocks.target;
        expect([paper, pdf, loose, note, excluded].map((item) => canAdd(item))).toEqual([true, true, false, false, false]);
        // The menu lists a child attachment as the paper a pick adds.
        expect(asSourceItem(pdf)).toBe(paper);
        expect(asSourceItem(note)).toBeNull();
    });

    it('does not offer a paper in the trash, picked directly or through its attachment', async () => {
        const trashed = { id: 5, key: 'PAPER005', libraryID: 1, deleted: true, isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isAnnotation: () => false };
        const pdf = { id: 6, key: 'ATTACH06', libraryID: 1, parentItemID: 5, isRegularItem: () => false, isAttachment: () => true, isNote: () => false, isAnnotation: () => false };
        (globalThis as any).Zotero.Items = { get: (id: number) => (id === 5 ? trashed : false) };
        render(fixture('create-collection-destination'));
        expect([trashed, pdf].map((item) => mocks.target.canAdd(item))).toEqual([false, false]);
    });

    it('blocks Create when an edited card has no library to file the table in', async () => {
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 1, total: 1, truncated: false, without_pdf: 0, sample: [] },
            rows: [{ item_id: 'g5-LABPAPR1', display_name: 'L1' }],
        });
        (globalThis as any).Zotero.Collections = {
            get: (id: number) => (id === 42 ? { id: 42, key: 'LABCOLL1', libraryID: 5, name: 'Lab papers' } : false),
            getByLibraryAndKey: () => false,
        };
        // My Library is excluded; the sources span it and a group, so the
        // backend would fall back to My Library and refuse.
        const store = withRunSession();
        store.set(searchableLibraryIdsAtom, [5]);
        render(fixture('create-items'), store);
        await act(async () => { mocks.target.pickCollection(42); });
        expect(container.textContent).toContain('No library to save the table in');
        await click('Next');
        expect(button('Create table')!.disabled).toBe(true);
        expect(container.textContent).toContain('My Library cannot hold the table');
    });

    it('warns about the row cap under the Sources heading and leaves the source collapsed', async () => {
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 1000, total: 1840, truncated: true, without_pdf: 0, sample: [] },
            rows: [{ item_id: 'u-PAPER001', display_name: 'Paper one', has_pdf: false }],
        });
        render(fixture('create-over-cap'));
        await act(async () => {});
        const alert = container.querySelector('.table-card-step [role="alert"]');
        expect(alert?.textContent).toBe('This table would have 1,840 items; the maximum is 500. Remove sources to continue.');
        // The source is not opened for the warning; its count is marked instead.
        const toggle = container.querySelector('.table-card-source-toggle') as HTMLButtonElement;
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(container.querySelector('[aria-label="Items, more than a table holds"]')).not.toBeNull();
        expect(mocks.resolveLibraryScope).not.toHaveBeenCalled();
        // Expanding it looks its items up, and it collapses again.
        await clickElement(toggle);
        expect(mocks.resolveLibraryScope).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain('Paper one');
        expect(container.textContent).toContain('No attachment');
        await clickElement(toggle);
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
    });

    it('pages a long source instead of scrolling it', async () => {
        const rows = Array.from({ length: 60 }, (_, i) => ({ item_id: `u-P${String(i).padStart(7, '0')}`, display_name: `Paper ${i}` }));
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 60, total: 60, truncated: false, without_pdf: 0, sample: [] },
            rows,
        });
        render(fixture('create-collection-destination'));
        await clickElement(container.querySelector('.table-card-source-toggle'));
        expect(container.querySelectorAll('.table-card-item')).toHaveLength(25);
        await click('Show 25 more of 35 not shown');
        expect(container.querySelectorAll('.table-card-item')).toHaveLength(50);
        await click('Show 10 more of 10 not shown');
        expect(container.querySelectorAll('.table-card-item')).toHaveLength(60);
        expect(container.textContent).not.toContain('not shown');
    });

    it('keeps edits when the card is unmounted and mounted again in the same window', async () => {
        const store = withRunSession();
        render(fixture('create-items'), store);
        expect(container.querySelector('input[aria-label="Table title"]')).toBeNull();
        await clickElement(container.querySelector('button[aria-label="Edit title"]'));
        const title = container.querySelector('input[aria-label="Table title"]') as HTMLInputElement;
        await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(title, 'Edited title');
            title.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await press(title, 'Enter');
        act(() => root?.unmount());
        render(fixture('create-items'), store);
        expect(container.textContent).toContain('Edited title');
    });

    it('drops a count that lands after its card unmounted and the source changed', async () => {
        const store = withRunSession();
        const finishers: Array<(value: unknown) => void> = [];
        mocks.resolveLibraryScope.mockImplementation(() => new Promise((resolve) => finishers.push(resolve)));
        render(fixture('create-items'), store);
        await act(async () => { mocks.target.pickCollection(41); });
        expect(finishers).toHaveLength(1);
        act(() => root?.unmount());
        render(fixture('create-items'), store);
        expect(finishers).toHaveLength(2);
        // The user removes the collection on the remounted card ...
        await act(async () => { mocks.target.pickCollection(41); });
        // ... and the first card's lookup lands afterwards.
        await act(async () => {
            finishers[0]({ resolved: { count: 99, total: 99, truncated: false, without_pdf: 0, sample: [] }, rows: [] });
        });
        await click('Next');
        expect(doneStep('Sources')).toBe('2 items from 1 source');
    });

    it('reveals a paper in Zotero when its row in an expanded source is clicked', async () => {
        const revealInLibrary = vi.fn();
        setHost({ navigation: { revealInLibrary } as any });
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 2, total: 2, truncated: false, without_pdf: 0, sample: [] },
            rows: [
                { item_id: 'u-PAPER002', display_name: 'Paper two', has_pdf: true },
                { item_id: 'u-PAPER003', display_name: 'Paper three', has_pdf: true },
            ],
        });
        try {
            render(fixture('create-collection-destination'));
            await clickElement(container.querySelector('button[aria-expanded="false"]'));
            await clickElement(container.querySelector('[aria-label="Show Paper three in Zotero"]'));
            expect(revealInLibrary).toHaveBeenCalledWith({ library_ref: 'u', library_id: 1, zotero_key: 'PAPER003' });
        } finally {
            setHost({});
        }
    });

    it('opens a column for editing on click and folds it back on a click outside', async () => {
        render(fixture('create-items'));
        await click('Next');
        expect(container.querySelector('input[aria-label="Column 1 name"]')).toBeNull();
        await clickElement(container.querySelectorAll('.table-card-column')[0]);
        expect(container.querySelector('input[aria-label="Column 1 name"]')).not.toBeNull();
        // The press alone does not collapse it, so nothing moves under the pointer.
        await act(async () => {
            document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        });
        expect(container.querySelector('input[aria-label="Column 1 name"]')).not.toBeNull();
        await act(async () => {
            document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(container.querySelector('input[aria-label="Column 1 name"]')).toBeNull();
    });

    it('offers Text, Yes / no and Category as a column type, and no Date', async () => {
        render(fixture('create-items'));
        await click('Next');
        await clickElement(container.querySelectorAll('.table-card-column')[0]);
        await clickElement(container.querySelector('button[aria-label="Column 1 type"]'));
        const labels = (text: string) =>
            [...document.querySelectorAll<HTMLElement>('*')].filter((el) => el.children.length === 0 && el.textContent === text);
        expect(labels('Yes / no').length).toBeGreaterThan(0);
        expect(labels('Category').length).toBeGreaterThan(0);
        expect(labels('Date')).toEqual([]);
    });

    it('moves the editor to the column pressed below the open one', async () => {
        render(fixture('create-items'));
        await click('Next');
        await clickElement(container.querySelectorAll('.table-card-column')[0]);
        const next = container.querySelectorAll('.table-card-column')[1];
        await act(async () => {
            next.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        });
        // Nothing collapses on the press, so the layout under the pointer holds
        // until the click arrives.
        expect(container.querySelector('input[aria-label="Column 1 name"]')).not.toBeNull();
        await act(async () => {
            (next as HTMLElement).click();
        });
        expect(container.querySelector('input[aria-label="Column 1 name"]')).toBeNull();
        expect(container.querySelector('input[aria-label="Column 2 name"]')).not.toBeNull();
    });

    it('keeps the editor open when a selection dragged out of a field ends outside the card', async () => {
        render(fixture('create-items'));
        await click('Next');
        await clickElement(container.querySelectorAll('.table-card-column')[0]);
        const header = container.querySelector('input[aria-label="Column 1 name"]') as HTMLInputElement;
        await act(async () => {
            header.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(container.querySelector('input[aria-label="Column 1 name"]')).toBe(header);
    });

    it('restores the title when its edit is abandoned with Escape', async () => {
        render(fixture('create-items'));
        await clickElement(container.querySelector('button[aria-label="Edit title"]'));
        const title = container.querySelector('input[aria-label="Table title"]') as HTMLInputElement;
        const original = title.value;
        await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(title, 'Something else');
            title.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
            title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(container.querySelector('input[aria-label="Table title"]')).toBeNull();
        expect(container.textContent).toContain(original);
        expect(container.textContent).not.toContain('Something else');
    });

    it.each([
        ['title', 'Edit title', 'input[aria-label="Table title"]'],
        ['description', 'Edit description', 'textarea[aria-label="Table description"]'],
    ])('keeps the %s editor open while an IME owns Enter and Escape', async (_part, editLabel, selector) => {
        render(fixture('create-items'));
        await clickElement(container.querySelector(`button[aria-label="${editLabel}"]`));
        const field = container.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
        const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        await act(async () => {
            Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, '日本語');
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        for (const key of ['Enter', 'Escape']) {
            const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true });
            await act(async () => {
                field.dispatchEvent(event);
            });
            expect(event.defaultPrevented).toBe(false);
            expect(container.querySelector(selector)).toBe(field);
        }
        expect(field.value).toBe('日本語');
    });

    it('keeps a column editor open when Escape cancels an IME candidate', async () => {
        render(fixture('create-items'));
        await click('Next');
        await clickElement(container.querySelectorAll('.table-card-column')[0]);
        const header = container.querySelector('input[aria-label="Column 1 name"]') as HTMLInputElement;
        const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
        await act(async () => {
            header.dispatchEvent(enter);
            header.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }));
        });
        expect(enter.defaultPrevented).toBe(false);
        expect(container.querySelector('input[aria-label="Column 1 name"]')).toBe(header);
        await act(async () => {
            header.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(container.querySelector('input[aria-label="Column 1 name"]')).toBeNull();
    });

    it('discards a title edit on a click outside, without moving the layout before the click lands', async () => {
        render(fixture('create-items'));
        const original = fixture('create-items').title;
        await clickElement(container.querySelector('button[aria-label="Edit title"]'));
        const title = container.querySelector('input[aria-label="Table title"]') as HTMLInputElement;
        await typeInto(title, 'Unsaved title');
        const next = button('Next')!;
        await act(async () => {
            next.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            title.blur();
        });
        // Losing focus keeps the edit; only the completed click outside ends it.
        expect(container.querySelector('input[aria-label="Table title"]')).toBe(title);
        await act(async () => {
            next.click();
        });
        expect(container.querySelector('input[aria-label="Table title"]')).toBeNull();
        expect(container.textContent).toContain(original);
        expect(container.textContent).not.toContain('Unsaved title');
        expect(button('Create table')).toBeTruthy();
    });

    it('saves a title edit with Enter or the check, and discards it with the cross', async () => {
        render(fixture('create-items'));
        await clickElement(container.querySelector('button[aria-label="Edit title"]'));
        await typeInto(container.querySelector('input[aria-label="Table title"]') as HTMLInputElement, 'With Enter');
        await press(container.querySelector('input[aria-label="Table title"]')!, 'Enter');
        expect(container.textContent).toContain('With Enter');

        await clickElement(container.querySelector('button[aria-label="Edit title"]'));
        await typeInto(container.querySelector('input[aria-label="Table title"]') as HTMLInputElement, 'With the check');
        await clickElement(container.querySelector('button[aria-label="Save changes"]'));
        expect(container.textContent).toContain('With the check');

        await clickElement(container.querySelector('button[aria-label="Edit title"]'));
        await typeInto(container.querySelector('input[aria-label="Table title"]') as HTMLInputElement, 'Thrown away');
        await clickElement(container.querySelector('button[aria-label="Discard changes"]'));
        expect(container.textContent).toContain('With the check');
        expect(container.textContent).not.toContain('Thrown away');

        await click('Next');
        await click('Create table');
        expect(sent[0].title).toBe('With the check');
    });

    it('opens a column editor on the part that was clicked, with the caret at the end', async () => {
        render(fixture('create-items'));
        await click('Next');
        await clickElement(container.querySelectorAll('.table-card-column-question')[0]);
        const question = container.querySelector('textarea[aria-label="Column 1 question"]') as HTMLTextAreaElement;
        expect(document.activeElement).toBe(question);
        expect(question.selectionStart).toBe(question.value.length);
        await press(question, 'Escape');
        await clickElement(container.querySelectorAll('.table-card-column')[0]);
        const name = container.querySelector('input[aria-label="Column 1 name"]') as HTMLInputElement;
        expect(document.activeElement).toBe(name);
        expect(name.selectionStart).toBe(name.value.length);
    });

    it('adds a dropped paper, and the paper of a dropped attachment', async () => {
        const paper = { id: 5, key: 'PAPER005', libraryID: 1, isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isAnnotation: () => false };
        const pdf = { id: 6, key: 'ATTACH06', libraryID: 1, parentItemID: 7, isRegularItem: () => false, isAttachment: () => true, isNote: () => false, isAnnotation: () => false };
        const parent = { id: 7, key: 'PAPER007', libraryID: 1, isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isAnnotation: () => false };
        const byId: Record<number, unknown> = { 5: paper, 6: pdf, 7: parent };
        (globalThis as any).Zotero.Items = { get: (id: number) => byId[id] ?? false };
        render(fixture('create-items'));
        const zone = container.firstElementChild!;
        await act(async () => {
            zone.dispatchEvent(dragEvent('dragover', { 'zotero/item': '5,6' }));
        });
        expect(container.textContent).toContain('Drop to add 2 items');
        await act(async () => {
            zone.dispatchEvent(dragEvent('drop', { 'zotero/item': '5,6' }));
        });
        expect(mocks.resolveItems).toHaveBeenLastCalledWith(['u-PAPER001', 'u-PAPER002', 'u-PAPER005', 'u-PAPER007']);
        await click('Next');
        expect(doneStep('Sources')).toBe('4 items from 1 source');
    });

    it('refuses a dropped note with the reason, and says which items a mixed drop left out', async () => {
        const paper = { id: 5, key: 'PAPER005', libraryID: 1, isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isAnnotation: () => false };
        const note = { id: 8, key: 'NOTE0008', libraryID: 1, isRegularItem: () => false, isAttachment: () => false, isNote: () => true, isAnnotation: () => false };
        const byId: Record<number, unknown> = { 5: paper, 8: note };
        (globalThis as any).Zotero.Items = { get: (id: number) => byId[id] ?? false };
        render(fixture('create-items'));
        const zone = container.firstElementChild!;
        const refused = dragEvent('drop', { 'zotero/item': '8' });
        vi.useFakeTimers();
        try {
            await act(async () => {
                zone.dispatchEvent(refused);
            });
            expect(container.textContent).toContain('A note cannot be a table row');
            expect(mocks.resolveItems).not.toHaveBeenCalledWith(expect.arrayContaining(['u-NOTE0008']));
            await act(async () => {
                zone.dispatchEvent(dragEvent('drop', { 'zotero/item': '5,8' }));
            });
            expect(container.textContent).toContain('1 item was not added: a note cannot be a table row.');
            expect(mocks.resolveItems).toHaveBeenLastCalledWith(['u-PAPER001', 'u-PAPER002', 'u-PAPER005']);

            // Let the transient error expire while the card and its window are still mounted.
            await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
            expect(container.textContent).not.toContain('A note cannot be a table row');
        } finally {
            vi.useRealTimers();
        }
    });

    it('adds a dropped collection as a source', async () => {
        mocks.resolveLibraryScope.mockResolvedValue({
            resolved: { count: 3, total: 3, truncated: false, without_pdf: 0, sample: [] },
            rows: [],
            name: 'Cash transfers',
        });
        render(fixture('create-items'));
        await act(async () => {
            container.firstElementChild!.dispatchEvent(dragEvent('drop', { 'zotero/collection': '41' }));
        });
        expect(mocks.resolveLibraryScope).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'collection', library_ref: 'u', key: 'CASHTRN2' }),
        );
    });

    it('selects the destination collection in Zotero from its breadcrumb', async () => {
        const revealCollection = vi.fn();
        const revealLibrary = vi.fn();
        setHost({ navigation: { revealCollection, revealLibrary } as any });
        try {
            render(fixture('create-collection-destination'));
            await clickElement(container.querySelector('button[title="Show Cash transfers in Zotero"]'));
            expect(revealCollection).toHaveBeenCalledWith({ library_id: 0, library_ref: 'u', zotero_key: 'CASHTRN2' });
            await clickElement(container.querySelector('button[title="Show My Library in Zotero"]'));
            expect(revealLibrary).toHaveBeenCalledWith(1);
        } finally {
            setHost({});
        }
    });

    it('shows the steps as circles beside the title, and makes way for the title field', async () => {
        render(fixture('create-items'));
        const stepper = () => container.querySelector('.table-card-header [role="group"]');
        const current = () => stepper()?.querySelector('[aria-current="step"]');
        expect(stepper()?.getAttribute('aria-label')).toBe('Step 1 of 2');
        expect(current()?.getAttribute('aria-label')).toBe('Step 1 of 2: Sources, current');
        // A step still to come is a number, not a way to skip ahead.
        expect(stepper()?.querySelector('button')).toBeNull();
        expect(stepper()?.textContent).toBe('12');
        await clickElement(container.querySelector('button[aria-label="Edit title"]'));
        expect(stepper()).toBeNull();
        await press(container.querySelector('input[aria-label="Table title"]')!, 'Escape');
        expect(stepper()).not.toBeNull();
        await click('Next');
        expect(current()?.getAttribute('aria-label')).toBe('Step 2 of 2: Columns, current');
    });

    it('goes back to a completed step from its circle', async () => {
        render(fixture('create-items'));
        await click('Next');
        const done = container.querySelector('.table-card-header button[aria-label^="Step 1 of 2: Sources, done"]');
        expect(done).not.toBeNull();
        await clickElement(done);
        expect(button('Next')).toBeTruthy();
        expect(container.querySelector('.table-card-header [aria-current="step"]')?.getAttribute('aria-label'))
            .toBe('Step 1 of 2: Sources, current');
    });

    it('puts each step\'s add action in its heading, and opens a column added there', async () => {
        render(fixture('create-items'));
        const heading = () => container.querySelector('.table-card-step-head')!;
        expect(heading().textContent).toContain('Add source');
        await click('Next');
        expect(heading().textContent).toContain('Add column');
        const before = container.querySelectorAll('.table-card-column').length;
        await clickElement([...heading().querySelectorAll('button')].find((b) => b.textContent?.includes('Add column'))!);
        expect(container.querySelectorAll('.table-card-column')).toHaveLength(before + 1);
        const name = container.querySelector(`input[aria-label="Column ${before + 1} name"]`);
        expect(name).not.toBeNull();
        expect(document.activeElement).toBe(name);
    });

    it('opens a source on an error that arrives after it was added, and lets it close', async () => {
        let fail: (value: unknown) => void = () => {};
        mocks.resolveLibraryScope.mockReturnValue(new Promise((resolve) => { fail = resolve; }));
        render(fixture('create-items'));
        await act(async () => {
            mocks.target.pickCollection(41);
        });
        const toggles = () => [...container.querySelectorAll('.table-card-source-toggle')] as HTMLButtonElement[];
        expect(toggles()[1].getAttribute('aria-expanded')).toBe('false');
        await act(async () => {
            fail({
                resolved: { count: 0, total: 0, truncated: false, without_pdf: 0, sample: [], error: 'This library is not available.' },
                rows: [],
            });
        });
        expect(toggles()[1].getAttribute('aria-expanded')).toBe('true');
        expect(container.textContent).toContain('This library is not available.');
        await clickElement(toggles()[1]);
        expect(toggles()[1].getAttribute('aria-expanded')).toBe('false');
    });

    it('explains a disabled Create in the footer and leads to the column that needs work', async () => {
        render(fixture('create-items'));
        await click('Next');
        expect(container.querySelector('.table-card-footer [role="alert"]')).toBeNull();
        // An empty column added from the heading blocks Create.
        await clickElement([...container.querySelectorAll('.table-card-step-head button')].find((b) => b.textContent?.includes('Add column'))!);
        await press(document.activeElement!, 'Escape');
        const notice = () => container.querySelector('.table-card-footer [role="alert"]');
        expect(notice()?.textContent).toContain('A column needs a name.');
        expect(button('Create table')!.disabled).toBe(true);
        await click('Show');
        const index = container.querySelectorAll('.table-card-column').length;
        expect(document.activeElement).toBe(container.querySelector(`input[aria-label="Column ${index} name"]`));
    });

    it('leads from a missing title to the title field', async () => {
        const request = { ...fixture('create-items'), title: '' };
        render(request);
        await click('Next');
        expect(container.querySelector('.table-card-footer [role="alert"]')?.textContent).toContain('Add a title.');
        await click('Edit title');
        expect(document.activeElement).toBe(container.querySelector('input[aria-label="Table title"]'));
    });

    it('shows a column\'s type alone in its summary, with removal in the editor', async () => {
        const request = fixture('create-collection-destination');
        render(request);
        await click('Next');
        const first = container.querySelectorAll('.table-card-column')[0];
        expect(first.querySelector('.table-card-type-tag')?.textContent).toBe('Text');
        expect(first.querySelector('button')).toBeNull();
        const before = container.querySelectorAll('.table-card-column').length;
        await clickElement(first);
        await click('Remove');
        expect(container.querySelectorAll('.table-card-column')).toHaveLength(before - 1);
    });

    it('moves to the missing field when the incomplete column is already open', async () => {
        render(fixture('create-items'));
        await click('Next');
        await clickElement([...container.querySelectorAll('.table-card-step-head button')].find((b) => b.textContent?.includes('Add column'))!);
        const index = container.querySelectorAll('.table-card-column').length;
        const name = container.querySelector(`input[aria-label="Column ${index} name"]`) as HTMLInputElement;
        await typeInto(name, 'Region');
        expect(container.querySelector('.table-card-footer [role="alert"]')?.textContent).toContain('Region: Add the question this column asks.');
        // The press on Show starts outside the open editor; the click closes and reopens it.
        const show = button('Show')!;
        await act(async () => {
            show.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            show.click();
        });
        const question = container.querySelector(`textarea[aria-label="Column ${index} question"]`);
        expect(question).not.toBeNull();
        expect(document.activeElement).toBe(question);
    });

    describe('with a cost', () => {
        const prices = { document: 0.2, title_abstract: 0.05 };
        beforeEach(() => {
            (globalThis as any).Zotero.Beaver = { tableFills: { pricing: async () => prices } };
        });
        afterEach(() => {
            delete (globalThis as any).Zotero.Beaver;
        });

        const runOption = () => container.querySelector('.table-card-run-option input') as HTMLInputElement | null;
        const receipt = () => container.querySelector('.table-card-decision .table-card-receipt')?.textContent ?? null;
        const bands = () => [...container.querySelectorAll('.table-card-footer-band')].map((band) => band.textContent ?? '');
        /** The footer's controls row, left to right. */
        const controls = () => [...container.querySelectorAll('.table-card-controls button')].map((b) => b.textContent?.trim());

        it('offers one Create table with a ticked run checkbox and a pinned receipt', async () => {
            render(costedFixture('create-items'));
            // No decision yet on the first step: no checkbox, no price.
            expect(runOption()).toBeNull();
            expect(controls()).toEqual(['Cancel', 'Next']);
            await click('Next');
            expect(controls()).toEqual(['Cancel', 'Back', 'Create table']);
            expect(button('Create only')).toBeUndefined();
            expect(container.querySelector('.table-card-run-option')?.textContent).toBe('Fill the table now');
            expect(runOption()!.checked).toBe(true);
            expect(receipt()).toBe('1 item · 0.2 credits');
            // The standing rate moved behind the info button.
            expect(container.textContent).not.toContain('Charged per item');
            await click('Create table');
            expect(sent[0]).toMatchObject({ approved: true, choice: 'create_and_run', cost: { credits: 0.2 } });
            expect(sent[0]).not.toHaveProperty('estimate_id');
        });

        it('creates without running once the checkbox is unticked, and says nothing is charged', async () => {
            render(costedFixture('create-items'));
            await click('Next');
            await clickElement(runOption());
            expect(runOption()!.checked).toBe(false);
            expect(receipt()).toBe('No table fill charge');
            expect(container.querySelector('button[aria-label="How this is priced"]')).toBeNull();
            // Unticked, the fill's warnings do not apply.
            expect(bands()).toEqual([]);
            await click('Create table');
            expect(sent[0]).toMatchObject({ approved: true, choice: 'create' });
            expect(sent[0]).not.toHaveProperty('cost');
        });

        it('keeps the checkbox as the user left it when the card mounts again', async () => {
            const store = withRunSession();
            render(costedFixture('create-items'), store);
            await click('Next');
            await clickElement(runOption());
            act(() => root?.unmount());
            render(costedFixture('create-items'), store);
            expect(runOption()!.checked).toBe(false);
        });

        it('shows how the papers are read and the rate behind the info button', async () => {
            render({ ...costedFixture('create-items'), cost: { rows: 12, documents: 10, title_abstract: 2, no_input: 0, credits: 2.1 } });
            await click('Next');
            expect(receipt()).toBe('12 items · 2.1 credits');
            const info = container.querySelector('button[aria-label="How this is priced"]') as HTMLButtonElement;
            expect(info.getAttribute('aria-expanded')).toBe('false');
            await clickElement(info);
            const popover = container.querySelector('[role="dialog"][aria-label="How this is priced"]');
            const rows = [...popover!.querySelectorAll('.table-card-pricing-rows > span')].map((cell) => cell.textContent);
            expect(rows).toEqual(['Full text', '10 items', '0.2 each', 'Title and abstract only', '2 items', '0.05 each']);
            expect(popover?.textContent).toContain('Total for all items · 2.1 credits');
            expect(popover?.textContent).toContain('Table fills are charged separately from chat. Failed items are free.');
            expect(info.getAttribute('aria-expanded')).toBe('true');
            // Escape closes it and gives focus back to the button.
            await press(document.activeElement ?? document.body, 'Escape');
            expect(container.querySelector('[role="dialog"]')).toBeNull();
            expect(document.activeElement).toBe(info);
            // A press outside closes it too.
            await clickElement(info);
            await act(async () => {
                document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            });
            expect(container.querySelector('[role="dialog"]')).toBeNull();
        });

        it('keeps the info popover open while an IME composing text owns Escape', async () => {
            render({ ...costedFixture('create-items'), cost: { rows: 12, documents: 10, title_abstract: 2, no_input: 0, credits: 2.1 } });
            await click('Next');
            await clickElement(container.querySelector('button[aria-label="How this is priced"]'));
            await act(async () => {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
            });
            expect(container.querySelector('[role="dialog"]')).not.toBeNull();
        });

        it('gives papers without full text a line of their own, only when there are some', async () => {
            render(costedFixture('create-items'));
            await click('Next');
            // The fixture's one unreadable paper.
            expect(bands()).toEqual(['1 item has no full text or abstract and is skipped.']);
            act(() => root?.unmount());
            render({ ...costedFixture('create-items'), cost: { rows: 12, documents: 10, title_abstract: 2, no_input: 0, credits: 2.1 } });
            await click('Next');
            expect(bands()).toEqual(['2 items have no full text and are read from their abstracts.']);
            act(() => root?.unmount());
            render({ ...costedFixture('create-items'), cost: { rows: 12, documents: 12, title_abstract: 0, no_input: 0, credits: 2.4 } });
            await click('Next');
            expect(bands()).toEqual([]);
        });

        it('warns when the balance does not reach, with a way to add credits', async () => {
            render({ ...costedFixture('create-items'), cost: { rows: 46, documents: 46, title_abstract: 0, no_input: 0, credits: 9.2 } });
            await click('Next');
            // A short balance is a status; only one that cannot fill anything is an alert.
            const warning = container.querySelector('.table-card-footer-band-error[role="status"]');
            // This backend takes no limit: the fill can only stop partway.
            expect(warning?.textContent).toContain('This fill needs 9.2 credits and you have 6. It stops when your credits run out.');
            expect(container.querySelector('.table-card-run-option')?.textContent).toBe('Fill the table now');
            await click('Add credits');
            expect(mocks.openPreferencesWindow).toHaveBeenCalledWith('billing');
            // Creating without the fill costs nothing, so the warning goes.
            await clickElement(runOption());
            expect(container.querySelector('.table-card-footer-band')).toBeNull();
        });

        it('runs only the part a short balance pays for, as the decision row says', async () => {
            const request = costedFixture('create-trial');
            render({ ...request, cost: { rows: 46, documents: 46, title_abstract: 0, no_input: 0, credits: 9.2 } });
            await click('Next');
            // One band, red, with the way to credits; no fill action in it.
            expect(bands()).toEqual(['Your 6 credits cover the first 30 of 46 items. The rest can be filled once you add credits.Add credits']);
            expect(container.querySelector('.table-card-run-option')?.textContent).toBe('Fill the first 30 items now');
            expect(receipt()).toBe('30 of 46 items · up to 6 credits');
            // Thirty rows: the five-row trial still fits.
            expect(controls()).toEqual(['Cancel', 'Back', 'Try 5 first', 'Create table']);
            await click('Create table');
            expect(sent).toHaveLength(1);
            expect(sent[0]).toMatchObject({ choice: 'create_and_run', limit: 30 });
            expect(sent[0]).not.toHaveProperty('trial');
        });

        it('offers Try 5 first beside Create table for a large fill, and sends the trial', async () => {
            const { request, reply } = read('create-trial');
            render(request);
            await click('Next');
            expect(bands()).toEqual([]);
            expect(controls()).toEqual(['Cancel', 'Back', 'Try 5 first', 'Create table']);
            await click('Try 5 first');
            expect(sent).toEqual([reply]);
        });

        it('leaves the trial out for a small fill, a run left unticked, or a balance that cannot finish it', async () => {
            const request = costedFixture('create-trial');
            render({ ...request, cost: { rows: 12, documents: 12, title_abstract: 0, no_input: 0, credits: 2.4 } });
            await click('Next');
            expect(controls()).toEqual(['Cancel', 'Back', 'Create table']);
            act(() => root?.unmount());
            render(request);
            await click('Next');
            await clickElement(runOption());
            expect(controls()).toEqual(['Cancel', 'Back', 'Create table']);
            act(() => root?.unmount());
            mocks.balance = 0.6;
            try {
                render(request);
                await click('Next');
                expect(container.querySelector('.table-card-run-option')?.textContent).toBe('Fill the first 3 items now');
                expect(controls()).toEqual(['Cancel', 'Back', 'Create table']);
            } finally {
                mocks.balance = 6;
            }
        });

        it('warns in red when the balance cannot pay for one item, and still creates and fills as ticked', async () => {
            mocks.balance = 0;
            try {
                render(costedFixture('create-trial'));
                await click('Next');
                const warning = container.querySelector('.table-card-footer-band-error')!;
                expect(warning.textContent).toBe('Filling costs 0.2 credits per item. You have 0 credits.Get credits');
                expect(controls()).toEqual(['Cancel', 'Back', 'Create table']);
                await click('Create table');
                expect(sent[0].choice).toBe('create_and_run');
            } finally {
                mocks.balance = 6;
            }
        });

        it('in a short window, scrolls the fill warnings with the step and keeps the decision pinned', async () => {
            mocks.shortWindow = true;
            try {
                render({ ...costedFixture('create-items'), cost: { rows: 46, documents: 44, title_abstract: 2, no_input: 0, credits: 9.2 } });
                await click('Next');
                const footer = container.querySelector('.table-card-footer')!;
                // One band: the short balance, in red.
                const inBody = container.querySelectorAll('.table-card-body .table-card-body-bands .table-card-footer-band');
                expect(inBody).toHaveLength(1);
                expect(inBody[0].className).toContain('table-card-footer-band-error');
                expect(footer.querySelector('.table-card-footer-band')).toBeNull();
                expect(footer.querySelector('.table-card-decision')).not.toBeNull();
            } finally {
                mocks.shortWindow = false;
            }
        });

        it('replaces the decision with the blocker and leads to the part that needs the fix', async () => {
            mocks.resolveLibraryScope.mockResolvedValue({
                resolved: { count: 1, total: 1, truncated: false, without_pdf: 0, sample: [] },
                rows: [{ item_id: 'g5-LABPAPR1', display_name: 'L1' }],
            });
            (globalThis as any).Zotero.Collections = {
                get: (id: number) => (id === 42 ? { id: 42, key: 'LABCOLL1', libraryID: 5, name: 'Lab papers' } : false),
                getByLibraryAndKey: () => false,
            };
            const store = withRunSession();
            store.set(searchableLibraryIdsAtom, [5]);
            render(costedFixture('create-items'), store);
            await act(async () => { mocks.target.pickCollection(42); });
            await click('Next');
            expect(container.querySelector('.table-card-footer-band[role="alert"]')?.textContent).toContain('My Library cannot hold the table');
            expect(container.querySelector('.table-card-decision')).toBeNull();
            expect(button('Create table')!.disabled).toBe(true);
            await click('Edit sources');
            expect(container.querySelector('.table-card-step-head')?.textContent).toContain('Sources');
        });

        it('holds the run while an edit cannot be priced; unticked, the table can still be created', async () => {
            (globalThis as any).Zotero.Beaver = { tableFills: { pricing: () => Promise.reject(new Error('offline')) } };
            mocks.resolveLibraryScope.mockResolvedValue({
                resolved: { count: 40, total: 40, truncated: false, without_pdf: 4, sample: [] },
                rows: Array.from({ length: 40 }, (_, i) => ({ item_id: `u-COLL${String(i).padStart(4, '0')}`, display_name: `C${i}` })),
                name: 'Cash transfers',
            });
            render(costedFixture('create-items'));
            await act(async () => {
                mocks.target.pickCollection(41);
            });
            await click('Next');
            expect(receipt()).toBe('Waiting for the price');
            expect(button('Create table')!.disabled).toBe(true);
            expect(button('Create table')!.title).toBe('Waiting for the price of the fill');
            await click('Create table');
            expect(sent).toEqual([]);
            await clickElement(runOption());
            expect(button('Create table')!.disabled).toBe(false);
            await click('Create table');
            expect(sent[0]).toMatchObject({ choice: 'create' });
        });

        it('asks for the prices again after a failure, and the run comes back', async () => {
            vi.useFakeTimers();
            try {
                let calls = 0;
                (globalThis as any).Zotero.Beaver = {
                    tableFills: { pricing: () => (++calls === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(prices)) },
                };
                mocks.resolveLibraryScope.mockResolvedValue({
                    resolved: { count: 40, total: 40, truncated: false, without_pdf: 4, sample: [] },
                    rows: Array.from({ length: 40 }, (_, i) => ({ item_id: `u-COLL${String(i).padStart(4, '0')}`, display_name: `C${i}` })),
                    name: 'Cash transfers',
                });
                render(costedFixture('create-items'));
                await act(async () => {
                    mocks.target.pickCollection(41);
                });
                await click('Next');
                expect(button('Create table')!.disabled).toBe(true);
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(5_000);
                });
                expect(calls).toBeGreaterThanOrEqual(2);
                expect(button('Create table')!.disabled).toBe(false);
            } finally {
                vi.useRealTimers();
            }
        });

        it('after a source edit, offers the trial only when the balance can finish it', async () => {
            mocks.resolveLibraryScope.mockResolvedValue({
                resolved: { count: 40, total: 40, truncated: false, without_pdf: 4, sample: [] },
                rows: Array.from({ length: 40 }, (_, i) => ({ item_id: `u-COLL${String(i).padStart(4, '0')}`, display_name: `C${i}` })),
                name: 'Cash transfers',
            });
            render(costedFixture('create-trial'));
            await act(async () => {
                mocks.target.pickCollection(41);
            });
            await click('Next');
            expect(receipt()).toMatch(/^Up to /);
            expect(controls()).toEqual(['Cancel', 'Back', 'Try 5 first', 'Create table']);
            act(() => root?.unmount());
            mocks.balance = 0.4;
            try {
                render(costedFixture('create-trial'));
                await act(async () => {
                    mocks.target.pickCollection(41);
                });
                await click('Next');
                // The estimate warns of nothing yet, but a trial of 5 would run out.
                expect(controls()).toEqual(['Cancel', 'Back', 'Create table']);
            } finally {
                mocks.balance = 6;
            }
        });

        it('computes the cost on the card after a source edit, as an upper bound', async () => {
            mocks.resolveLibraryScope.mockResolvedValue({
                resolved: { count: 40, total: 40, truncated: false, without_pdf: 4, sample: [] },
                rows: Array.from({ length: 40 }, (_, i) => ({ item_id: `u-COLL${String(i).padStart(4, '0')}`, display_name: `C${i}` })),
                name: 'Cash transfers',
            });
            render(costedFixture('create-items'));
            await act(async () => {
                mocks.target.pickCollection(41);
            });
            await click('Next');
            expect(button('Create table')!.disabled).toBe(false);
            expect(receipt()).toBe('Up to 42 items · 7.65 credits');
            // An estimate makes no claim about which papers lack full text.
            expect(bands()).toEqual([]);
            await clickElement(container.querySelector('button[aria-label="How this is priced"]'));
            expect(container.querySelector('[role="dialog"]')?.textContent).toContain('Estimated fill total · 7.65 credits');
            await click('Create table');
            // The reply names the cost the card showed: the fill's ceiling.
            expect(sent[0]).toMatchObject({ choice: 'create_and_run', cost: { rows: 42, credits: 7.65 } });
        });

        it('holds the answer while the run reconnects: the decision goes quiet and Stop takes its place', async () => {
            const onStop = vi.fn();
            const request = costedFixture('create-items');
            // The card was answered up to its last step before the connection dropped.
            const store = withRunSession();
            store.set(tableCardDraftsAtom, new Map([[request.card_id, { ...initialTableCardDraft(request), step: 'columns' as const }]]));
            sent = [];
            act(() => {
                root = createRoot(container);
                root.render(
                    React.createElement(
                        Provider,
                        { store },
                        React.createElement(TableCard, {
                            request,
                            onSubmit: (r: WSTableCardResponse) => sent.push(r),
                            disabled: true,
                            heldCaption: 'You can answer as soon as Beaver reconnects.',
                            onStop,
                        }),
                    ),
                );
            });
            expect(bands()).toEqual(['You can answer as soon as Beaver reconnects.']);
            // The decision stays in view, quiet; Back and Create table make way for Stop.
            expect(container.querySelector('.table-card-decision-held')).not.toBeNull();
            expect(runOption()!.disabled).toBe(true);
            expect(receipt()).toBe('1 item · 0.2 credits');
            expect(controls()).toEqual(['Cancel', 'Stop']);
            expect(button('Cancel')!.disabled).toBe(true);
            await click('Stop');
            expect(onStop).toHaveBeenCalled();
        });
    });

    describe('the fill card', () => {
        const controls = () => [...container.querySelectorAll('.table-card-controls button')].map((b) => b.textContent?.trim());
        function renderFill(
            request: WSTableFillCardRequest,
            props: { disabled?: boolean; heldCaption?: string; onStop?: () => void } = {},
        ) {
            sent = [];
            act(() => {
                root = createRoot(container);
                root.render(
                    React.createElement(
                        Provider,
                        { store: withRunSession() },
                        React.createElement(TableFillCard, { request, onSubmit: (r: WSTableCardResponse) => sent.push(r), ...props }),
                    ),
                );
            });
        }

        it('shows the columns as the create card does, the receipt, and Fill table', async () => {
            const { request, reply } = read('fill-with-credits');
            const opened: unknown[] = [];
            setHost({ navigation: { openTable: async (key: string) => { opened.push(key); return { ok: true }; } } } as any);
            renderFill(request);
            expect(container.textContent).toContain('Comparison');
            // Each column is a read-only summary: header, type, question, options.
            const columns = Array.from(container.querySelectorAll('.table-card-column'));
            expect(columns).toHaveLength(2);
            expect(columns[0].textContent).toContain('Sample size');
            expect(columns[0].textContent).toContain('How many participants?');
            // Read only, so nothing is clamped or cut to a preview.
            expect(columns[0].querySelector('.table-card-column-question-full')).not.toBeNull();
            expect(columns[1].querySelector('.table-card-options-all')).not.toBeNull();
            expect(columns[1].textContent).toContain('What is the study design?');
            expect(Array.from(columns[1].querySelectorAll('.table-card-option')).map((chip) => chip.textContent)).toEqual([
                'RCT',
                'Observational',
            ]);
            expect(container.querySelector('.table-card-column[role="button"]')).toBeNull();
            // The decision row: what Fill table covers, and the receipt.
            expect(container.querySelector('.table-card-decision-label')?.textContent).toBe('Fill 2 columns');
            expect(container.querySelector('.table-card-receipt')?.textContent).toBe('32 items · 6.1 credits');
            // One band: the balance (6) does not cover the plan, in red. The two
            // items without full text wait for a band of their own until it does.
            const bands = Array.from(container.querySelectorAll('.table-card-footer-band'));
            expect(bands).toHaveLength(1);
            expect(bands[0].className).toContain('table-card-footer-band-error');
            // This backend takes no limit: the fill can only stop partway.
            expect(bands[0].textContent).toContain('This fill needs 6.1 credits and you have 6. It stops when your credits run out.');
            expect(bands[0].textContent).toContain('Add credits');
            expect(controls()).toEqual(['Cancel', 'Fill table']);
            await click('Add credits');
            expect(mocks.openPreferencesWindow).toHaveBeenCalledWith('billing');
            // Nothing on it is editable.
            expect(container.querySelector('input, textarea')).toBeNull();
            await click('Open table');
            expect(opened).toEqual(['u-TABLE222']);
            await click('Fill table');
            expect(sent).toEqual([{ type: 'table_card_response', card_id: reply.card_id, approved: true, choice: 'fill' }]);
        });

        it('shows every option of a category column, past the create card\'s preview', () => {
            const { request } = read('fill-with-credits');
            const labels = ['RCT', 'Cohort', 'Case-control', 'Cross-sectional', 'Qualitative'];
            const columns = [{ ...request.columns[1], options: labels.map((label) => ({ label })) }];
            renderFill({ ...request, columns });
            expect(Array.from(container.querySelectorAll('.table-card-option')).map((chip) => chip.textContent)).toEqual(labels);
            expect(container.textContent).not.toContain('+1');
        });

        it('in a short window, scrolls its warnings with the columns but keeps the held band pinned', () => {
            const { request } = read('fill-with-credits');
            mocks.shortWindow = true;
            try {
                renderFill(request);
                const footer = container.querySelector('.table-card-footer')!;
                expect(container.querySelectorAll('.table-card-body .table-card-body-bands .table-card-footer-band')).toHaveLength(1);
                expect(footer.querySelector('.table-card-footer-band')).toBeNull();
                expect(footer.querySelector('.table-card-decision')).not.toBeNull();
                act(() => root?.unmount());
                renderFill(request, { disabled: true, heldCaption: 'You can answer as soon as Beaver reconnects.', onStop: () => {} });
                expect(container.querySelector('.table-card-footer .table-card-footer-band-pending')).not.toBeNull();
                expect(container.querySelector('.table-card-body-bands')).toBeNull();
            } finally {
                mocks.shortWindow = false;
            }
        });

        it('opens the pricing popover from the receipt', async () => {
            const { request } = read('fill-with-credits');
            renderFill(request);
            await clickElement(container.querySelector('.table-card-receipt-info'));
            const popover = container.querySelector('.table-card-pricing-popover');
            expect(popover?.textContent).toContain('Full text');
            expect(popover?.textContent).toContain('Title and abstract only');
            expect(popover?.textContent).toContain('Total for all items · 6.1 credits');
            expect(popover?.textContent).toContain('Table fills are charged separately from chat. Failed items are free.');
        });

        it('while the answer is held, shows why and offers Stop in place of Fill table', async () => {
            const { request } = read('fill-with-credits');
            const onStop = vi.fn();
            renderFill(request, { disabled: true, heldCaption: 'You can answer as soon as Beaver reconnects.', onStop });
            expect(container.querySelector('.table-card-footer-band-pending')?.textContent).toContain('as soon as Beaver reconnects');
            // The held band replaces the warnings.
            expect(container.querySelector('.table-card-footer-band-error')).toBeNull();
            expect(button('Fill table')).toBeUndefined();
            await click('Stop');
            expect(onStop).toHaveBeenCalled();
            expect(sent).toEqual([]);
        });

        it('says a changed column reads every paper again, and approves only the trial with Try 5 first', async () => {
            const { request, reply } = read('fill-trial');
            renderFill(request);
            const bands = Array.from(container.querySelectorAll('.table-card-footer-band')).map((band) => band.textContent);
            expect(bands).toEqual([
                'Each paper is read again, so filling one column costs as much as filling all of them. Finish your column changes first, then try 5 rows to check the answers.',
            ]);
            expect(controls()).toEqual(['Cancel', 'Try 5 first', 'Fill table']);
            expect(button('Try 5 first')!.className).toContain('variant-outline');
            await click('Try 5 first');
            expect(sent).toEqual([reply]);
            // One answer per card.
            expect(button('Fill table')!.disabled).toBe(true);
        });

        it('shows one band: the short balance over the refill alert, the refill alert over items without full text', () => {
            const { request } = read('fill-trial');
            const mixed = { ...request, cost: { rows: 26, documents: 20, title_abstract: 6, no_input: 0, credits: 4.3 } };
            renderFill(mixed);
            expect([...container.querySelectorAll('.table-card-footer-band')].map((band) => band.textContent)).toEqual([
                'Each paper is read again, so filling one column costs as much as filling all of them. Finish your column changes first, then try 5 rows to check the answers.',
            ]);
            act(() => root?.unmount());
            mocks.balance = 2;
            try {
                renderFill(mixed);
                const shown = container.querySelectorAll('.table-card-footer-band');
                expect(shown).toHaveLength(1);
                expect(shown[0].className).toContain('table-card-footer-band-error');
                // Without the alert beside it, the trial is quiet again.
                expect(button('Try 5 first')!.className).toContain('variant-ghost-secondary');
            } finally {
                mocks.balance = 6;
            }
        });

        it('fills the whole plan with Fill table when a trial is on offer', async () => {
            const { request } = read('fill-trial');
            renderFill(request);
            await click('Fill table');
            expect(sent).toEqual([{ type: 'table_card_response', card_id: request.card_id, approved: true, choice: 'fill' }]);
        });

        it('without a trial on offer, leaves it out of the alert and the controls', () => {
            const { request } = read('fill-trial');
            renderFill({ ...request, trial_rows: null });
            expect(container.querySelector('.table-card-footer-band')?.textContent).toBe(
                'Each paper is read again, so filling one column costs as much as filling all of them. Finish your column changes first.',
            );
            expect(controls()).toEqual(['Cancel', 'Fill table']);
        });

        it('keeps the trial quiet, without the alert, on a fill that reads no answered paper again', () => {
            const { request } = read('fill-trial');
            renderFill({ ...request, rereads: 0 });
            expect(container.querySelector('.table-card-footer-band')).toBeNull();
            expect(button('Try 5 first')!.className).toContain('variant-ghost-secondary');
        });

        it('fills only the part a short balance pays for with its primary button', async () => {
            const { request, reply } = read('fill-limit');
            mocks.balance = 1.45;
            try {
                renderFill(request);
                const band = container.querySelector('.table-card-footer-band-error')!;
                // Every row priced as a document (6.1 / 30 at most), the balance surely pays for 7 rows.
                expect(band.textContent).toContain('Your 1.45 credits cover the first 7 of 32 items. The rest can be filled once you add credits.');
                expect(container.querySelector('.table-card-receipt')?.textContent).toBe('7 of 32 items · up to 1.42 credits');
                expect(controls()).toEqual(['Cancel', 'Try 5 first', 'Fill 7 of 32']);
                await click('Fill 7 of 32');
                expect(sent).toEqual([reply]);
            } finally {
                mocks.balance = 6;
            }
        });

        it('drops a trial the balance cannot finish', () => {
            const { request } = read('fill-limit');
            mocks.balance = 1;
            try {
                renderFill(request);
                expect(controls()).toEqual(['Cancel', 'Fill 4 of 32']);
            } finally {
                mocks.balance = 6;
            }
        });

        it('offers the way to credits in place of Fill when the balance cannot pay for one item', async () => {
            const { request } = read('fill-limit');
            mocks.balance = 0.01;
            try {
                renderFill(request);
                // Before the prices are known a mixed fill might still pay for an abstract.
                expect(controls()).toContain('Fill table');
                (globalThis as any).Zotero.Beaver = { tableFills: { pricing: async () => ({ document: 0.2, title_abstract: 0.05 }) } };
                act(() => root?.unmount());
                await act(async () => renderFill(request));
                const band = container.querySelector('.table-card-footer-band-error');
                expect(band?.textContent).toBe('Filling costs 0.2 credits per full document or 0.05 credits for title and abstract only. You have 0.01 credits.');
                expect(band?.getAttribute('role')).toBe('alert');
                expect(controls()).toEqual(['Cancel', 'Add credits']);
                await click('Add credits');
                expect(mocks.openPreferencesWindow).toHaveBeenCalledWith('billing');
                expect(sent).toEqual([]);
            } finally {
                mocks.balance = 6;
                delete (globalThis as any).Zotero.Beaver;
            }
        });

        it('declines with instructions from the cancel view', async () => {
            const { request, reply } = read('fill-declined');
            renderFill(request);
            await click('Cancel');
            await typeInto(instructionsField(), 'Try three papers first');
            await click('Send');
            expect(sent).toEqual([reply]);
        });
    });
});
