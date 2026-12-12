import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ handler: undefined as any, navigation: 0, begin: vi.fn(), newThread: vi.fn(), stage: vi.fn(), allowStart: vi.fn(() => true), actionsAtom: {}, actions: [] as any[] }));
vi.mock('react', () => ({ useRef: (current: any) => ({ current }) }));
vi.mock('jotai', () => ({ useSetAtom: (atom: any) => atom, useAtomValue: (atom: any) => atom }));
vi.mock('../../../react/atoms/auth', () => ({ userAtom: { id: 'user' } }));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: [1] }));
vi.mock('../../../react/atoms/threads', () => ({ newThreadAtom: mocks.newThread }));
vi.mock('../../../react/atoms/threadNavigation', () => ({ threadNavigationSeqAtom: {} }));
vi.mock('../../../react/store', () => ({ store: { get: (atom: any) => atom === mocks.actionsAtom ? mocks.actions : mocks.navigation } }));
vi.mock('../../../react/atoms/actions', () => ({ stageActionPillAtom: mocks.stage, actionsAtom: mocks.actionsAtom }));
vi.mock('../../../react/atoms/plusToolsGate', () => ({ allowActionStartAtom: mocks.allowStart }));
vi.mock('../../../react/utils/popupMessageUtils', () => ({ addPopupMessageAtom: vi.fn() }));
vi.mock('../../../react/utils/zoteroReferences', () => ({
    collectionToReference: vi.fn(),
    viewToAttachment: (view: any) => ({ type: 'special_collection', special_collection: view.type, library_id: view.libraryId, name: view.name }),
}));
vi.mock('../../../react/utils/beginReaderActionThread', () => ({ beginReaderActionThread: mocks.begin }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ getContextWindow: () => ({}) }));
vi.mock('../../../react/events/eventManager', () => ({ eventManager: { dispatch: vi.fn() } }));
vi.mock('../../../react/hooks/useEventSubscription', () => ({ useEventSubscription: (_name: any, handler: any) => { mocks.handler = handler; } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
import { useContextMenuActionHandler } from '../../../react/hooks/useContextMenuActionHandler';
import { addPopupMessageAtom } from '../../../react/utils/popupMessageUtils';
import { eventManager } from '../../../react/events/eventManager';
const detail = { actionId: 'action', actionTitle: 'Action', targetType: 'item', itemIds: [42], collections: [] };
beforeEach(() => {
    vi.clearAllMocks(); mocks.navigation = 0; mocks.actions = []; mocks.allowStart.mockReturnValue(true);
    // Starts the thread through the hook's callback, like the real helper.
    mocks.begin.mockImplementation(async (newThread: any) => { await newThread({ skipAutoPopulate: true }); return () => true; });
    vi.stubGlobal('Zotero', { Items: {
        getAsync: vi.fn(async () => [{ id: 42, isNote: () => false }]),
        loadDataTypes: vi.fn(async () => {}),
    } });
    useContextMenuActionHandler();
});
afterEach(() => { vi.unstubAllGlobals(); });
it('stages nothing after cancelling new-thread confirmation', async () => {
    mocks.begin.mockResolvedValue(null);
    await mocks.handler(detail);
    expect(mocks.stage).not.toHaveBeenCalled();
});
it('starts the new thread with the loaded items, then stages the action', async () => {
    await mocks.handler(detail);
    const context = { items: [expect.objectContaining({ id: 42 })], collections: [], views: [] };
    expect(Zotero.Items.loadDataTypes).toHaveBeenCalledBefore(mocks.newThread);
    expect(mocks.newThread).toHaveBeenCalledWith({ skipAutoPopulate: true, attachments: context });
    expect(mocks.stage).toHaveBeenCalledWith(expect.objectContaining({ contextOverride: context }));
});
it('drops a right-click that a later one supersedes while its items load', async () => {
    let release!: (items: any[]) => void;
    vi.mocked(Zotero.Items.getAsync).mockImplementationOnce(() => new Promise<any[]>((resolve) => { release = resolve; }));
    const first = mocks.handler({ ...detail, actionId: 'first' });
    await mocks.handler({ ...detail, actionId: 'second' });
    release([{ id: 42, isNote: () => false }]); await first;
    expect(Zotero.Items.loadDataTypes).toHaveBeenCalledOnce();
    expect(mocks.newThread).toHaveBeenCalledOnce();
    expect(mocks.stage).toHaveBeenCalledOnce();
    expect(mocks.stage).toHaveBeenCalledWith(expect.objectContaining({ actionId: 'second' }));
});
it('leaves a chat the user opened while the items loaded', async () => {
    vi.mocked(Zotero.Items.loadDataTypes).mockImplementationOnce(async () => { mocks.navigation++; });
    await mocks.handler(detail);
    expect(mocks.newThread).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
});
it('attaches the right-clicked special view and binds the action to it', async () => {
    await mocks.handler({
        ...detail, targetType: 'collection', itemIds: [],
        views: [{ libraryId: 1, type: 'unfiled', name: 'Unfiled Items' }],
    });
    const view = { type: 'special_collection', special_collection: 'unfiled', library_id: 1, name: 'Unfiled Items' };
    expect(addPopupMessageAtom).not.toHaveBeenCalled();
    expect(Zotero.Items.getAsync).not.toHaveBeenCalled();
    expect(mocks.newThread).toHaveBeenCalledWith({ skipAutoPopulate: true, attachments: { items: [], collections: [], views: [view] } });
    expect(mocks.stage).toHaveBeenCalledWith(expect.objectContaining({
        targetType: 'collection',
        contextOverride: { items: [], collections: [], views: [view] },
    }));
});
it('refuses a collection action over a view in an excluded library', async () => {
    await mocks.handler({ ...detail, targetType: 'collection', itemIds: [], views: [{ libraryId: 3, type: 'unfiled', name: 'Unfiled Items' }] });
    expect(addPopupMessageAtom).toHaveBeenCalledOnce();
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
});
it('starts nothing, and keeps the draft, for an action whose Plus Tools the next message would not get', async () => {
    const action = { id: 'action', title: 'Action', requiresPlusTools: true };
    mocks.actions = [action];
    mocks.allowStart.mockReturnValue(false);
    await mocks.handler(detail);
    expect(mocks.allowStart).toHaveBeenCalledWith(action);
    // The sidebar opens for the popup without resetting the draft.
    expect(eventManager.dispatch).toHaveBeenCalledExactlyOnceWith('toggleChat', { forceOpen: true, keepDraft: true });
    expect(mocks.newThread).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
});
