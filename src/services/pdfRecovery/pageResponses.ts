/**
 * What a `<browser>` element's pages actually returned: each top-level
 * document response it loads, with its HTTP status and whether the site
 * marked it as a bot check. Decisions about a page (a check, the site's own
 * page, a page instead of the PDF) rest on these rather than on its title,
 * which a site words in the user's language.
 *
 * Esbuild-safe; also loaded by the webpack bundle through `checkWindow`.
 */

import { isMarkedChallenge } from '../pdfFetchDiagnostics';
import { isChallengeTitle } from './sites';

/** One top-level document response. */
export interface PageResponse {
    url: string;
    status: number;
    /** The site answered with a bot check (`isMarkedChallenge`), not, say, its paywall. */
    challenged: boolean;
    contentType: string;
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
 * Call `onResponse` for every top-level document response `target` loads
 * (redirects included), before Firefox shows or saves it; the channel comes
 * along for a caller that takes the response over. Returns the function that
 * stops watching.
 */
export function watchPageResponses(target: unknown, onResponse: (response: PageResponse, channel: any) => void): () => void {
    const observer = {
        observe(subject: any) {
            let channel: any;
            let response: PageResponse;
            try {
                channel = subject.QueryInterface(Ci.nsIHttpChannel);
                // The page itself, not a frame in it.
                if (!channel.isDocument || !channel.loadInfo?.isTopLevelLoad || channelBrowser(channel) !== target) return;
                let contentType = '';
                try { contentType = String(channel.getResponseHeader('Content-Type')).split(';')[0].trim().toLowerCase(); } catch { /* none */ }
                const status = Number(channel.responseStatus) || 0;
                response = { url: String(channel.URI?.spec ?? ''), status, challenged: isMarkedChallenge(channel), contentType };
            } catch {
                return;
            }
            onResponse(response, channel);
        },
    };
    Services.obs.addObserver(observer, 'http-on-examine-response');
    return () => Services.obs.removeObserver(observer, 'http-on-examine-response');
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
