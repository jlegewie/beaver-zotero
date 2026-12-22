import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Action, ActionTargetType } from '@beaver/agent-core/types/actions';

// Atom identity sentinels for the mocked store (see promptVariablesCollections.test.ts).
const {
    LIBRARY_VIEW_ATOM,
    SEARCHABLE_ATOM,
    SELECTED_ITEMS_ATOM,
    NOTE_ITEM_ATOM,
    READER_ATTACHMENT_ATOM,
    state,
} = vi.hoisted(() => ({
    LIBRARY_VIEW_ATOM: { __atom: 'libraryView' },
    SEARCHABLE_ATOM: { __atom: 'searchableLibraryIds' },
    SELECTED_ITEMS_ATOM: { __atom: 'selectedItems' },
    NOTE_ITEM_ATOM: { __atom: 'noteItem' },
    READER_ATTACHMENT_ATOM: { __atom: 'readerAttachment' },
    state: new Map<unknown, unknown>(),
}));

vi.mock('../../../react/store', () => ({
    store: { get: (a: unknown) => state.get(a) },
}));
vi.mock('../../../react/atoms/zoteroContext', () => ({
    libraryViewAtom: LIBRARY_VIEW_ATOM,
    selectedZoteroItemsAtom: SELECTED_ITEMS_ATOM,
    currentNoteItemAtom: NOTE_ITEM_ATOM,
}));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: SEARCHABLE_ATOM }));
vi.mock('../../../react/atoms/messageComposition', () => ({
    currentReaderAttachmentAtom: READER_ATTACHMENT_ATOM,
}));
vi.mock('../../../react/utils/readerUtils', () => ({ getCurrentReader: () => null }));
vi.mock('../../../src/utils/agentItemSupport', () => ({
    agentItemFilter: () => true,
    isAgentSupportedItem: () => true,
}));
vi.mock('../../../src/utils/zoteroUtils', () => ({ safeIsInTrash: () => false }));
vi.mock('../../../react/utils/sourceUtils', () => ({ getDisplayNameFromItem: () => 'Mock Item' }));

import { computeActionGroups, primaryActionGroup, type ActionContext } from '../../../react/utils/actionVisibility';
import { homeActionUnavailableReason } from '../../../react/utils/homeActions';
import { resolveTargetContext } from '../../../react/utils/promptVariables';
import { sendTargetType, neededTargetsText } from '../../../react/utils/sendTargets';

let nextId = 1;

function attachment(extra: Record<string, unknown> = {}): Zotero.Item {
    return {
        id: nextId++,
        libraryID: 1,
        key: `K${nextId}`,
        parentItem: undefined,
        isRegularItem: () => false,
        isAttachment: () => true,
        isNote: () => false,
        getItemTypeIconName: () => 'attachmentSnapshot',
        getDisplayTitle: () => 'Research Overview',
        ...extra,
    } as unknown as Zotero.Item;
}

/** A stored research table: a top-level HTML snapshot with a `beaver://table/` URL. */
const table = () => attachment({
    attachmentContentType: 'text/html',
    attachmentLinkMode: 1,
    isTopLevelItem: () => true,
    getField: (field: string) => (field === 'url' ? 'beaver://table/T1' : ''),
});

const paper = () => ({
    id: nextId++,
    libraryID: 1,
    isRegularItem: () => true,
    isAttachment: () => false,
    isNote: () => false,
    getAttachments: () => [],
    getItemTypeIconName: () => 'journalArticle',
}) as unknown as Zotero.Item;

const action = (id: string, targets: ActionTargetType[], extra: Partial<Action> = {}): Action =>
    ({ id, title: id, text: `prompt ${id}`, targets, ...extra });

const SUMMARIZE = action('summarize', ['items', 'attachment']);
const ANNOTATE = action('annotate', ['attachment']);
const FIND_PAPERS = action('find-papers', ['table', 'collection', 'global']);
const REVIEW = action('review', ['items', 'table', 'collection', 'global'], { multipleItems: true });
const ORGANIZE = action('organize', ['global']);
const ACTIONS = [SUMMARIZE, ANNOTATE, FIND_PAPERS, REVIEW, ORGANIZE];

function context(overrides: Partial<ActionContext['zotero']>, manualItems: Zotero.Item[] = []): ActionContext {
    return {
        zotero: {
            type: 'library',
            readerAttachment: null,
            noteItem: null,
            selectedItems: [],
            libraryView: { selectedCollections: [], selectedViews: [], selectedRowCount: 0 },
            ...overrides,
        } as unknown as ActionContext['zotero'],
        manualItems,
    };
}

const ids = (actions: Action[] | undefined) => (actions ?? []).map(a => a.id);

beforeEach(() => {
    state.clear();
    state.set(SELECTED_ITEMS_ATOM, []);
    state.set(NOTE_ITEM_ATOM, null);
    state.set(READER_ATTACHMENT_ATOM, null);
    state.set(SEARCHABLE_ATOM, [1]);
    (globalThis as any).Zotero.Attachments = { LINK_MODE_IMPORTED_URL: 1 };
});

describe('actions for a table open in its tab', () => {
    const tableTab = () => context({ type: 'reader', readerAttachment: table() } as any);

    it('lists only table actions, with no paper or file actions', () => {
        const group = primaryActionGroup(computeActionGroups(ACTIONS, tableTab()));
        expect(group?.id).toBe('reader');
        expect(ids(group?.actions)).toEqual(['find-papers', 'review']);
    });

    it('names the table with its own icon and calls it a table', () => {
        const group = primaryActionGroup(computeActionGroups(ACTIONS, tableTab()));
        expect(group?.label).toBe('Research Overview');
        expect(group?.subject).toBe('this table');
        expect(group?.tablesOnly).toBe(true);
        expect(group?.iconInfo).toEqual({ type: 'table' });
    });

    it('binds a picked action to the table', () => {
        const group = primaryActionGroup(computeActionGroups(ACTIONS, tableTab()))!;
        expect(group.bind(FIND_PAPERS).targetType).toBe('table');
        expect(group.bind(REVIEW).targetType).toBe('table');
    });

    it('keeps general actions under General, without the table actions', () => {
        const general = computeActionGroups(ACTIONS, tableTab()).find(g => g.id === 'global');
        expect(ids(general?.actions)).toEqual(['organize']);
    });

    it('still offers file actions for an ordinary web snapshot', () => {
        const snapshot = attachment();
        const group = primaryActionGroup(computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: snapshot } as any)));
        expect(ids(group?.actions)).toEqual(['summarize', 'annotate']);
        expect(group?.subject).toBe('this file');
    });
});

describe('an open file, table or note that is also attached', () => {
    it('lists an open table once, not again as attached', () => {
        const t = table();
        const groups = computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: t } as any, [t]));
        expect(groups.map(g => g.id)).toEqual(['reader', 'global']);
    });

    it('lists an open file once, also when a paper action attached it with its paper', () => {
        const parent = paper();
        const pdf = attachment({ getItemTypeIconName: () => 'attachmentPDF', parentItem: parent, parentItemID: parent.id });
        for (const attached of [[pdf], [parent, pdf]]) {
            const groups = computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: pdf } as any, attached));
            expect(groups.map(g => g.id)).toEqual(['reader', 'global']);
        }
    });

    it('keeps the whole attached group, open file included, once something else is attached', () => {
        const pdf = attachment({ getItemTypeIconName: () => 'attachmentPDF' });
        const other = attachment({ getItemTypeIconName: () => 'attachmentPDF', getDisplayTitle: () => 'Other' });
        const compare = action('compare', ['items', 'attachment'], { multipleItems: true });
        const groups = computeActionGroups([compare], context({ type: 'reader', readerAttachment: pdf } as any, [pdf, other]));
        const attached = groups.find(g => g.id === 'manual');
        expect(attached?.label).toBe('2 attached attachments');
        expect(ids(attached?.actions)).toEqual(['compare']);
    });

    it('lists an open note once', () => {
        const note = { id: nextId++, libraryID: 1, key: 'NOTE0001', isRegularItem: () => false, isAttachment: () => false, isNote: () => true, isInTrash: () => false, getNoteTitle: () => 'My note' } as unknown as Zotero.Item;
        const groups = computeActionGroups([action('note-action', ['note'])], context({ type: 'note', noteItem: note } as any, [note]));
        expect(groups.map(g => g.id)).toEqual(['note']);
    });
});

describe('actions for attached or selected tables', () => {
    it('labels an attached table by kind', () => {
        const group = computeActionGroups(ACTIONS, context({}, [table(), table()])).find(g => g.id === 'manual');
        expect(group?.label).toBe('2 attached tables');
        expect(group?.subject).toBe('these tables');
        expect(ids(group?.actions)).toEqual(['find-papers', 'review']);
    });

    it('offers paper and table actions for papers selected with a table', () => {
        const group = computeActionGroups(ACTIONS, context({ type: 'items_selected', selectedItems: [paper(), table()] } as any))
            .find(g => g.id === 'selected');
        expect(ids(group?.actions)).toEqual(['summarize', 'find-papers', 'review']);
        expect(group?.tablesOnly).toBe(false);
        expect(group?.subject).toBe('these items');
    });
});

describe('home buttons while the tray names a table', () => {
    const groups = () => computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: table() } as any));

    it('runs a table action on the table', () => {
        expect(homeActionUnavailableReason(FIND_PAPERS, { groups: groups(), plusToolsAccess: { status: 'ready', model: 'beaver' } as any })).toBeNull();
    });

    it('says a file action does not work on the table', () => {
        const reason = homeActionUnavailableReason(ANNOTATE, { groups: groups(), plusToolsAccess: { status: 'ready', model: 'beaver' } as any });
        expect(reason).toBe("Doesn't work on this table. Open a file, or select a paper that has one, to use this action.");
    });
});

describe('resolving a table target', () => {
    it('attaches the table open in its tab', () => {
        const t = table();
        state.set(READER_ATTACHMENT_ATOM, t);
        expect(resolveTargetContext('table').items).toEqual([t]);
    });

    it('never attaches the open table to a paper or file action, nor the library selection behind it', () => {
        state.set(READER_ATTACHMENT_ATOM, table());
        state.set(SELECTED_ITEMS_ATOM, [paper()]);
        expect(resolveTargetContext('attachment').items).toEqual([]);
        expect(resolveTargetContext('items').items).toEqual([]);
    });

    it('attaches only the selected tables from a library selection', () => {
        const t = table();
        state.set(SELECTED_ITEMS_ATOM, [paper(), t]);
        expect(resolveTargetContext('table').items).toEqual([t]);
    });

    it('attaches nothing for a table action while a file is open', () => {
        state.set(READER_ATTACHMENT_ATOM, attachment());
        expect(resolveTargetContext('table').items).toEqual([]);
    });
});

describe('send-time target for a table action', () => {
    it('keeps the table target while something is attached', () => {
        expect(sendTargetType('table', FIND_PAPERS.targets, { collection: false, items: true })).toBe('table');
    });

    it('falls back to a topic once the table is removed', () => {
        expect(sendTargetType('table', FIND_PAPERS.targets, { collection: false, items: false })).toBe('global');
    });

    it('names a table among what an action can run on', () => {
        expect(neededTargetsText(['table', 'collection'])).toBe('a collection or a table');
    });
});
