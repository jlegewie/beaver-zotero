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

    it("reads the names of the cookies a response sent and set, never their values", () => {
        const seen: any[] = [];
        watchPageResponses({ userContextId: 4_000_001 }, (response) => seen.push(response.cookies));
        const channel: any = {
            URI: { spec: 'https://login.ezproxy.example.edu/login' },
            isDocument: true,
            loadInfo: { isTopLevelLoad: true, originAttributes: { userContextId: 4_000_001 } },
            responseStatus: 302,
            getRequestHeader: (name: string) => (name.toLowerCase() === 'cookie' ? 'ezproxy=SECRET1; _ga=x' : ''),
            getResponseHeader: (name: string) => {
                if (name.toLowerCase() === 'set-cookie') {
                    // Cookies cleared (an empty value, `Max-Age=0`, an `Expires` in the past) are not set.
                    return 'ezproxyl=SECRET2; Path=/; HttpOnly\nezproxyn=SECRET3; Secure\nezproxy=; Path=/\n'
                        + 'old=x; Max-Age=0\nolder=y; Expires=Thu, 01 Jan 1970 00:00:00 GMT\nlater=z; Expires=Fri, 01 Jan 2100 00:00:00 GMT\n'
                        // A valid Max-Age wins over an Expires in the past.
                        + 'kept=k; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=3600';
                }
                if (name.toLowerCase() === 'content-type') return 'text/html';
                throw new Error('NS_ERROR_NOT_AVAILABLE');
            },
        };
        channel.QueryInterface = () => channel;
        for (const observer of [...observers]) observer.observe(channel, 'http-on-examine-response');
        expect(seen).toEqual([{ sent: ['ezproxy', '_ga'], set: ['ezproxyl', 'ezproxyn', 'later', 'kept'] }]);
        // A request without cookies.
        respond('https://www.nature.com/a', 4_000_001);
        expect(seen[1]).toEqual({ sent: [], set: [] });
    });

    it('reads responses from the cache only when asked to', () => {
        const plain: string[] = [];
        const cached: string[] = [];
        watchPageResponses({ userContextId: 4_000_001 }, (response) => plain.push(response.url));
        watchPageResponses({ userContextId: 4_000_001 }, (response) => cached.push(response.url), { cached: true });
        const channel: any = {
            URI: { spec: 'https://login.ezproxy.example.edu/login' },
            isDocument: true,
            loadInfo: { isTopLevelLoad: true, originAttributes: { userContextId: 4_000_001 } },
            responseStatus: 302,
            getResponseHeader: () => { throw new Error('NS_ERROR_NOT_AVAILABLE'); },
        };
        channel.QueryInterface = () => channel;
        for (const observer of new Set(observers)) {
            const topics = (globalThis as any).Services.obs.addObserver.mock.calls.filter(([o]: any[]) => o === observer).map(([, topic]: any[]) => topic);
            if (topics.includes('http-on-examine-cached-response')) observer.observe(channel, 'http-on-examine-cached-response');
        }
        expect(plain).toEqual([]);
        expect(cached).toEqual(['https://login.ezproxy.example.edu/login']);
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
