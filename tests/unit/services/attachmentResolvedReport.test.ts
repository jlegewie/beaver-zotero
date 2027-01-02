import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    report: vi.fn(),
    delay: vi.fn(async () => {}),
    generation: 1,
    writeImportItem: vi.fn(async () => ({ library_id: 1, zotero_key: 'ITEM0001' })),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({
    agentActionsService: { reportAttachmentResolved: mocks.report },
}));
vi.mock('../../../src/utils/systemTimers', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/utils/systemTimers')>()),
    systemDelay: mocks.delay,
}));
vi.mock('../../../src/utils/libraryIdentity', () => ({
    libraryRefForLibraryID: (id: number) => (id === 1 ? 'u' : null),
}));
vi.mock('../../../src/services/itemImport/write', () => ({
    writeImportItem: mocks.writeImportItem,
    undoImportItem: vi.fn(),
}));

import { REPORT_RETRY_DELAYS_MS, reportAttachmentResolved } from '../../../src/services/attachmentResolved';
import { executeImportItemAction } from '../../../src/services/manualActions/importItemActions';

const blocked = {
    threadId: 'thread-1',
    actionId: 'action-1',
    libraryId: 1,
    zoteroKey: 'ITEM0001',
    attachmentStatus: 'failed' as const,
    failureReason: 'bot_challenge',
    blockedHost: 'academic.oup.com',
    attempts: [{ accessMethod: 'doi', host: 'academic.oup.com', outcome: 'bot_challenge' as const, status: 403 }],
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.generation = 1;
    (globalThis as any).Zotero = {
        Beaver: { account: { getGeneration: () => mocks.generation }, searchableLibraryIds: [1] },
    };
});

describe('reportAttachmentResolved', () => {
    it('stores a blocked fetch on its action, site included', async () => {
        mocks.report.mockResolvedValue({ outcome: 'recorded' });

        await reportAttachmentResolved(blocked);

        expect(mocks.report).toHaveBeenCalledTimes(1);
        expect(JSON.parse(JSON.stringify(mocks.report.mock.calls[0][0]))).toEqual({
            action_id: 'action-1',
            thread_id: 'thread-1',
            library_id: 1,
            library_ref: 'u',
            zotero_key: 'ITEM0001',
            attachment_status: 'failed',
            failure_reason: 'bot_challenge',
            blocked_host: 'academic.oup.com',
        });
        expect(mocks.delay).not.toHaveBeenCalled();
    });

    it('sends the outcome again while the import is not acknowledged yet', async () => {
        // The fetch settled before the click's acknowledgement landed.
        mocks.report
            .mockResolvedValueOnce({ outcome: 'pending' })
            .mockResolvedValueOnce({ outcome: 'pending' })
            .mockResolvedValueOnce({ outcome: 'recorded' });

        await reportAttachmentResolved(blocked);

        expect(mocks.report).toHaveBeenCalledTimes(3);
        expect(mocks.delay.mock.calls.map(([ms]) => ms)).toEqual(REPORT_RETRY_DELAYS_MS.slice(0, 2));
    });

    it('gives up on an import that never gets applied', async () => {
        mocks.report.mockResolvedValue({ outcome: 'pending' });

        await reportAttachmentResolved(blocked);

        expect(mocks.report).toHaveBeenCalledTimes(REPORT_RETRY_DELAYS_MS.length + 1);
    });

    it.each(['other_item', 'resolved', 'not_found'])('stops at a final answer (%s)', async (outcome) => {
        mocks.report.mockResolvedValue({ outcome });

        await reportAttachmentResolved(blocked);

        expect(mocks.report).toHaveBeenCalledTimes(1);
    });

    it('does not retry a request that failed', async () => {
        mocks.report.mockRejectedValue(new Error('offline'));

        await expect(reportAttachmentResolved(blocked)).resolves.toBeUndefined();
        expect(mocks.report).toHaveBeenCalledTimes(1);
    });

    // The scope changes while the request waits for credentials: the check
    // right before dispatch must stop it from leaving.
    const dispatchUnlessRejected = async (_report: unknown, options: { assertDispatch: () => void }) => {
        options.assertDispatch();
        return { outcome: 'recorded' };
    };

    it('drops the outcome once the account changed', async () => {
        mocks.report.mockImplementation(async (report, options) => {
            mocks.generation = 2;
            return dispatchUnlessRejected(report, options);
        });

        await reportAttachmentResolved(blocked);

        expect(mocks.report).toHaveBeenCalledTimes(1);
        await expect(mocks.report.mock.results[0].value).rejects.toThrow('no longer in scope');
    });

    it('drops the outcome once its library is excluded', async () => {
        mocks.report.mockImplementation(async (report, options) => {
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
            return dispatchUnlessRejected(report, options);
        });

        await reportAttachmentResolved(blocked);

        expect(mocks.report).toHaveBeenCalledTimes(1);
        await expect(mocks.report.mock.results[0].value).rejects.toThrow('no longer in scope');
    });

    it('drops a pending outcome once the account changed between attempts', async () => {
        mocks.report.mockImplementation(async () => {
            mocks.generation = 2;
            return { outcome: 'pending' };
        });

        await reportAttachmentResolved(blocked);

        expect(mocks.report).toHaveBeenCalledTimes(1);
        expect(mocks.delay).toHaveBeenCalledTimes(1);
    });

    it('preserves recovery hints when the pending import loses its original parent', async () => {
        Object.assign(Zotero.Beaver.account, { userId: 'test' });
        Zotero.Beaver.libraryScopeInitialized = true;
        let itemId = 1;
        Object.assign(Zotero, {
            Users: { getLocalUserKey: () => 'local', getCurrentUserID: () => 1 },
            Items: { getIDFromLibraryAndKey: () => itemId, get: () => ({ isRegularItem: () => true }) },
        });
        const sent: any[] = [];
        mocks.report.mockImplementation(async (report, options) => {
            options.assertDispatch();
            sent.push(JSON.parse(JSON.stringify(report)));
            return { outcome: sent.length === 1 ? 'pending' : 'recorded' };
        });
        mocks.delay.mockImplementationOnce(async () => { itemId++; });
        const pdfDiagnostics = { attempts: [{ access_method: 'doi', outcome: 'forbidden', status: 403 }] };
        await reportAttachmentResolved({ ...blocked, pdfDiagnostics });
        expect(sent).toHaveLength(2);
        expect(sent[0].pdf_diagnostics).toEqual(pdfDiagnostics);
        expect(sent[1]).toMatchObject({ failure_reason: 'bot_challenge', blocked_host: 'academic.oup.com' });
        expect(sent[1]).not.toHaveProperty('pdf_diagnostics');
        expect(mocks.delay).toHaveBeenCalledTimes(1);
    });

    it('sends nothing for an import with no action', async () => {
        await reportAttachmentResolved({ ...blocked, actionId: undefined });

        expect(mocks.report).not.toHaveBeenCalled();
    });
});

describe('a manual apply of an import action', () => {
    const action = { id: 'action-1', run_id: 'run-1', proposed_data: { source: { kind: 'external', input: 'x' } } } as any;

    it('stores its fetch outcome on the action by default', async () => {
        mocks.report.mockResolvedValue({ outcome: 'recorded' });

        await executeImportItemAction(action, { threadId: 'thread-1' });
        const options = mocks.writeImportItem.mock.calls[0][1] as any;
        expect(options).toMatchObject({ actionId: 'action-1', runId: 'run-1', threadId: 'thread-1' });
        options.onAttachmentResolved(blocked);
        await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(1));
    });

    it('leaves the outcome to a caller that takes it', async () => {
        const own = vi.fn();

        await executeImportItemAction(action, { onAttachmentResolved: own });
        const options = mocks.writeImportItem.mock.calls[0][1] as any;
        options.onAttachmentResolved(blocked);

        expect(own).toHaveBeenCalledWith(blocked);
        expect(mocks.report).not.toHaveBeenCalled();
    });
});
