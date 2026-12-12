import { describe, it, expect, vi } from 'vitest';
import { Action } from '@beaver/agent-core/types/actions';

// Stub the leaf modules with import-time side effects (see categoryGroups.test.ts).
vi.mock('../../../src/utils/agentItemSupport', () => ({
    agentItemFilter: () => true,
    isAgentSupportedItem: () => true,
}));
vi.mock('../../../src/utils/zoteroUtils', () => ({ safeIsInTrash: () => false }));
vi.mock('../../../react/utils/sourceUtils', () => ({ getDisplayNameFromItem: () => 'Mock Item' }));

import { computeActionGroups, primaryActionGroup, type ActionContext } from '../../../react/utils/actionVisibility';

function unloadedDataError(): Error {
    const error = new Error("Item data not loaded and field 'title' not set for item 3/46GA3WJK");
    error.name = 'UnloadedDataException';
    return error;
}

/** An attachment from a library that has not been opened: only primary data is loaded. */
function unloadedAttachment(): Zotero.Item {
    return {
        libraryID: 3,
        key: '46GA3WJK',
        isRegularItem: () => false,
        isAttachment: () => true,
        isNote: () => false,
        getItemTypeIconName: () => 'attachmentPDF',
        getDisplayTitle: () => { throw unloadedDataError(); },
    } as unknown as Zotero.Item;
}

const ACTIONS: Action[] = [{ id: 'summarize', title: 'Summarize', text: 'prompt', targets: ['attachment'] }];

function context(overrides: Partial<ActionContext['zotero']>, manualItems: Zotero.Item[]): ActionContext {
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

describe('action group labels for items whose data is not loaded', () => {
    it('labels an attached item generically instead of throwing', () => {
        const groups = computeActionGroups(ACTIONS, context({}, [unloadedAttachment()]));
        expect(groups.find(g => g.id === 'manual')?.label).toBe('Attachment (attached)');
    });

    it('labels the reader attachment generically instead of throwing', () => {
        const groups = computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: unloadedAttachment() } as any, []));
        expect(groups.find(g => g.id === 'reader')?.label).toBe('Attachment');
    });

    it('gives the homepage actions tray a generic label instead of throwing', () => {
        const groups = computeActionGroups(ACTIONS, context({}, [unloadedAttachment()]));
        expect(primaryActionGroup(groups)?.label).toBe('Attachment (attached)');
        expect(primaryActionGroup(groups)?.shortLabel).toBe('Attachment');
    });

    it('drops the "attached" wording from the short label of several attached items', () => {
        const group = computeActionGroups(ACTIONS, context({}, [unloadedAttachment(), unloadedAttachment()]))
            .find(g => g.id === 'manual');
        expect(group?.label).toBe('2 attached attachments');
        expect(group?.shortLabel).toBe('2 attachments');
    });

    it('refers to the reader file, one item or several items by kind', () => {
        const reader = computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: unloadedAttachment() } as any, []));
        expect(reader.find(g => g.id === 'reader')?.subject).toBe('this file');
        expect(computeActionGroups(ACTIONS, context({}, [unloadedAttachment()]))[0]?.subject).toBe('this item');
        expect(computeActionGroups(ACTIONS, context({}, [unloadedAttachment(), unloadedAttachment()]))[0]?.subject).toBe('these items');
    });

    it('names the reader file by its paper', () => {
        const paper = { isRegularItem: () => true, isAttachment: () => false, isNote: () => false } as unknown as Zotero.Item;
        const pdf = { ...unloadedAttachment(), parentItem: paper } as unknown as Zotero.Item;
        const groups = computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: pdf } as any, []));
        expect(groups.find(g => g.id === 'reader')?.label).toBe('Mock Item');
    });
});

describe('action group labels for a selected or attached file', () => {
    const paper = { isRegularItem: () => true, isAttachment: () => false, isNote: () => false } as unknown as Zotero.Item;
    /** A loaded PDF whose own title says nothing about the paper. */
    const fullText = (parentItem?: Zotero.Item) => ({
        ...unloadedAttachment(),
        getDisplayTitle: () => 'Full Text',
        parentItem,
    }) as unknown as Zotero.Item;

    it('names a selected file by its paper and keeps the file icon', () => {
        const groups = computeActionGroups(ACTIONS, context({ type: 'items_selected', selectedItems: [fullText(paper)] } as any, []));
        const group = groups.find(g => g.id === 'selected');
        expect(group?.label).toBe('Mock Item');
        expect(group?.iconInfo).toEqual({ type: 'item-type', name: 'attachmentPDF' });
    });

    it('names an attached file by its paper', () => {
        const group = computeActionGroups(ACTIONS, context({}, [fullText(paper)])).find(g => g.id === 'manual');
        expect(group?.label).toBe('Mock Item (attached)');
        expect(group?.shortLabel).toBe('Mock Item');
    });

    it('names a standalone file by its own title', () => {
        const groups = computeActionGroups(ACTIONS, context({ type: 'items_selected', selectedItems: [fullText()] } as any, []));
        expect(groups.find(g => g.id === 'selected')?.label).toBe('Full Text');
    });
});
