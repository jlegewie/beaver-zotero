import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRefreshCitationsRequest } from '../../../src/services/agentDataProvider/handleRefreshCitationsRequest';

const request = (session_id: unknown = 'Doc12345', follow = false) =>
    ({ event: 'refresh_citations_request', request_id: 'req', params: { session_id, follow } }) as any;

/** Word with one active document, and Zotero's integration service. */
function fixture({ active = 'Doc12345', running = true } = {}) {
    const released: string[] = [], errors: string[] = [];
    let finish = () => {};
    const refresh = vi.fn(async () => {});
    const document = {
        getDocumentData: vi.fn(async () => `<data data-version="3"><session id="${active}"/><style id="x"/></data>`),
        cleanup: vi.fn(async () => { released.push('cleanup'); }), complete: vi.fn(async () => { released.push('complete'); }),
    };
    const integration = {
        currentDoc: false as unknown, currentWindow: false as unknown,
        getApplication: vi.fn(() => ({ getActiveDocument: async () => document })),
        Interface: class { _doc = document; },
        // Zotero swallows an error or a cancel of the step itself.
        execCommand: vi.fn(async (..._args: unknown[]) => {
            await new Promise<void>(resolve => { finish = resolve; });
            await new (integration.Interface as any)().refresh().catch((e: Error) => errors.push(e.message));
        }),
    };
    (integration.Interface.prototype as any).refresh = refresh;
    Object.assign(Zotero as any, {
        isMac: true, Integration: integration, Promise: { delay: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) },
        Utilities: { ...(Zotero as any).Utilities, Internal: { exec: vi.fn(async () => { if (!running) throw new Error('1'); }) } },
    });
    return { integration, released, errors, document, refresh, finish: () => finish() };
}

describe('Zotero Refresh for a document in Word', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('refreshes the active document once and releases it before', async () => {
        const f = fixture();
        const reply = handleRefreshCitationsRequest(request());
        await vi.advanceTimersByTimeAsync(50);
        expect(f.released).toEqual(['cleanup', 'complete']);
        expect(f.integration.execCommand).toHaveBeenCalledExactlyOnceWith('MacWord16', 'refresh', null, expect.any(Number));
        f.finish();
        await vi.advanceTimersByTimeAsync(200);
        expect(await reply).toEqual({ type: 'refresh_citations', request_id: 'req', data: { status: 'done' } });
        expect(f.refresh).toHaveBeenCalledOnce();
        expect((f.integration.Interface.prototype as any).refresh).toBe(f.refresh);
    });

    it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
        ['fails or is cancelled', f => { f.refresh.mockRejectedValue(new Error('private')); }],
        ['ends before the work starts', f => { f.integration.execCommand.mockResolvedValue(undefined); }],
        ['cannot start', f => { f.integration.execCommand.mockRejectedValue(new Error('private')); }],
    ])('does not claim success when the command %s', async (_, change) => {
        const f = fixture();
        change(f);
        const reply = handleRefreshCitationsRequest(request());
        await vi.advanceTimersByTimeAsync(50);
        f.finish();
        await vi.advanceTimersByTimeAsync(200);
        expect(await reply).toEqual({ type: 'refresh_citations', request_id: 'req', error: 'Refresh unavailable.', error_code: 'failed' });
        expect((f.integration.Interface.prototype as any).refresh).toBe(f.refresh);
    });

    it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
        ['Zotero opens a window', f => { f.integration.currentWindow = {}; }], ['the document is long', () => {}],
    ])('answers before it is done when %s', async (_, change) => {
        const f = fixture();
        const reply = handleRefreshCitationsRequest(request());
        await vi.advanceTimersByTimeAsync(50);
        change(f);
        // Before the relay gives up.
        await vi.advanceTimersByTimeAsync(21_000);
        expect(await reply).toMatchObject({ data: { status: 'waiting' } });

        // Those that follow it get the end, and start nothing.
        const follow = handleRefreshCitationsRequest(request('Doc12345', true));
        await vi.advanceTimersByTimeAsync(5_000);
        f.integration.currentWindow = false;
        f.finish();
        await vi.advanceTimersByTimeAsync(200);
        expect(await follow).toMatchObject({ data: { status: 'done' } });
        expect(f.integration.execCommand).toHaveBeenCalledOnce();
    });

    it('starts nothing after Word held the check up for too long', async () => {
        const f = fixture();
        const data = await f.document.getDocumentData();
        f.document.getDocumentData.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(data), 25_000)));
        const reply = handleRefreshCitationsRequest(request());
        await vi.advanceTimersByTimeAsync(26_000);
        expect(await reply).toMatchObject({ error_code: 'busy' });
        expect(f.integration.execCommand).not.toHaveBeenCalled();
    });

    it('follows only a Refresh of the same document', async () => {
        const f = fixture();
        expect(await handleRefreshCitationsRequest(request('Other123', true))).toMatchObject({ error_code: 'failed' });
        expect(f.integration.execCommand).not.toHaveBeenCalled();
    });

    it('leaves another document alone when the user changes to it at the last moment', async () => {
        const f = fixture();
        const reply = handleRefreshCitationsRequest(request());
        await vi.advanceTimersByTimeAsync(50);
        f.document.getDocumentData.mockResolvedValue('<data><session id="Other123"/></data>');
        f.finish();
        await vi.advanceTimersByTimeAsync(200);
        expect(await reply).toMatchObject({ error_code: 'not_open' });
        expect(f.refresh).not.toHaveBeenCalled();
        // The one error that Zotero handles without an alert.
        expect(f.errors).toEqual(['ExceptionAlreadyDisplayed']);
    });

    it('turns Track Changes on again even if the rest of the cleanup fails', async () => {
        const f = fixture();
        f.document.cleanup.mockRejectedValue(new Error('private'));
        expect(await handleRefreshCitationsRequest(request())).toMatchObject({ error_code: 'not_open' });
        expect(f.released).toEqual(['complete']);
    });

    it.each<[string, string, () => ReturnType<typeof fixture>]>([
        ['another document is active', 'not_open', () => fixture({ active: 'Other123' })],
        ['Word does not run here', 'not_open', () => fixture({ running: false })],
        ['Word gives no document', 'not_open', () => {
            const f = fixture();
            f.document.getDocumentData.mockRejectedValue(new Error('private'));
            return f;
        }],
        ['a command is under way', 'busy', () => {
            const f = fixture();
            f.integration.currentDoc = {};
            return f;
        }],
        ['this is not a Mac', 'unsupported', () => {
            const f = fixture();
            (Zotero as any).isMac = false;
            return f;
        }],
    ])('starts nothing when %s', async (_, code, make) => {
        const f = make();
        expect(await handleRefreshCitationsRequest(request())).toMatchObject({ error_code: code });
        expect(f.integration.execCommand).not.toHaveBeenCalled();
    });

    it('needs one document ID', async () => {
        fixture();
        for (const id of ['', 'a b', 5, 'x'.repeat(65)]) {
            expect(await handleRefreshCitationsRequest(request(id))).toMatchObject({ error_code: 'invalid_params' });
        }
    });
});
