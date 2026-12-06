import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { blockRequests, watchPageResponses } from '../../../src/services/pdfRecovery/pageResponses';

describe('watchPageResponses', () => {
    let observers: any[] = [];
    const saved = { Services: (globalThis as any).Services, Ci: (globalThis as any).Ci, Cr: (globalThis as any).Cr };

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
        (globalThis as any).Cr = saved.Cr;
    });

    it('cancels requests to blocked hosts in the container before they go out, frames and scripts included', () => {
        (globalThis as any).Cr = { NS_BINDING_ABORTED: 0x804b0002 };
        const blocked = vi.fn();
        const stop = blockRequests(4_000_001, (host) => host.endsWith('duosecurity.com'), blocked);
        const request = (url: string, userContextId: number, isDocument: boolean) => {
            const channel: any = { URI: { host: new URL(url).hostname }, isDocument, loadInfo: { originAttributes: { userContextId } }, cancel: vi.fn() };
            channel.QueryInterface = () => channel;
            for (const observer of [...observers]) observer.observe(channel, 'http-on-modify-request');
            return channel.cancel;
        };
        expect(request('https://api-1.duosecurity.com/frame', 4_000_001, true)).toHaveBeenCalled();
        expect(request('https://api-1.duosecurity.com/script.js', 4_000_001, false)).toHaveBeenCalled();
        expect(request('https://www.nature.com/a', 4_000_001, true)).not.toHaveBeenCalled();
        expect(request('https://api-1.duosecurity.com/frame', 0, true)).not.toHaveBeenCalled();
        expect(blocked).toHaveBeenCalledTimes(1);
        stop();
        expect(observers).toHaveLength(0);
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
