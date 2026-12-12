import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ runtime: { id: 'A', status: 'attached' }, emit: vi.fn() }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => state.runtime }));
vi.mock('../../../react/utils/attachmentResolvedEvent', () => ({ emitAttachmentResolved: state.emit }));
import { captureAttachmentCompletion } from '../../../react/runtime/attachmentCompletion';

beforeEach(() => {
    vi.clearAllMocks();
    state.runtime = { id: 'A', status: 'attached' };
    (Zotero as any).Beaver = { account: { getGeneration: () => 1 } };
});

it('reports a manual import\'s background completion, with its own identity, only while its window and account stay', () => {
    const complete = captureAttachmentCompletion();
    const payload = { threadId: 'thread-A', actionId: 'action-A', libraryId: 1, zoteroKey: 'ITEMAAAA', attachmentStatus: 'available' } as any;

    complete(payload);
    expect(state.emit).toHaveBeenLastCalledWith(payload);

    state.emit.mockClear();
    state.runtime.status = 'closing';
    complete(payload);
    expect(state.emit).not.toHaveBeenCalled();

    state.runtime.status = 'attached';
    (Zotero as any).Beaver.account.getGeneration = () => 2;
    complete(payload);
    expect(state.emit).not.toHaveBeenCalled();
});
