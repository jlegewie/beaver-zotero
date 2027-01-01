import { openCheckWindow } from './checkWindow';
import { LIBRARY_TARGET_ID } from './library/link';
import { libraryRuledOut } from './library/types';
import type { createLibraryAccess } from './library/zotero';
import { attached, type Paper } from './selection';
import { paperReferences } from './selectionInput';
import { libraryResult, presentSelection, takeTurn } from './selectionJob';
import type { InstancePdfRecovery, PdfRecoveryItemRef, PdfRecoveryJobItem } from './service';
import { pdfRecoverySite } from './sites';

const id = (p: PdfRecoveryItemRef) => `${p.libraryId}-${p.itemKey}`;

/** Keep the card's sites, ordered fallbacks and import attribution on the original job. */
export async function getCardPdfs(key: string, items: PdfRecoveryJobItem[], recovery: InstancePdfRecovery,
    library: ReturnType<typeof createLibraryAccess>) {
    const refs = new Map(items.map(item => [id(item), item]));
    const libraryItems = new Set(items.filter(item => item.siteHost === LIBRARY_TARGET_ID
        || item.fallbacks?.some(copy => copy.siteHost === LIBRARY_TARGET_ID)).map(id));
    // A paper with a free copy falls back to the connected library when its sites give no PDF,
    // unless the library already ruled it out.
    // With a VPN already set up, don't ask to turn it on for papers that may not need it.
    const startedWithVpn = library.kind() === 'vpn';
    const usesLibrary = (paper: Paper) => libraryItems.has(id(paper))
        || (!!paper.doi && (library.connected() ? !libraryRuledOut(library.snapshot(), id(paper))
            : !startedWithVpn && library.kind() === 'vpn'));
    const panel = library.selection;
    await presentSelection(paperReferences(items), library, {
        hasRoute: true,
        usesFree: paper => {
            const item = refs.get(id(paper))!;
            return item.siteHost !== LIBRARY_TARGET_ID || !!item.fallbacks?.some(copy => copy.siteHost !== LIBRARY_TARGET_ID);
        },
        usesLibrary,
        remaining: () => library.connected() ? library.remainingToday() : null,
        async run(papers, view, signal) {
            const chosen = new Map(papers.map(paper => [id(paper), paper]));
            const outcomes = new Map<string, string>();
            const version = library.connectionVersion;
            let interrupted = 'Institution not tried';
            const requests = papers.map(paper => {
                const item = refs.get(id(paper))!;
                if (!usesLibrary(paper) || libraryItems.has(id(paper))) return item;
                return { ...item, fallbacks: [...(item.fallbacks ?? []), { siteHost: LIBRARY_TARGET_ID }] };
            });
            const job = await recovery.runCard(key, requests, {
                signal,
                openCheck: (url, site) => openCheckWindow(url, site, panel.openPublisher()),
                libraryTurn: async run => {
                    const entered = await takeTurn(signal, task => library.useSelectionPanel(task, signal), async () => {
                        if (library.connectionVersion !== version) return;
                        await run();
                    });
                    if (!entered) interrupted = 'Institution busy';
                    else if (library.connectionVersion !== version) interrupted = 'Institution unavailable';
                },
                evidence(item, evidence) {
                    chosen.get(id(item))!.evidence = evidence;
                },
                result(item, result, route) {
                    const outcome = result.status === 'added' && result.created ? 'Saved'
                        : result.status === 'failed' && !result.reason
                            ? result.challenged ? 'Publisher check needed' : 'No PDF found'
                            : libraryResult(result);
                    outcomes.set(id(item), outcome);
                    if (outcome === 'Saved') {
                        const paper = chosen.get(id(item))!;
                        paper.source = route === 'network' ? 'Network'
                            : route === 'institution' ? 'Institution' : 'Publisher or repository';
                    }
                },
                update(snapshot) {
                    if (signal.aborted || !view.open()) return;
                    const entries = snapshot.items.filter(item => item.inRun);
                    let done = 0;
                    let saved = 0;
                    for (const item of entries) {
                        // A fallback can fail before its own download starts.
                        if (item.state === 'waiting') outcomes.delete(id(item));
                        if (item.state !== 'added' && item.state !== 'failed') continue;
                        done++;
                        const created = item.state === 'added' && outcomes.get(id(item)) === 'Saved';
                        if (created) saved++;
                        view.complete(chosen.get(id(item))!, created, item.state === 'added' && !created);
                    }
                    const current = entries.find(item => item.state === 'downloading')
                        ?? entries.find(item => item.state === 'waiting' && item.siteHost === snapshot.checking?.host);
                    if (!current) {
                        const waiting = entries.some(item => item.state === 'waiting' && item.siteHost !== LIBRARY_TARGET_ID);
                        return view.waiting(done, saved, snapshot.queued ? 'Waiting for another PDF search to finish…'
                            : waiting ? 'Checking free sources' : view.waitingForAccess);
                    }
                    const status = current.siteHost !== LIBRARY_TARGET_ID
                        ? `Checking ${pdfRecoverySite(current.siteHost)?.name ?? 'the publisher site'}`
                        : snapshot.checking ? view.checkingAccess : 'Checking network access';
                    view.advance(chosen.get(id(current))!, done, saved, !!snapshot.checking, status,
                        current.siteHost === LIBRARY_TARGET_ID ? entries.length : undefined);
                },
            });
            if (!view.open()) return;
            const entries = new Map(job?.items.filter(item => item.inRun).map(item => [id(item), item]));
            for (const paper of papers) {
                const entry = entries.get(id(paper));
                const outcome = outcomes.get(id(paper));
                if (!entry) paper.outcome = libraryItems.has(id(paper)) ? 'Institution unavailable' : 'Not tried';
                else if (entry.state === 'added') {
                    paper.attachmentKey = entry.attachmentKey;
                    paper.outcome = outcome === 'Saved' ? 'Saved' : attached;
                } else if (entry.state === 'failed') paper.outcome = outcome ?? 'Search failed';
                else if (signal.aborted || job?.phase === 'cancelled') paper.outcome = 'Stopped';
                else if (entry.siteHost !== LIBRARY_TARGET_ID) paper.outcome = 'Publisher check incomplete';
                else if (job?.signInTimedOut) paper.outcome = 'Sign-in timed out';
                else paper.outcome = interrupted;
            }
            panel.clearPage();
            view.results(papers, papers.filter(p => p.outcome === 'Saved').length);
        },
    });
}
