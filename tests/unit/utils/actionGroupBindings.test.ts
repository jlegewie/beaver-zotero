import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Action, ActionTargetType } from '@beaver/agent-core/types/actions';

vi.mock('../../../src/utils/agentItemSupport', () => ({
    agentItemFilter: (item: any) => !!item && (item._type !== 'attachment' || item._kind !== null),
}));
vi.mock('../../../src/services/documentExtraction/attachmentResolution', () => ({
    getReadableContentKind: (item: any) => item._kind ?? null,
}));
vi.mock('../../../react/utils/sourceUtils', () => ({ getDisplayNameFromItem: () => 'Smith 2020' }));

import {
    computeActionGroups,
    primaryActionGroup,
    bindingForAction,
    type ActionContext,
} from '../../../react/utils/actionVisibility';

const registry = new Map<number, any>();
let nextId = 1;

function paper(attachments: any[] = []): Zotero.Item {
    const item: any = {
        id: nextId++, libraryID: 1, key: `R${nextId}`, _type: 'regular',
        isRegularItem: () => true, isAttachment: () => false, isNote: () => false, isInTrash: () => false,
        getAttachments: () => attachments.map(a => a.id),
        getItemTypeIconName: () => 'journalArticle',
    };
    for (const a of attachments) { a.parentItem = item; a.parentItemID = item.id; }
    registry.set(item.id, item);
    return item;
}

function pdf(): any {
    const item: any = {
        id: nextId++, libraryID: 1, key: `A${nextId}`, _type: 'attachment', _kind: 'pdf', parentItem: null,
        isRegularItem: () => false, isAttachment: () => true, isNote: () => false, isInTrash: () => false,
        getItemTypeIconName: () => 'attachmentPDF',
        getDisplayTitle: () => 'Full Text PDF',
    };
    registry.set(item.id, item);
    return item;
}

const action = (id: string, targets: ActionTargetType[]): Action => ({ id, title: id, text: `prompt ${id}`, targets });

const SKIM = action('skim', ['attachment']);
const TAG = action('tag', ['items', 'collection']);
const SUMMARIZE = action('summarize', ['items', 'attachment']);
const NOTE_ACTION = action('note', ['note']);
const TABLE = action('table', ['items', 'collection', 'global']);
const DISCOVER = action('discover', ['global']);
const ALL = [SKIM, TAG, SUMMARIZE, NOTE_ACTION, TABLE, DISCOVER];

function context(zotero: Partial<ActionContext['zotero']>, manualItems: Zotero.Item[] = []): ActionContext {
    return {
        zotero: {
            type: 'library',
            readerAttachment: null,
            noteItem: null,
            selectedItems: [],
            libraryView: { selectedCollections: [], selectedViews: [], selectedRowCount: 0 },
            ...zotero,
        } as unknown as ActionContext['zotero'],
        manualItems,
    };
}

beforeEach(() => {
    registry.clear();
    (globalThis as any).Zotero.Items = { get: (id: number) => registry.get(id) ?? false };
});

describe('selected items — one rule for papers and their files', () => {
    it('offers file actions on a selected paper and binds them to its PDF', () => {
        const file = pdf();
        const item = paper([file]);
        const group = primaryActionGroup(computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: [item] })));
        expect(group?.id).toBe('selected');
        expect(group?.actions).toEqual([SKIM, TAG, SUMMARIZE, TABLE]);
        expect(group?.bind(SKIM)).toEqual({ targetType: 'attachment', items: [file] });
        expect(group?.bind(TAG)).toEqual({ targetType: 'items', items: [item] });
    });

    it('offers item actions on a selected PDF and binds them to its parent', () => {
        const file = pdf();
        const item = paper([file]);
        const group = primaryActionGroup(computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: [file] })));
        expect(group?.actions).toEqual([SKIM, TAG, SUMMARIZE, TABLE]);
        expect(group?.bind(TAG)).toEqual({ targetType: 'items', items: [item] });
        expect(group?.bind(SUMMARIZE)).toEqual({ targetType: 'attachment', items: [file] });
    });

    it('hides file actions for a paper without a readable file', () => {
        const group = primaryActionGroup(computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: [paper()] })));
        expect(group?.actions).toEqual([TAG, SUMMARIZE, TABLE]);
    });

    it('lists a general action that also takes a selection under the selection, not under General', () => {
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: [paper(), paper()] }));
        expect(groups.find(g => g.id === 'global')?.actions).toEqual([DISCOVER]);
        expect(bindingForAction(TABLE, groups)).toMatchObject({ targetType: 'items' });
        expect(bindingForAction(DISCOVER, groups)).toEqual({ targetType: 'global' });
    });

    it('counts the selected items context left out, and names the whole selection', () => {
        // Context keeps the first items of a large selection and its full count.
        const kept = [paper(), paper(), paper()];
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: kept, selectedItemCount: 8 }));
        const binding = bindingForAction(TABLE, groups);
        expect(binding.items).toEqual(kept);
        expect(binding.selectionCap).toEqual({ kept: 3, total: 8 });
        expect(primaryActionGroup(groups)?.label).toBe('8 selected items');
    });

    it('runs on the first items of a selection that gives more than the cap', () => {
        const kept = Array.from({ length: 53 }, () => paper());
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: kept, selectedItemCount: 53 }));
        const binding = bindingForAction(TABLE, groups);
        expect(binding.items).toEqual(kept.slice(0, 50));
        expect(binding.selectionCap).toEqual({ kept: 50, total: 53 });
    });

    it('counts a paper and its own file selected together as one item', () => {
        const files = Array.from({ length: 30 }, () => pdf());
        const papers = files.map(file => paper([file]));
        // Expanded rows: each paper followed by its PDF, 60 rows in all.
        const rows = papers.flatMap((p, i) => [p, files[i]]);
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: rows, selectedItemCount: 60 }));
        const binding = bindingForAction(TABLE, groups);
        expect(binding.items).toHaveLength(30);
        expect(binding).not.toHaveProperty('selectionCap');
    });

    it('counts a paper and its own file as one for an action that takes both', () => {
        const files = Array.from({ length: 30 }, () => pdf());
        const papers = files.map(file => paper([file]));
        const rows = papers.flatMap((p, i) => [p, files[i]]);
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: rows, selectedItemCount: 60 }));
        // Summarize takes papers and files, so it keeps both rows of each pair.
        const binding = bindingForAction(SUMMARIZE, groups);
        expect(binding.items).toHaveLength(60);
        expect(binding).not.toHaveProperty('selectionCap');
    });

    it('counts each file selected without its paper', () => {
        // Two files of each of 30 papers, the papers themselves not selected.
        const files = Array.from({ length: 60 }, () => pdf());
        for (let i = 0; i < 30; i++) paper([files[2 * i], files[2 * i + 1]]);
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: files, selectedItemCount: 60 }));
        const binding = bindingForAction(SKIM, groups);
        expect(binding.items).toHaveLength(50);
        expect(binding.selectionCap).toEqual({ kept: 50, total: 60 });
    });

    it('leaves nothing out of a selection context kept whole', () => {
        const kept = [paper(), paper()];
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: kept, selectedItemCount: 2 }));
        expect(bindingForAction(TABLE, groups)).not.toHaveProperty('selectionCap');
        expect(primaryActionGroup(groups)?.label).toBe('2 selected items');
    });
});

describe('reader — the open file and its parent paper', () => {
    it('offers item actions in the reader and binds by kind', () => {
        const file = pdf();
        paper([file]);
        const group = primaryActionGroup(computeActionGroups(ALL, context({ type: 'reader', readerAttachment: file })));
        expect(group?.id).toBe('reader');
        expect(group?.actions).toEqual([SKIM, TAG, SUMMARIZE, TABLE]);
        expect(group?.bind(SKIM)).toEqual({ targetType: 'attachment' });
        expect(group?.bind(TAG)).toEqual({ targetType: 'items' });
    });

    it('does not offer item actions for a standalone file', () => {
        const group = primaryActionGroup(computeActionGroups(ALL, context({ type: 'reader', readerAttachment: pdf() })));
        expect(group?.actions).toEqual([SKIM, SUMMARIZE]);
    });
});

describe('attached items', () => {
    it('adds nothing for an action that takes the attached items as they are', () => {
        const item = paper([pdf()]);
        const group = primaryActionGroup(computeActionGroups(ALL, context({}, [item])));
        expect(group?.id).toBe('manual');
        expect(group?.bind(TAG)).toEqual({ items: [item] });
    });

    it('attaches the paper\'s file for a file-only action', () => {
        const file = pdf();
        const item = paper([file]);
        const group = primaryActionGroup(computeActionGroups(ALL, context({}, [item])));
        expect(group?.bind(SKIM)).toEqual({ targetType: 'attachment', items: [file] });
    });

    it('comes before the selection, which is skipped when it is the same set', () => {
        const item = paper();
        const groups = computeActionGroups(ALL, context({ type: 'items_selected', selectedItems: [item] }, [item]));
        expect(groups.map(g => g.id)).toEqual(['manual', 'global']);
    });

    it('gives way to a different selection when a command attached all of them', () => {
        const previous = paper();
        const next = paper();
        const ctx = {
            ...context({ type: 'items_selected', selectedItems: [next] }, [previous]),
            commandItemKeys: new Set([`${previous.libraryID}-${previous.key}`]),
        };
        const groups = computeActionGroups(ALL, ctx);
        expect(groups.map(g => g.id)).toEqual(['selected', 'manual', 'global']);
        expect(bindingForAction(TAG, groups)).toEqual({ targetType: 'items', items: [next] });
    });

    it('stays ahead of the selection when the user attached any of them', () => {
        const auto = paper();
        const fromUser = paper();
        const selected = paper();
        const ctx = {
            ...context({ type: 'items_selected', selectedItems: [selected] }, [auto, fromUser]),
            commandItemKeys: new Set([`${auto.libraryID}-${auto.key}`]),
        };
        const groups = computeActionGroups(ALL, ctx);
        expect(groups.map(g => g.id)).toEqual(['manual', 'selected', 'global']);
        expect(bindingForAction(TAG, groups)).toEqual({ items: [auto, fromUser] });
    });

    it('still binds them when nothing else is selected', () => {
        const previous = paper();
        const ctx = { ...context({}, [previous]), commandItemKeys: new Set([`${previous.libraryID}-${previous.key}`]) };
        expect(bindingForAction(TAG, computeActionGroups(ALL, ctx))).toEqual({ items: [previous] });
    });
    describe('with a collection browsed', () => {
        const REVIEW = action('review', ['collection', 'global']);
        const browsing = { libraryView: { selectedCollections: [{ id: 1, name: 'Methods', libraryID: 1 }], selectedViews: [], selectedRowCount: 1 } };

        it('runs an action that does not act on the attached papers without context, not on the collection', () => {
            const groups = computeActionGroups([REVIEW, TAG], context(browsing as any, [paper(), paper()]));
            expect(primaryActionGroup(groups)?.id).toBe('manual');
            expect(bindingForAction(REVIEW, groups)).toEqual({ targetType: 'global' });
        });

        it('does so too when a command attached the papers', () => {
            const auto = paper();
            const ctx = { ...context(browsing as any, [auto]), commandItemKeys: new Set([`${auto.libraryID}-${auto.key}`]) };
            expect(bindingForAction(REVIEW, computeActionGroups([REVIEW, TAG], ctx))).toEqual({ targetType: 'global' });
        });
    });
});

describe('home buttons act on what the actions tray names', () => {
    const FIND = action('find', ['collection', 'global']);
    const COMPARE: Action = { ...action('compare', ['items', 'collection', 'global']), multipleItems: true };
    const ACTIONS = [FIND, COMPARE, SUMMARIZE];
    const browsing = { libraryView: { selectedCollections: [{ id: 1, name: 'Methods', libraryID: 1 }], selectedViews: [], selectedRowCount: 1 } };

    it('runs an action that does not act on papers without context, and one that does on the papers', () => {
        const item = paper([pdf()]);
        const groups = computeActionGroups([FIND, SUMMARIZE], context({ type: 'items_selected', selectedItems: [item] }, [item]));
        expect(bindingForAction(FIND, groups)).toEqual({ targetType: 'global' });
        expect(bindingForAction(SUMMARIZE, groups)).toEqual({ items: [item] });
    });

    it('takes a browsed collection when nothing more specific is selected', () => {
        const groups = computeActionGroups(ACTIONS, context({ type: 'collection', ...browsing } as any));
        expect(primaryActionGroup(groups)?.id).toBe('collection');
        expect(bindingForAction(FIND, groups)).toEqual({ targetType: 'collection' });
        expect(bindingForAction(COMPARE, groups)).toEqual({ targetType: 'collection' });
    });

    it('never reaches past selected papers to the collection behind them', () => {
        const one = computeActionGroups(ACTIONS, context({ type: 'items_selected', selectedItems: [paper()], ...browsing } as any));
        expect(primaryActionGroup(one)?.id).toBe('selected');
        expect(bindingForAction(FIND, one)).toEqual({ targetType: 'global' });
        // Offered for two or more papers only, so one paper runs it without context.
        expect(bindingForAction(COMPARE, one)).toEqual({ targetType: 'global' });

        const papers = [paper(), paper()];
        const two = computeActionGroups(ACTIONS, context({ type: 'items_selected', selectedItems: papers, ...browsing } as any));
        expect(bindingForAction(FIND, two)).toEqual({ targetType: 'global' });
        expect(bindingForAction(COMPARE, two)).toMatchObject({ targetType: 'items', items: papers });
    });

    it('never takes a collection browsed in the library while a file is open in the reader', () => {
        const file = pdf();
        paper([file]);
        const groups = computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: file, ...browsing } as any));
        expect(groups.map(g => g.id)).toEqual(['reader', 'collection']);
        expect(bindingForAction(FIND, groups)).toEqual({ targetType: 'global' });
        expect(bindingForAction(COMPARE, groups)).toEqual({ targetType: 'global' });
        expect(bindingForAction(SUMMARIZE, groups)).toEqual({ targetType: 'attachment' });
    });
});

describe('actions for two or more items', () => {
    const COMPARE: Action = { ...action('compare', ['items', 'collection', 'global']), multipleItems: true };
    const ACTIONS = [SUMMARIZE, COMPARE];
    const selecting = (items: Zotero.Item[]) => computeActionGroups(ACTIONS, context({ type: 'items_selected', selectedItems: items }));

    it('is not offered for one paper, and stays under General instead', () => {
        const groups = selecting([paper([pdf()])]);
        expect(primaryActionGroup(groups)?.actions).toEqual([SUMMARIZE]);
        expect(groups.find(g => g.id === 'global')?.actions).toEqual([COMPARE]);
        expect(bindingForAction(COMPARE, groups)).toEqual({ targetType: 'global' });
    });

    it('counts a paper and its own file once', () => {
        const file = pdf();
        const item = paper([file]);
        expect(primaryActionGroup(selecting([item, file]))?.actions).not.toContain(COMPARE);
    });

    it('is offered for two papers and binds to them', () => {
        const papers = [paper(), paper()];
        const groups = selecting(papers);
        expect(primaryActionGroup(groups)?.actions).toContain(COMPARE);
        expect(bindingForAction(COMPARE, groups)).toMatchObject({ targetType: 'items', items: papers });
    });

    it('is offered for two attached papers, but never for the open file in the reader', () => {
        expect(primaryActionGroup(computeActionGroups(ACTIONS, context({}, [paper(), paper()]))))
            .toMatchObject({ id: 'manual', actions: expect.arrayContaining([COMPARE]) });
        const file = pdf();
        paper([file]);
        const reader = primaryActionGroup(computeActionGroups(ACTIONS, context({ type: 'reader', readerAttachment: file })));
        expect(reader?.actions).not.toContain(COMPARE);
    });
});

describe('no context', () => {
    it('has no context group, so the homepage bar shows only the project', () => {
        const groups = computeActionGroups(ALL, context({}));
        expect(primaryActionGroup(groups)).toBeNull();
        expect(groups.map(g => g.id)).toEqual(['global']);
    });
});

describe('notesOnly — what an item group acts on', () => {
    const note = (): Zotero.Item => {
        const item: any = {
            id: nextId++, libraryID: 1, key: `N${nextId}`, _type: 'note',
            isRegularItem: () => false, isAttachment: () => false, isNote: () => true, isInTrash: () => false,
            getItemTypeIconName: () => 'note', getNoteTitle: () => 'My note',
        };
        registry.set(item.id, item);
        return item;
    };
    const NOTE_OR_PAPER = action('note-or-paper', ['items', 'note']);

    it('marks a notes-only selection even when its actions also accept papers', () => {
        const group = primaryActionGroup(computeActionGroups([NOTE_OR_PAPER], context({ type: 'items_selected', selectedItems: [note()] })));
        expect(group?.id).toBe('selected');
        expect(group?.notesOnly).toBe(true);
    });

    it('does not mark a paper selection whose actions also accept notes', () => {
        const group = primaryActionGroup(computeActionGroups([NOTE_OR_PAPER], context({ type: 'items_selected', selectedItems: [paper()] })));
        expect(group?.id).toBe('selected');
        expect(group?.notesOnly).toBe(false);
    });
});
