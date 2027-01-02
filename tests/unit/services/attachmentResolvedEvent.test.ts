import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    isConnected: vi.fn(() => true),
    send: vi.fn(),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/libraryIdentity', () => ({
    libraryRefForLibraryID: (id: number) => (id === 1 ? 'u' : null),
}));

import type { AgentService } from '@beaver/agent-core/transport/agentService';
import { emitAttachmentResolved as emitOn } from '../../../src/services/agentRuns/attachmentResolvedEvent';

/** The run session's transport. */
const transport = { isConnected: mocks.isConnected, send: mocks.send } as unknown as AgentService;
const emitAttachmentResolved = (payload: Parameters<typeof emitOn>[1]) => emitOn(transport, payload);

const base = {
    threadId: 'thread-1',
    libraryId: 1,
    zoteroKey: 'ITEM0001',
    attachmentStatus: 'failed' as const,
    elapsedMs: 1200,
};

/** What the backend receives: undefined keys vanish when the message is serialized. */
const wire = () => JSON.parse(JSON.stringify(mocks.send.mock.calls[0][0]));

beforeEach(() => {
    vi.clearAllMocks();
    mocks.isConnected.mockReturnValue(true);
});

describe('emitAttachmentResolved', () => {
    it.each(['needs_sign_in', 'needs_check', 'bot_challenge'])('sends only attachment fields and the %s hint', failureReason => {
        const payload = { ...base, failureReason, accessMethod: 'library', attempts: [{ host: 'private.example' }] };
        emitAttachmentResolved(payload);
        expect(wire()).toEqual({
            type: 'attachment_resolved', thread_id: 'thread-1', library_id: 1, library_ref: 'u',
            zotero_key: 'ITEM0001', attachment_status: 'failed', failure_reason: failureReason,
        });
    });

    it('sends the recovery site whose check stopped the fetch', () => {
        emitAttachmentResolved({ ...base, failureReason: 'captcha_skipped', blockedHost: 'www.sciencedirect.com' });
        expect(wire()).toMatchObject({ blocked_host: 'www.sciencedirect.com' });
        mocks.send.mockClear();
        emitAttachmentResolved({ ...base, failureReason: 'not_pdf' });
        expect(wire()).not.toHaveProperty('blocked_host');
    });

    it('keeps the saved attachment key without diagnostics', () => {
        emitAttachmentResolved({ ...base, attachmentStatus: 'available', attachmentKey: '1-PDFKEY01' });
        expect(wire()).toEqual({
            type: 'attachment_resolved', thread_id: 'thread-1', library_id: 1, library_ref: 'u',
            zotero_key: 'ITEM0001', attachment_status: 'available', attachment_key: '1-PDFKEY01',
        });
    });

    it('sends nothing without a thread or a connection', () => {
        emitAttachmentResolved({ ...base, threadId: undefined });
        mocks.isConnected.mockReturnValue(false);
        emitAttachmentResolved(base);
        expect(mocks.send).not.toHaveBeenCalled();
    });
});
