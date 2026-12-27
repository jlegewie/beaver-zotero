import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ handler: undefined as any, quotes: [] as any[], popups: [] as any[] }));
vi.mock('../../../react/atoms/auth', () => ({ userAtom: 'user' }));
vi.mock('../../../react/atoms/threads', () => ({ newThreadAtom: 'newThread' }));
vi.mock('../../../react/atoms/threadNavigation', () => ({ threadNavigationSeqAtom: 'navigation' }));
vi.mock('../../../react/atoms/messageComposition', () => ({
    addItemsToCurrentMessageItemsAtom: 'addItems', attachQuoteAtom: 'attachQuote', composerResetTokenAtom: 'draft',
    isReaderLibrarySearchable: () => true, notifyReaderLibraryExcludedAtom: 'excluded', readerActionContextAtom: 'context',
}));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: 'libraries' }));
vi.mock('../../../react/atoms/agentRunAtoms', () => ({ sendWSMessageAtom: 'send' }));
vi.mock('../../../react/store', () => ({ store: {
    get: (atom: string) => (atom === 'user' ? { id: 'me' } : 1),
    set: (atom: string, value: any) => {
        if (atom === 'attachQuote') { mocks.quotes.push(value); return { quote_id: 'q' }; }
        if (atom === 'popup') mocks.popups.push(value);
    },
} }));
vi.mock('../../../react/utils/popupMessageUtils', () => ({ addPopupMessageAtom: 'popup' }));
vi.mock('../../../react/utils/beginReaderActionThread', () => ({ beginReaderActionThread: vi.fn() }));
vi.mock('../../../react/utils/readerUtils', () => ({ getCurrentReader: () => null }));
vi.mock('../../../react/events/eventManager', () => ({ eventManager: { dispatch: vi.fn() } }));
vi.mock('../../../react/hooks/useEventSubscription', () => ({ useEventSubscription: (_name: string, handler: any) => { mocks.handler = handler; } }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: () => undefined }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/types/attachments/converters', () => ({
    toQuoteAttachment: (item: any, detail: any) => ({ text: detail.text, source: item.parentItem.getField('title') }),
}));

import { useReaderSelectionActionHandler } from '../../../react/hooks/useReaderSelectionActionHandler';

beforeEach(() => {
    mocks.quotes = [];
    mocks.popups = [];
    // A reader restored at startup can show a file whose library was never
    // opened: Zotero then throws for the parent until it is loaded by id.
    let parentLoaded = false;
    const parent = { id: 1, getField: () => 'The paper' };
    const attachment = { id: 2, parentID: 1, get parentItem() { if (!parentLoaded) throw new Error('UnloadedDataException'); return parent; } };
    vi.stubGlobal('Zotero', { Items: {
        getAsync: vi.fn(async (ids: number | number[]) => {
            if (!Array.isArray(ids)) return attachment;
            parentLoaded = true;
            return [parent];
        }),
        loadDataTypes: vi.fn(async () => undefined),
    } });
    useReaderSelectionActionHandler();
});
afterEach(() => { vi.unstubAllGlobals(); });

it('quotes a passage from a file whose parent item was not loaded yet', async () => {
    await mocks.handler({ action: 'ask', readerItemID: 2, text: 'A passage' });
    expect(mocks.popups).toEqual([]);
    expect(mocks.quotes).toEqual([{ text: 'A passage', source: 'The paper' }]);
});
