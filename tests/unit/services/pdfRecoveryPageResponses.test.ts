import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { watchPageResponses } from '../../../src/services/pdfRecovery/pageResponses';

describe('watchPageResponses', () => {
    let observers: any[] = [];
    const saved = { Services: (globalThis as any).Services, Ci: (globalThis as any).Ci };

    beforeEach(() => {
        observers = [];
        (globalThis as any).Ci = { nsIHttpChannel: {}, nsILoadContext: {} };
        (globalThis as any).Services = {
            obs: {
                addObserver: vi.fn((observer: any) => observers.push(observer)),
                removeObserver: vi.fn((observer: any) => { observers = observers.filter((o) => o !== observer); }),
            },
        };
    });

    afterEach(() => {
        (globalThis as any).Services = saved.Services;
        (globalThis as any).Ci = saved.Ci;
    });

    /** A top-level document response in `userContextId`'s container, loading into `browser`. */
    const respond = (url: string, userContextId: number, browser: unknown = {}) => {
        const channel: any = {
            URI: { spec: url },
            isDocument: true,
            loadInfo: { isTopLevelLoad: true, originAttributes: { userContextId } },
            responseStatus: 200,
            notificationCallbacks: { getInterface: () => ({ topFrameElement: browser }) },
            getResponseHeader: (name: string) => {
                if (name.toLowerCase() === 'content-type') return 'text/html';
                throw new Error('NS_ERROR_NOT_AVAILABLE');
            },
        };
        channel.QueryInterface = () => channel;
        for (const observer of [...observers]) observer.observe(channel, 'http-on-examine-response');
    };

    it('sees every browser in a cookie container, and nothing outside it', () => {
        const seen: string[] = [];
        const stop = watchPageResponses({ userContextId: 4_000_001 }, (response) => seen.push(response.url));
        respond('https://login.openathens.net/a', 4_000_001);
        respond('https://www.nature.com/b', 4_000_001, { another: 'browser' });
        respond('https://www.nature.com/default-store', 0);
        expect(seen).toEqual(['https://login.openathens.net/a', 'https://www.nature.com/b']);
        stop();
        respond('https://late.example/', 4_000_001);
        expect(seen).toHaveLength(2);
    });

    it('still watches one browser element when given one', () => {
        const browser = { loadURI: vi.fn() };
        const seen: string[] = [];
        watchPageResponses(browser, (response) => seen.push(response.url));
        respond('https://a.example/', 4_000_001, browser);
        respond('https://b.example/', 4_000_001, {});
        expect(seen).toEqual(['https://a.example/']);
    });
});
