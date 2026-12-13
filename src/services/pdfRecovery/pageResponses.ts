/**
 * What a `<browser>` element's pages actually returned: each top-level
 * document response it loads, with its HTTP status and whether the site
 * marked it as a bot check. Decisions about a page (a check, the site's own
 * page, a page instead of the PDF) rest on these rather than on its title,
 * which a site words in the user's language.
 *
 * Esbuild-safe; also loaded by the webpack bundle through `checkWindow`.
 */

import { isMarkedChallenge, readHeader } from '../pdfFetchDiagnostics';
import { isChallengeTitle } from './sites';

/** One top-level document response. */
export interface PageResponse {
    url: string;
    status: number;
    /** The site answered with a bot check (`isMarkedChallenge`), not, say, its paywall. */
    challenged: boolean;
    /**
     * A file rather than a page: typed as a PDF or a generic download, or
     * sent as an attachment. Sites send a PDF either way.
     */
    file: boolean;
    /**
     * The names of the cookies the request sent and of those the response
     * set (not those it cleared), never their values: a library proxy's
     * session shows in them.
     */
    cookies: { sent: string[]; set: string[] };
}

/** Content types a site sends a file under when it does not call it a PDF. */
const DOWNLOAD_TYPES = new Set(['application/octet-stream', 'binary/octet-stream', 'application/download', 'application/x-download', 'application/force-download']);

/** The names of the cookies in a `Cookie` request header. */
function sentCookieNames(header: string): string[] {
    return header.split(';').map((cookie) => cookie.split('=')[0].trim()).filter(Boolean);
}

/**
 * The names of the cookies `Set-Cookie` response headers (joined by Gecko
 * with newlines) set to a value, leaving out those they clear: an empty
 * value, a `Max-Age` of 0 or less, or an `Expires` in the past.
 */
function setCookieNames(header: string): string[] {
    const names: string[] = [];
    for (const line of header.split('\n')) {
        const [pair, ...attributes] = line.split(';');
        const at = pair.indexOf('=');
        const name = (at < 0 ? '' : pair.slice(0, at)).trim();
        if (!name || !pair.slice(at + 1).trim()) continue;
        const values = new Map(attributes.map((attribute) => {
            const at = attribute.indexOf('=');
            return [(at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase(), at < 0 ? '' : attribute.slice(at + 1).trim()];
        }));
        // A valid `Max-Age` wins over `Expires`, as in Gecko.
        const maxAge = /^-?\d+$/.test(values.get('max-age') ?? '') ? Number(values.get('max-age')) : null;
        const expires = Date.parse(values.get('expires') ?? '');
        const cleared = maxAge !== null ? maxAge <= 0 : expires <= Date.now();
        if (!cleared) names.push(name);
    }
    return names;
}

/** A channel's request header, or '' when it has none. */
function requestHeader(channel: any, name: string): string {
    try {
        return String(channel.getRequestHeader(name) ?? '');
    } catch {
        return '';
    }
}

/** The `<browser>` element a network channel loads into. */
function channelBrowser(channel: any): unknown {
    for (const callbacks of [channel?.notificationCallbacks, channel?.loadGroup?.notificationCallbacks]) {
        try {
            const element = callbacks?.getInterface(Ci.nsILoadContext)?.topFrameElement;
            if (element) return element;
        } catch { /* not a browser load */ }
    }
    return null;
}

/**
 * Whose loads a watcher sees: one `<browser>` element's, or every browser's
 * in a cookie container (`userContextId`). A window in a container replaces
 * its `<browser>` element as it opens, so it is watched by its container.
 */
export type PageTarget = unknown | { userContextId: number };

function isContainerTarget(target: PageTarget): target is { userContextId: number } {
    return !!target && typeof target === 'object' && typeof (target as any).userContextId === 'number'
        && !('loadURI' in (target as object));
}

/** Whether `channel` loads into `target`. */
function loadsInto(channel: any, target: PageTarget): boolean {
    if (isContainerTarget(target)) return channel.loadInfo?.originAttributes?.userContextId === target.userContextId;
    return channelBrowser(channel) === target;
}

/**
 * Call `onResponse` for every top-level document response `target` loads
 * (redirects included), before Firefox shows or saves it; the channel comes
 * along for a caller that takes the response over, or cancels it. With
 * `cached`, responses read from the cache count too. Returns the function
 * that stops watching.
 */
export function watchPageResponses(
    target: PageTarget,
    onResponse: (response: PageResponse, channel: any, cached: boolean) => void,
    options: { cached?: boolean } = {},
): () => void {
    const observer = {
        observe(subject: any, topic: string) {
            let channel: any;
            let response: PageResponse;
            try {
                channel = subject.QueryInterface(Ci.nsIHttpChannel);
                // The page itself, not a frame in it.
                if (!channel.isDocument || !channel.loadInfo?.isTopLevelLoad || !loadsInto(channel, target)) return;
                const status = Number(channel.responseStatus) || 0;
                const contentType = readHeader(channel, 'content-type').split(';')[0].trim();
                const file = status >= 200 && status < 300 && (contentType === 'application/pdf'
                    || DOWNLOAD_TYPES.has(contentType)
                    || readHeader(channel, 'content-disposition').trimStart().startsWith('attachment'));
                const cookies = { sent: sentCookieNames(requestHeader(channel, 'cookie')), set: setCookieNames(readHeader(channel, 'set-cookie')) };
                response = { url: String(channel.URI?.spec ?? ''), status, challenged: isMarkedChallenge(channel), file, cookies };
            } catch {
                return;
            }
            onResponse(response, channel, topic === 'http-on-examine-cached-response' || topic === 'http-on-examine-merged-response');
        },
    };
    const topics = ['http-on-examine-response', ...(options.cached ? ['http-on-examine-cached-response', 'http-on-examine-merged-response'] : [])];
    for (const topic of topics) Services.obs.addObserver(observer, topic);
    return () => {
        for (const topic of topics) Services.obs.removeObserver(observer, topic);
    };
}

/**
 * Cancel every request in `userContextId`'s container to a host `blocks`
 * names, before it is sent or read from the cache: pages, frames and their
 * scripts alike. `blocks` is also told whether the request loads the page
 * itself (`topLevel`). `onBlocked` learns of each blocked document: its host,
 * and whether it was the page itself rather than a frame. Returns the
 * function that stops blocking.
 */
export function blockRequests(
    userContextId: number,
    blocks: (host: string, topLevel: boolean) => boolean,
    onBlocked: (host: string, topLevel: boolean) => void,
): () => void {
    const observer = {
        observe(subject: any) {
            try {
                const channel = subject.QueryInterface(Ci.nsIHttpChannel);
                if (channel.loadInfo?.originAttributes?.userContextId !== userContextId) return;
                const host = String(channel.URI?.host ?? '').toLowerCase();
                const topLevel = !!channel.isDocument && !!channel.loadInfo?.isTopLevelLoad;
                if (!host || !blocks(host, topLevel)) return;
                channel.cancel(Cr.NS_BINDING_ABORTED);
                if (channel.isDocument) onBlocked(host, topLevel);
            } catch { /* not an HTTP request, or already done */ }
        },
    };
    Services.obs.addObserver(observer, 'http-on-modify-request');
    return () => Services.obs.removeObserver(observer, 'http-on-modify-request');
}

/** Lowercase host of `url`, or null. */
export function hostOfUrl(url: string): string | null {
    try {
        return new URL(url).hostname.toLowerCase() || null;
    } catch {
        return null;
    }
}

/**
 * Whether the page at `location` is a bot check, by what its server said
 * (`last`, the latest response) or, failing that, its title.
 */
export function isCheckPage(last: PageResponse | null, location: string, title: string): boolean {
    if (isChallengeTitle(title)) return true;
    return !!last?.challenged && !!location && hostOfUrl(last.url) === hostOfUrl(location);
}
