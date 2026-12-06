/**
 * Where a page sits in a library sign-in's redirect chain.
 *
 * An article loaded through OpenAthens's redirector passes through up to four
 * phases, read from the order of the chain's top-level documents rather than
 * from lists of sign-in hosts or from page content:
 *
 * 1. `before`: the redirector, doi.org, and the publisher's hosts that send
 *    the user to OpenAthens (the attempt's sender hosts).
 * 2. `openathens`: `login.openathens.net`, OpenAthens's sign-in service.
 * 3. `idp`: after OpenAthens, the first host that is not OpenAthens, not a
 *    sender host and not on a sender host's base domain: the university's
 *    sign-in, two-factor pages (Duo, Microsoft, Okta).
 * 4. `returned`: after OpenAthens, a sender host, a host on a sender host's
 *    base domain, or a host of OpenAthens's managed proxy. OpenAthens hands
 *    back only once the identity provider is done.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

export type ChainPhase = 'before' | 'openathens' | 'idp' | 'returned';

/** OpenAthens's sign-in service. A page that settles there is its sign-in or organisation chooser. */
export const OPENATHENS_SIGN_IN_HOST = 'login.openathens.net';

/** Second-level labels under which a country domain registers names (`ac.uk`, `com.au`). */
const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org', 'or', 'ne', 'go', 'gc', 'nhs']);

/**
 * The registrable domain of a host (`sp.publisher.co.uk` → `publisher.co.uk`),
 * from Firefox's public suffix list when it is there, else by rule.
 */
export function baseDomain(host: string): string {
    const lower = host.toLowerCase();
    try {
        const etld = (globalThis as any).Services?.eTLD;
        if (etld) return etld.getBaseDomainFromHost(lower);
    } catch { /* an IP address or a bare name */ }
    const labels = lower.split('.');
    if (labels.length <= 2) return lower;
    const tld = labels[labels.length - 1];
    const sld = labels[labels.length - 2];
    const keep = tld.length === 2 && SECOND_LEVEL.has(sld) ? 3 : 2;
    return labels.slice(-keep).join('.');
}

/** Lowercase host of `url`, or null. */
export function hostOf(url: string): string | null {
    try {
        return new URL(url).hostname.toLowerCase() || null;
    } catch {
        return null;
    }
}

const isUnder = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** Any OpenAthens host. */
export function isOpenAthensHost(host: string): boolean {
    return isUnder(host, 'openathens.net');
}

/**
 * A host of OpenAthens's managed proxy, which serves a publisher's article
 * from its own host: one under `proxy.openathens.net`, or a strict subdomain
 * of `go.openathens.net`. Never the redirector itself.
 */
export function isProxyHost(host: string): boolean {
    return host.endsWith('.proxy.openathens.net') || host.endsWith('.go.openathens.net');
}

/**
 * The publisher's host a proxy host stands for, where it can be read off:
 * its first label, with `-` for `.` and `--` for `-`
 * (`www-nature-com.proxy.openathens.net` → `www.nature.com`). Null when it
 * is not a proxy host or the label does not read as a host.
 */
export function unwrapProxyHost(host: string): string | null {
    if (!isProxyHost(host)) return null;
    const label = host.split('.')[0];
    const unwrapped = label.split('--').map((part) => part.replace(/-/g, '.')).join('-');
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(unwrapped) && !unwrapped.includes('..') ? unwrapped : null;
}

/** The publisher's host behind `host`: itself, a proxy host unwrapped, or null (OpenAthens, or a proxy host that can't be read). */
export function publisherHost(host: string | null): string | null {
    if (!host) return null;
    if (isProxyHost(host)) return unwrapProxyHost(host);
    return isOpenAthensHost(host) ? null : host;
}

/**
 * Two-factor and identity hosts whose pages never load in the background,
 * wherever they show up in a chain: loading one can send the user a push.
 */
export function isTwoFactorHost(host: string): boolean {
    return isUnder(host, 'duosecurity.com') || host === 'login.microsoftonline.com' || isUnder(host, 'okta.com');
}

/** Most documents a chain may load before it counts as a loop. */
const MAX_DOCUMENTS = 25;
/** How often one URL may load before the chain counts as a loop. */
const MAX_REPEATS = 3;

/** Reads one attempt's redirect chain, a document response at a time. */
export class RedirectChain {
    private senders = new Set<string>();
    private senderBases = new Set<string>();
    private seen = new Map<string, number>();
    private count = 0;
    private last: string | null = null;
    /** The chain went through OpenAthens's sign-in. */
    enteredOpenAthens = false;
    /** The latest document's phase. */
    phase: ChainPhase = 'before';
    /** The chain reached the identity provider at some point. */
    reachedIdp = false;
    /** One URL reached three times from elsewhere, or too many documents: a sign-in loop. */
    looping = false;

    /** Whether `url` loaded as a document in this chain. */
    saw(url: string): boolean {
        return this.seen.has(url) || url === this.last;
    }

    /**
     * Record the next document response and return its phase. A bot check
     * (`challenged`) and a page loading itself again, as a check does once it
     * clears, are not steps of a loop and don't count toward one.
     */
    push(url: string, challenged = false): ChainPhase {
        const reload = url === this.last;
        this.last = url;
        if (!challenged && !reload) {
            this.count += 1;
            const repeats = (this.seen.get(url) ?? 0) + 1;
            this.seen.set(url, repeats);
            if (repeats >= MAX_REPEATS || this.count > MAX_DOCUMENTS) this.looping = true;
        }
        const host = hostOf(url);
        if (!host) return this.phase;
        this.phase = this.phaseOf(host);
        if (this.phase === 'idp') this.reachedIdp = true;
        return this.phase;
    }

    private phaseOf(host: string): ChainPhase {
        if (isTwoFactorHost(host)) return 'idp';
        if (host === OPENATHENS_SIGN_IN_HOST) {
            this.enteredOpenAthens = true;
            return 'openathens';
        }
        if (!this.enteredOpenAthens) {
            // OpenAthens's own hosts never make another host a return.
            if (!isOpenAthensHost(host)) {
                this.senders.add(host);
                this.senderBases.add(baseDomain(host));
            }
            return 'before';
        }
        if (isProxyHost(host) || this.senders.has(host) || this.senderBases.has(baseDomain(host))) return 'returned';
        if (isOpenAthensHost(host)) return this.phase === 'returned' ? 'returned' : 'openathens';
        // After the return, the publisher's pages are its own, sign-in or not.
        return this.phase === 'returned' ? 'returned' : 'idp';
    }
}
