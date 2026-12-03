import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let clock = 0;
const chainListeners: Array<(response: any, channel: any) => void> = [];
const responseListeners: Array<(response: any) => void> = [];

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/systemTimers', () => ({
    systemDelay: vi.fn(async (ms: number) => { clock += ms; }),
}));
vi.mock('../../../src/services/itemImport/pdfLinkImport', () => ({ looksLikePdfBytes: () => true }));
vi.mock('../../../src/services/pdfRecovery/pageResponses', () => ({
    isCheckPage: () => false,
    watchPageResponses: (_target: unknown, listener: (response: any, channel: any) => void) => {
        chainListeners.push(listener);
        return () => {};
    },
}));
vi.mock('../../../src/services/pdfRecovery/siteBrowserSource', () => ({
    openPdfLink: vi.fn(),
    catchFile: (_target: unknown, _onFile: unknown, onResponse: (response: any) => void) => {
        responseListeners.push(onResponse);
        return () => {};
    },
}));

import { runLibraryAttempt } from '../../../src/services/pdfRecovery/library/attempt';

const SIGN_IN = 'https://login.openathens.net/auth/example.edu';

/** A browser that drops its first `dropped` loads and lands later ones on OpenAthens's sign-in. */
function browserDropping(dropped: number) {
    const element = { currentURI: { spec: 'about:blank' }, contentTitle: '' };
    const load = vi.fn(() => {
        if (load.mock.calls.length <= dropped) return;
        element.currentURI = { spec: SIGN_IN };
        const response = { url: SIGN_IN, status: 200, challenged: false, file: false };
        for (const listener of chainListeners) listener(response, { cancel: vi.fn() });
        for (const listener of responseListeners) listener(response);
    });
    return { element, load, html: async () => '', attended: false };
}

const options = () => ({
    url: 'https://go.openathens.net/redirector/example.edu?url=https%3A%2F%2Fdoi.org%2F10.1%2Fx',
    doi: '10.1/x',
    targetBase: null,
    userContextId: 4_000_001,
    signal: new AbortController().signal,
    mayLoad: () => true,
});

describe('library attempt loading', () => {
    beforeEach(() => {
        clock = 1_000_000;
        chainListeners.length = 0;
        responseListeners.length = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('loads the link once more when the browser dropped the first load', async () => {
        const browser = browserDropping(1);
        const result = await runLibraryAttempt(browser as any, options());
        expect(browser.load).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
    });

    it('ends when the link never starts loading', async () => {
        const browser = browserDropping(Infinity);
        const result = await runLibraryAttempt(browser as any, options());
        expect(browser.load).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf' });
    });

    it('does not load again once the paper is no longer allowed to leave', async () => {
        const browser = browserDropping(Infinity);
        let allowed = true;
        const pending = runLibraryAttempt(browser as any, { ...options(), mayLoad: () => allowed });
        allowed = false;
        expect(await pending).toMatchObject({ status: 'failed', reason: 'no_pdf' });
        expect(browser.load).toHaveBeenCalledTimes(1);
    });
});
