import { openCheckWindow } from './checkWindow';
import { LIBRARY_TARGET_ID } from './library/link';
import type { createLibraryAccess } from './library/zotero';
import { attached } from './selection';
import { importedPapers } from './selectionInput';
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
    const panel = library.selection;
    await presentSelection(importedPapers(items), library, {
        hasRoute: true,
        guidance: 'Beaver will retry the sources available for the selected papers.',
        usesLibrary: paper => libraryItems.has(id(paper)),
        remaining: () => library.connected() && libraryItems.size ? library.remainingToday() : null,
        async run(papers, view, signal) {
            const chosen = new Map(papers.map(paper => [id(paper), paper]));
            const outcomes = new Map<string, string>();
            const version = library.connectionVersion;
            let interrupted = 'Not tried';
            const job = await recovery.runCard(key, papers.map(paper => refs.get(id(paper))!), {
                signal,
                openCheck: (url, site) => openCheckWindow(url, site, panel.openPublisher()),
                libraryTurn: async run => {
                    const entered = await takeTurn(signal, library.useSelectionPanel, async () => {
                        if (library.connectionVersion !== version) return;
                        await run();
                    });
                    if (!entered) interrupted = 'Institution busy';
                    else if (library.connectionVersion !== version) interrupted = 'Institution unavailable';
                },
                result(item, result) {
                    if (result.status === 'added' && result.created) outcomes.set(id(item), 'Saved');
                    else if (result.status === 'failed' && !result.reason) {
                        outcomes.set(id(item), result.challenged ? 'Publisher check needed' : 'No PDF found');
                    } else outcomes.set(id(item), libraryResult(result));
                },
                update(snapshot) {
                    if (signal.aborted || !view.open()) return;
                    const entries = snapshot.items.filter(item => item.inRun);
                    let done = 0;
                    let saved = 0;
                    for (const item of entries) {
                        if (item.state !== 'added' && item.state !== 'failed') continue;
                        done++;
                        if (item.state === 'added' && outcomes.get(id(item)) === 'Saved') saved++;
                        view.complete(chosen.get(id(item))!, item.state === 'added');
                    }
                    const current = entries.find(item => item.state === 'downloading')
                        ?? entries.find(item => item.state === 'waiting' && item.siteHost === snapshot.checking?.host);
                    if (!current) return view.waiting(done, saved, 'Finding PDFs…');
                    const status = current.siteHost === LIBRARY_TARGET_ID ? 'Checking library access'
                        : `Checking ${pdfRecoverySite(current.siteHost)?.name ?? 'the publisher site'}`;
                    view.advance(chosen.get(id(current))!, done, saved, !!snapshot.checking, status);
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
                    if (paper.outcome === 'Saved') paper.source = entry.siteHost === LIBRARY_TARGET_ID
                        ? library.kind() === 'vpn' ? 'Network' : 'Institution' : 'Publisher or repository';
                } else if (entry.state === 'failed') paper.outcome = outcome ?? 'Search failed';
                else if (signal.aborted || job?.phase === 'cancelled') paper.outcome = 'Cancelled';
                else if (entry.siteHost !== LIBRARY_TARGET_ID) paper.outcome = 'Not tried';
                else if (job?.signInTimedOut) paper.outcome = 'Sign-in needed';
                else paper.outcome = interrupted;
            }
            panel.clearPage();
            view.results(papers, papers.filter(p => p.outcome === 'Saved').length);
        },
    });
}
