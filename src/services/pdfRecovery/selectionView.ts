import { LIBRARY_FALLBACK_NAME, pdfRequestLimitExplanation } from './library/types';
import { attached, type Discovery, type Paper, type PaperTarget } from './selection';
import type { LibraryPage, PageChange } from './libraryDiscovery';
import { systemDelay } from '../../utils/systemTimers';
import { MAX_REPORT_NOTE, noteIssue, previewReport } from './problemReport';

interface ReviewAccess {
    changePage?(action: PageChange): void;
    usesInstitution?(paper: Paper): boolean;
    usesFree?(paper: Paper): boolean;
    connect?(): void;
    vpn?(): boolean;
}

// Only offer another run for an interruption or a failure that could clear on retry.
const retryable = new Set([
    'Stopped', 'Timed out', 'Sign-in timed out', 'Sign-in needed', 'Search failed',
    'Could not save PDF', 'Download failed', 'Could not open browser', 'Could not open article',
    'DOI lookup failed', 'Could not check item', 'Publisher check incomplete', 'Publisher check needed',
    'Institution busy', 'Institution not tried', 'Institution unavailable', 'DOI changed', 'Not tried', 'Could not check attachments',
]);

function emptyLibraryPage(page: LibraryPage): [string, string] {
    if (page.error) return [page.error, page.error === 'Zotero library excluded'
        ? 'Enable My Library in Libraries & Files, then check again.' : ''];
    const navigation = page.older ? 'Choose Next to keep checking earlier additions.' : page.newer ? 'Choose Previous to go back.' : '';
    if (page.incomplete || page.historyUnavailable) return ['Could not check all papers', navigation];
    if (page.older) return ['No matches on this page', navigation];
    if (page.previous) return ['No skipped papers to review', navigation];
    if (page.downloading) return ['PDF download in progress', 'Check again when the download finishes.'];
    if (page.omitted) return ['No new papers to search', ''];
    if (page.newer) return ['No more papers on this page', navigation];
    return ['No missing PDFs found', 'Beaver checks journal articles, conference papers and preprints with a valid DOI and no PDF or EPUB.'];
}

type SegmentState = 'existing' | 'added' | 'failed' | 'current' | 'checked' | 'pending';

/** Trusted chrome only. No metadata or control is injected into a publisher's document. */
export class SelectionView {
    private readonly root: HTMLElement;
    private stop?: HTMLButtonElement;
    private readonly title: HTMLElement;
    private readonly detail: HTMLElement;
    private readonly body: HTMLElement;
    private readonly footer: HTMLElement;
    private readonly progress: HTMLElement;
    private readonly states = new Map<Paper, SegmentState>();
    private current?: Paper;
    private institutionPass = false;
    private readonly count: HTMLElement;
    refreshReview?: () => void;
    more?: () => void;
    retry?: (papers: Paper[]) => void;
    connect?: () => void;
    private readonly notice: HTMLElement;
    private institution = LIBRARY_FALLBACK_NAME;

    constructor(doc: Document, scope: string, private close: () => void, private cancel: () => void,
        private reveal?: (paper: PaperTarget) => Promise<boolean>, private institutionName: () => string | null = () => null,
        private intent: 'single' | 'batch' | 'test' = 'batch', private readonly choices = new Map<string, boolean>()) {
        this.root = doc.getElementById('pdf-selection')!;
        const heading = this.node('header');
        const logo = this.node('img');
        logo.src = 'chrome://beaver/content/icons/beaver.png';
        logo.alt = '';
        const caption = this.node('div', scope);
        caption.title = scope;
        this.title = this.node('h1', 'Checking for missing PDFs…');
        this.title.setAttribute('role', 'status');
        const top = this.node('div');
        const signIn = this.node('h1');
        signIn.id = 'pdf-sign-in';
        signIn.setAttribute('role', 'status');
        top.append(caption, this.title, signIn);
        heading.append(logo, top);
        this.detail = this.node('p');
        this.body = this.node('section');
        this.footer = this.node('footer');
        this.progress = this.node('div');
        this.progress.className = 'paper-progress';
        this.progress.hidden = true;
        this.progress.setAttribute('role', 'progressbar');
        this.progress.setAttribute('aria-label', 'PDF search progress');
        this.count = this.node('strong');
        this.notice = this.node('div');
        this.notice.className = 'busy-notice';
        this.notice.setAttribute('role', 'status');
        this.root.replaceChildren(heading, this.detail, this.progress, this.body, this.notice, this.footer);
        this.panel();
    }

    get doc() {
        return this.root.ownerDocument;
    }

    get checkingAccess() {
        return `Checking access through ${this.institution}`;
    }

    get waitingForAccess() {
        return `Waiting for ${this.institution}…`;
    }

    private display(text: string) {
        const name = this.institution;
        const subject = name === LIBRARY_FALLBACK_NAME ? 'Your institution' : name;
        switch (text) {
            case 'Institution': return subject;
            case 'Institution not tried': return `${subject} not tried`;
            case 'Institution unavailable': return `${subject} unavailable`;
            case 'Institution busy': return `${subject} busy`;
            case 'Institution link disabled': return `Link to ${name} disabled`;
            case 'No institution link for this publisher': return `No link through ${name} for this publisher`;
            case 'Publisher unavailable through institution': return `Publisher unavailable through ${name}`;
            default: return text;
        }
    }

    open() {
        return !!this.doc.defaultView && !this.doc.defaultView.closed;
    }

    checking() {
        this.refreshReview = undefined;
        this.notice.textContent = '';
        this.detail.className = '';
        this.title.textContent = 'Checking for missing PDFs…';
        this.detail.textContent = '';
        this.body.replaceChildren();
        this.footer.replaceChildren(this.button('Cancel', this.close));
    }

    private node<K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] {
        const el = this.doc.createElementNS('http://www.w3.org/1999/xhtml', tag) as HTMLElementTagNameMap[K];
        if (text) el.textContent = text;
        return el;
    }

    private button(text: string, click: () => void, primary = false) {
        const button = this.node('button', text);
        if (primary) button.className = 'primary';
        button.addEventListener('click', click);
        return button;
    }

    private panel() {
        this.doc.documentElement.setAttribute('data-selection', 'panel');
        this.doc.title = this.intent === 'test' ? 'Beaver · Test library access' : 'Beaver · Find missing PDFs';
    }

    private addReveal(description: HTMLElement, paper: PaperTarget) {
        const reveal = this.reveal;
        if (!reveal) return;
        const link = this.button('Show in Zotero', async () => {
            if (!await reveal(paper)) {
                link.disabled = true;
                link.textContent = 'Could not show in Zotero';
            }
        });
        link.className = 'reveal';
        link.setAttribute('aria-label', 'Show in Zotero — ' + paper.title);
        description.append(link);
    }

    private row(paper: Paper, box?: HTMLInputElement) {
        const row = this.node(box ? 'label' : 'div');
        row.className = 'paper';
        const description = this.node('div');
        description.append(this.node('b', paper.title));
        if (paper.byline) description.append(this.node('small', paper.byline));
        if (!box) this.addReveal(description, paper);
        if (box && paper.review) description.append(this.node('small', paper.review.reason));
        if (box) row.append(box);
        row.append(description);
        if (paper.outcome) {
            const status = this.node('strong', this.display(paper.outcome));
            if (paper.outcome === 'Saved' || paper.outcome === 'Matched') status.className = 'saved';
            const result = this.node('div');
            result.className = 'outcome';
            result.append(status);
            const source = paper.source ?? (paper.outcome === 'Stopped' || paper.outcome === 'Institution not tried' || paper.outcome === 'Daily limit reached' ? paper.freeResult : undefined);
            if (source) result.append(this.node('small', this.display(source)));
            row.append(result);
        }
        return row;
    }

    private connectButton(connect: () => void) {
        const button = this.button('Connect your institution', connect);
        button.className = 'reveal';
        return button;
    }

    private allowance(remaining: number | null, requests: number, free: number, selected: number, connect?: () => void) {
        const warn = remaining !== null && requests > remaining;
        const expanded = this.detail.querySelector('details')?.open;
        this.detail.className = warn ? 'review-allowance allowance-warning' : 'review-allowance';
        if (remaining === null) {
            this.detail.textContent = free ? 'Beaver will look for free copies. ' : '';
            if (connect) this.detail.append(this.connectButton(connect));
            return;
        }
        const name = this.institutionName()?.trim() || LIBRARY_FALLBACK_NAME;
        const institutionOnly = selected - free;
        const left = `${remaining} PDF request${remaining === 1 ? '' : 's'} left`;
        const sources: string[] = [];
        if (free) {
            // Papers with a free source can still use a request.
            const then = !remaining || !requests ? '' : requests > institutionOnly ? ` first, then try ${name} if needed` : ' first';
            sources.push(`Beaver will check ${free} ${free === 1 ? 'paper' : 'papers'} for free copies${then}.`);
            if (institutionOnly) {
                const subject = institutionOnly === 1 ? '1 paper needs' : `${institutionOnly} papers need`;
                sources.push(`${subject} access through ${name}.`);
            }
        }
        if (!warn) {
            if (requests && !institutionOnly) {
                this.detail.textContent = `Beaver will look for free copies first, then try ${name}. You have ${left} today.`;
            } else {
                if (requests) sources.push(free ? `You have ${left} today.` : `You have ${left} through ${name} today.`);
                this.detail.textContent = sources.join(' ');
            }
            return;
        }
        const heading = this.node('strong', remaining ? `${left} through ${name} today` : `Daily limit reached for ${name}`);
        if (!remaining) sources.push(`You can try ${name} again tomorrow.`);
        else {
            if (free) sources.push('Free copies don’t count.');
            sources.push('Some papers may have to wait until tomorrow.');
        }
        const why = this.node('details');
        why.open = !!expanded;
        why.append(this.node('summary', 'Why this limit?'), pdfRequestLimitExplanation(name));
        this.detail.replaceChildren(heading, sources.join(' '), why);
    }

    private libraryNavigation(page: LibraryPage, size: number, tools: HTMLElement, change: (action: PageChange) => void) {
        if (page.historyUnavailable) this.body.append(this.node('small', 'Some history is unavailable. You may see papers already searched.'));
        if (page.incomplete) this.body.append(this.node('small', 'Some papers could not be checked.'));
        const note = this.node('small', size && !page.previous ? 'Papers with a DOI and no attached PDF or EPUB.' : '');
        note.className = 'history-note';
        if (page.previous || page.omitted || page.hasHistory) {
            let text = 'Some previously checked papers may be hidden.';
            if (page.previous) text = size ? 'Select papers to try again.' : '';
            else if (page.omitted) {
                const complete = !page.older && !page.newer && !page.incomplete && !page.historyUnavailable;
                const count = complete ? page.omitted : 'Some';
                text = count === 1 ? '1 previously checked paper is hidden.' : `${count} previously checked papers are hidden.`;
            }
            const link = this.button(page.previous ? 'Back to missing PDFs' : 'Review skipped papers',
                () => change('toggleHistory'));
            link.className = 'reveal';
            if (note.hasChildNodes()) note.append(' ');
            if (text) note.append(text, ' ');
            note.append(link);
        }
        if (note.hasChildNodes()) this.body.append(note);
        if (page.newer) {
            const previous = this.button('Previous', () => change('newer'));
            previous.className = 'previous-page';
            tools.append(previous);
        }
        const older = page.older;
        if (older) {
            const next = this.button('Next', () => change(older));
            next.className = 'next-page';
            tools.append(next);
        }
    }

    async review({ papers, skipped, skippedItems, canRetry, page }: Discovery, remaining: () => number | null, retry: () => void,
        start: (chosen: Paper[]) => void, access: ReviewAccess = {}) {
        const size = papers.length;
        const skippedCount = [...skipped.values()].reduce((sum, n) => sum + n, 0);
        const reasons = [...skipped].map(([reason, n]) => `${reason} (${n})`).join(' · ');
        this.body.replaceChildren();
        this.detail.className = '';
        if (page) this.body.scrollTop = 0;
        if (skippedCount) {
            const singleSkip = !size && skippedCount === 1;
            const group = this.node('details');
            group.open = !size;
            const summary = this.node('summary');
            summary.className = 'skipped';
            summary.append(this.node('strong', `${skippedCount} skipped`), this.node('span', reasons));
            group.append(summary);
            for (const [index, item] of skippedItems.entries()) {
                if (index && index % 100 === 0) {
                    await systemDelay(0);
                    if (this.doc.defaultView?.closed || !this.body.isConnected) return;
                }
                const row = this.node('div');
                row.className = 'skip-item';
                row.append(this.node('b', item.title));
                if (!singleSkip) row.append(this.node('small', item.reason));
                if (!item.deleted) this.addReveal(row, item);
                if (singleSkip) this.body.append(row);
                else group.append(row);
            }
            if (!singleSkip) this.body.append(skippedItems.length ? group : summary);
        }
        const again = this.button('Check again', retry);
        const tools = this.node('aside');
        if (page && access.changePage) {
            this.libraryNavigation(page, size, tools, access.changePage);
            if (page.error || page.incomplete || page.historyUnavailable || (!size && page.downloading)) tools.prepend(again);
            if (!size) {
                [this.title.textContent, this.detail.textContent] = emptyLibraryPage(page);
                if (tools.childElementCount) this.body.append(tools);
                const done = this.button('Done', this.close, true);
                this.footer.replaceChildren(done);
                (tools.querySelector('button') ?? this.body.querySelector('button') ?? done).focus();
                return;
            }
        }
        if (!size) {
            const allAttached = skipped.size === 1 && skipped.has(attached);
            const noDoi = skipped.size === 1 && skipped.has('No valid DOI');
            this.title.textContent = allAttached ? (skippedCount === 1 ? 'This paper already has an attachment' : `All ${skippedCount} papers already have attachments`)
                : noDoi ? (skippedCount === 1 ? 'This paper needs a valid DOI' : 'These papers need valid DOIs')
                : skipped.size === 1 ? [...skipped.keys()][0] : 'No papers to search';
            const missing = skipped.get('No valid DOI');
            const guidance = [];
            if (missing) guidance.push(`Add or correct the ${missing === 1 ? 'DOI' : 'DOIs'} in Zotero, then check again.`);
            if (skipped.has('Unsupported item type')) guidance.push('Select journal articles, conference papers or preprints with a DOI.');
            this.detail.textContent = skippedCount ? guidance.join(' ') : 'There are no papers to check.';
            const done = this.button('Done', this.close, true);
            this.footer.replaceChildren(...(canRetry || skipped.has('No valid DOI') || skipped.has('Download in progress') ? [again] : []), done);
            done.focus();
            return;
        }
        const paged = page?.older || page?.newer;
        this.title.textContent = page ? (page.previous ? 'Skipped papers' : 'Papers without PDFs')
            : `${size} ${size === 1 ? 'paper needs' : 'papers need'} a PDF`;
        const boxes: HTMLInputElement[] = [];
        const keys = papers.map(paper => `${paper.libraryId}-${paper.itemKey}`);
        const all = this.node('input');
        all.type = 'checkbox';
        const label = this.node('label', paged ? 'Select page' : 'Select all');
        label.prepend(all);
        tools.prepend(label);
        if (canRetry) tools.append(again);
        tools.inert = true;
        this.body.append(tools);
        const selected = this.node('strong');
        selected.setAttribute('role', 'status');
        const find = this.button('', () => start(papers.filter((_, i) => boxes[i].checked)), true);
        const update = () => {
            const n = boxes.filter(box => box.checked).length;
            selected.textContent = `${n} of ${size} selected` + (paged ? ' on this page' : '');
            find.textContent = n === 1 ? 'Find PDF' : 'Find PDFs';
            find.disabled = !n;
            const count = (uses?: (paper: Paper) => boolean) => uses ? papers.filter((p, i) => boxes[i].checked && uses(p)).length : n;
            const requests = count(access.usesInstitution);
            const vpn = access.vpn?.();
            if (requests && vpn) {
                this.detail.className = 'review-allowance';
                this.detail.textContent = 'Connect to your university VPN before starting the search.';
            } else this.allowance(remaining(), requests, count(access.usesFree), n, vpn ? undefined : access.connect);
            all.checked = n === size;
            all.indeterminate = n > 0 && n < size;
        };
        all.addEventListener('change', () => {
            boxes.forEach((box, i) => {
                box.checked = all.checked;
                this.choices.set(keys[i], box.checked);
            });
            update();
        });
        // Keep the window responsive while adding a long list.
        for (const [i, paper] of papers.entries()) {
            if (i && i % 100 === 0) {
                await systemDelay(0);
                if (this.doc.defaultView?.closed || !tools.isConnected) return;
            }
            const box = this.node('input');
            box.type = 'checkbox';
            box.checked = this.choices.get(keys[i]) ?? paper.review?.checked ?? true;
            box.addEventListener('change', () => {
                this.choices.set(keys[i], box.checked);
                update();
            });
            boxes.push(box);
            this.body.append(this.row(paper, box));
        }
        tools.inert = false;
        this.refreshReview = update;
        update();
        this.footer.replaceChildren(selected, this.button('Cancel', this.close), find);
        all.focus();
    }

    working(papers: Paper[]) {
        this.institution = this.institutionName()?.trim() || LIBRARY_FALLBACK_NAME;
        this.refreshReview = undefined;
        this.notice.textContent = '';
        this.detail.className = 'current-paper';
        this.detail.textContent = '';
        this.root.setAttribute('data-running', 'true');
        this.title.textContent = 'Starting PDF search…';
        this.body.replaceChildren();
        this.progress.hidden = papers.length < 2;
        this.progress.style.setProperty('--papers', String(papers.length));
        for (const paper of papers) {
            const element = this.node('span');
            element.className = 'bl-segment';
            this.states.set(paper, 'pending');
            this.progress.append(element);
        }
        this.updateProgress(0, 0);
        this.stop = this.button('Stop', this.cancel);
        this.footer.replaceChildren(this.count, this.stop);
        this.stop.focus();
    }

    complete(paper: Paper, added: boolean, existing = false) {
        const state = existing ? 'existing' : added ? 'added' : 'failed';
        if (!this.states.has(paper) || this.states.get(paper) === state) return;
        // Re-adding it puts it after the papers that finished before.
        this.states.delete(paper);
        this.states.set(paper, state);
        this.fillProgress();
    }

    /**
     * Fill the bar from the left, whichever paper is searched next: free copies
     * are searched before the institution's, so papers finish out of list order.
     */
    private fillProgress() {
        // Finished papers sort first, in the order they finished. Once the institution is
        // searched, a paper without a free copy is only waiting for its turn there.
        const rest: SegmentState[] = ['checked', 'current', 'pending'];
        const filled = [...this.states.values()].map(state => this.institutionPass && state === 'checked' ? 'pending' : state)
            .sort((a, b) => rest.indexOf(a) - rest.indexOf(b));
        for (const [i, state] of filled.entries()) {
            const segment = this.progress.children[i] as HTMLElement;
            if (segment.dataset.state !== state) segment.dataset.state = state;
        }
    }

    waiting(done: number, saved: number, status: string) {
        this.panel();
        if (this.title.textContent !== status) this.title.textContent = status;
        this.updateProgress(done, saved);
        this.detail.textContent = '';
        this.detail.removeAttribute('title');
    }

    advance(paper: Paper, done: number, saved: number, browser = false, status = 'Checking free sources', institutionTotal?: number) {
        if (this.title.textContent !== status) this.title.textContent = status;
        if (this.current !== paper) {
            const title = this.intent === 'test' && paper.byline ? paper.byline : paper.title;
            this.detail.replaceChildren(this.node('strong', 'Current paper'), this.node('cite', title));
            this.detail.title = title;
        }
        this.updateProgress(done, saved, paper, institutionTotal);
        if (browser) this.doc.documentElement.setAttribute('data-selection', 'browser');
        else this.panel();
    }

    private updateProgress(done: number, saved: number, current?: Paper, institutionTotal?: number) {
        // A free search can leave a paper waiting for a second pass through the library.
        if (this.current !== current) {
            if (this.current && this.states.get(this.current) === 'current') this.states.set(this.current, 'checked');
            if (current) this.states.set(current, 'current');
            this.current = current;
        }
        this.institutionPass = institutionTotal !== undefined;
        this.fillProgress();
        const total = institutionTotal ?? this.states.size;
        // Papers still to resolve can outnumber the requests left today.
        const left = total - done;
        const progress = institutionTotal ? `${left} ${left === 1 ? 'paper' : 'papers'} left` : `${done} of ${total} checked`;
        this.count.textContent = `${progress} · ${saved} ${this.intent === 'test' ? 'matched' : 'saved'}`;
        this.progress.setAttribute('aria-valuemax', String(total));
        this.progress.setAttribute('aria-valuenow', String(done));
        this.progress.setAttribute('aria-valuetext', this.count.textContent);
    }

    stopping() {
        this.panel();
        this.title.textContent = 'Stopping…';
        if (this.stop) this.stop.disabled = true;
    }

    private async report(papers: Paper[], entry: HTMLButtonElement) {
        const previous = this.title.textContent;
        const scroll = this.body.scrollTop;
        const body = this.node('section');
        const footer = this.node('footer');
        const detail = this.node('p');
        this.body.replaceWith(body);
        this.footer.replaceWith(footer);
        this.detail.replaceWith(detail);
        const restore = () => {
            body.replaceWith(this.body);
            footer.replaceWith(this.footer);
            detail.replaceWith(this.detail);
            this.title.textContent = previous;
            this.body.scrollTop = scroll;
            if (entry.disabled) this.footer.querySelector<HTMLButtonElement>('button.primary')?.focus();
            else entry.focus();
        };
        const back = this.button('Back', restore);
        this.title.textContent = 'Report a problem';
        detail.textContent = 'Loading recent PDF searches…';
        footer.append(back);
        back.focus();
        const report = await previewReport(papers).catch(() => 'Couldn’t load the report details.');
        if (!body.isConnected || !this.open()) return;
        if (typeof report === 'string') {
            detail.textContent = report;
            return;
        }

        const { retrievals } = report;
        const n = retrievals.length;
        const scope = n < papers.length ? `${n} of ${papers.length} items`
            : n === 1 ? 'this item' : `all ${n} items`;
        const searches = retrievals.reduce((total, item) => total + (item.previous?.length ?? 0), n);
        const history = searches > n ? 'recent PDF search history' : 'this PDF search';
        detail.textContent = `Beaver support receives your note and ${history} for ${scope}. This can include DOIs, publishers, institutions, access methods, timing and results. Reports are linked to your account and deleted after 30 days.`;

        const note = this.node('textarea');
        note.id = 'pdf-report-note';
        note.rows = 3;
        note.maxLength = MAX_REPORT_NOTE;
        note.spellcheck = false;
        note.autocomplete = 'off';
        note.placeholder = 'What happened? (optional)';
        note.setAttribute('aria-label', note.placeholder);
        const hint = this.node('small');
        hint.id = 'pdf-report-hint';
        hint.setAttribute('role', 'status');
        note.setAttribute('aria-describedby', hint.id);
        const details = this.node('details');
        const earlier = searches > n ? ` (${searches - n} earlier)` : '';
        const count = searches === 1 ? '' : ` · ${searches} searches${earlier}`;
        const summary = this.node('summary', `Report details${count}${report.historyOmitted ? ' · Some older searches were omitted' : ''}`);
        const data = this.node('pre');
        details.append(summary);
        if (n < papers.length) details.append(this.node('small', 'Items without search details are omitted.'));
        if (report.historyUnavailable) details.append(this.node('small', 'Some earlier search details were unavailable.'));
        if (retrievals.some(item => item.truncated || item.previous?.some(run => run.truncated))) {
            details.append(this.node('small', 'Some source attempts were omitted.'));
        }
        details.append(data);
        body.className = 'pdf-report';
        body.append(note, hint, details);
        const send = this.button('Send report', async () => {
            if (send.disabled || !send.isConnected || noteIssue(note.value)) return;
            send.disabled = true;
            note.disabled = true;
            send.textContent = 'Sending…';
            footer.replaceChildren(send);
            const active = () => this.open() && send.isConnected;
            const status = await report.send(note.value, active);
            if (!active()) return;
            if (status === 'blocked') {
                detail.textContent = 'Report not sent. Check that you’re signed in and still have access to all items.';
                detail.setAttribute('role', 'alert');
                footer.replaceChildren(back);
                back.focus();
                return;
            }
            entry.disabled = true;
            entry.textContent = status === 'sent' ? 'Report sent'
                : status === 'rejected' ? 'Report not sent' : 'Delivery unconfirmed';
            this.title.textContent = entry.textContent;
            detail.textContent = status === 'sent'
                ? 'Thank you for helping us improve PDF searches.'
                : status === 'rejected' ? 'Beaver couldn’t accept this report. For help, email contact@beaverapp.ai.'
                : 'We couldn’t confirm delivery. Beaver won’t resend this report. For help, email contact@beaverapp.ai.';
            body.replaceChildren();
            const done = this.button('Back to results', restore, true);
            footer.replaceChildren(done);
            done.focus();
        }, true);
        details.addEventListener('toggle', () => {
            if (!details.open) return;
            if (!data.textContent) data.textContent = JSON.stringify({ retrievals }, null, 2);
            details.scrollIntoView?.({ block: 'start' });
        });
        note.addEventListener('input', () => {
            const issue = noteIssue(note.value);
            hint.textContent = issue ?? '';
            note.setAttribute('aria-invalid', String(!!issue));
            send.disabled = !!issue;
        });
        footer.append(send);
        note.focus();
    }

    testResults(papers: Paper[], checked: number, matched: number, status: string, sending = false) {
        this.panel();
        this.progress.hidden = true;
        this.title.textContent = `${checked} of ${papers.length} checked · ${matched} matching ${matched === 1 ? 'PDF' : 'PDFs'}`;
        this.notice.textContent = '';
        this.detail.className = '';
        this.detail.textContent = status;
        this.detail.removeAttribute('title');
        this.body.tabIndex = 0;
        this.body.replaceChildren(...papers.map(paper => this.row(paper)));
        this.footer.replaceChildren();
        if (!sending) {
            this.root.removeAttribute('data-running');
            const done = this.button('Done', this.close, true);
            this.footer.append(done);
            done.focus();
        }
    }

    results(papers: Paper[], saved: number) {
        this.panel();
        this.progress.hidden = true;
        this.progress.replaceChildren();
        this.states.clear();
        this.current = undefined;
        this.detail.className = '';
        this.root.removeAttribute('data-running');
        this.notice.textContent = '';

        const single = papers.length === 1;
        const counts = new Map<string, number>();
        for (const { outcome } of papers) {
            if (outcome && outcome !== 'Saved') counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
        }
        const outcome = papers[0]?.outcome;
        this.title.textContent = single ? outcome === 'Saved' ? 'PDF saved' : outcome === 'Stopped' ? 'Search stopped'
            : outcome === attached ? 'PDF already attached' : this.display(outcome ?? 'Search finished')
            : `${saved} of ${papers.length} PDFs saved`;
        const hints: string[] = [];
        if (!single && counts.size && !(counts.size === 1 && counts.has('Stopped'))) {
            const labels: Record<string, string> = {
                'No PDF found': 'not found', 'Download blocked': 'blocked', 'Daily limit reached': 'reached the daily limit',
                'Sign-in needed': 'awaiting sign-in', 'Search failed': 'failed', 'Could not save PDF': 'could not be saved',
                'Publisher unavailable through institution': 'without publisher access',
                'No institution link for this publisher': 'without a publisher link',
                'No DOI or article link': 'without a DOI or article link', 'Could not check item': 'could not be checked',
                'Link did not lead to the paper': 'with an incorrect article link',
                'DOI lookup failed': 'with a DOI lookup error', 'Sign-in timed out': 'with a sign-in timeout',
            };
            const summary = [...counts].map(([reason, n]) => {
                if (labels[reason]) return `${n} ${labels[reason]}`;
                const label = this.display(reason);
                return label === reason ? `${n} ${reason.toLowerCase()}` : `${label} (${n})`;
            });
            hints.push(summary.join(' · ') + '.');
        }
        if (counts.has('Daily limit reached')) hints.push(`You can try ${this.institution} again tomorrow.`);
        if (counts.has('Institution link disabled')) hints.push(`Check the link to ${this.institution} in Beaver Settings.`);
        if (counts.has('Sign-in timed out') || counts.has('Sign-in needed')) hints.push(`Sign in to ${this.institution} on your next attempt.`);
        this.detail.textContent = hints.join(' ');
        if (this.connect && papers.some(p => p.outcome !== 'Saved' && p.outcome !== attached)) {
            this.detail.append(' ', this.connectButton(this.connect));
        }
        this.detail.removeAttribute('title');
        this.body.replaceChildren();
        this.body.tabIndex = 0;
        const stopped = single ? [] : papers.filter(p => p.outcome === 'Stopped');
        const shown = [
            ...papers.filter(p => p.outcome === 'Saved'),
            ...papers.filter(p => p.outcome !== 'Saved' && (single || p.outcome !== 'Stopped')),
        ];
        for (const paper of shown) this.body.append(this.row(paper));
        if (stopped.length) {
            const group = this.node('details');
            group.append(this.node('summary', `${stopped.length} stopped`));
            group.open = stopped.length === papers.length;
            for (const paper of stopped) group.append(this.row(paper));
            this.body.append(group);
        }
        this.body.scrollTop = 0;
        const done = this.button('Done', this.close, true);
        const retry = this.retry;
        const eligible = papers.filter(p => p.outcome && retryable.has(p.outcome));
        const retryLabel = this.intent === 'single' ? 'Try again' : `Review retries (${eligible.length})`;
        const report = this.button('Report a problem', () => this.report([...shown, ...stopped], report));
        report.className = 'reveal report-problem';
        this.footer.replaceChildren(...(papers.some(paper => paper.evidence) ? [report] : []));
        if (this.more) {
            const more = this.button('Review more papers', this.more);
            more.className = 'more-papers';
            this.footer.append(more);
        }
        this.footer.append(...(retry && eligible.length
            ? [this.button(retryLabel, () => retry(eligible))] : []), done);
        done.focus();
    }
}
