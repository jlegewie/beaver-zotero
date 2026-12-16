import { LIBRARY_DAILY_LIMIT } from './library/types';
import type { Discovery, Paper } from './selection';
import { systemDelay } from '../../utils/systemTimers';

/** Trusted chrome only. No metadata or control is injected into a publisher's document. */
export class SelectionView {
    private readonly root: HTMLElement;
    private stop?: HTMLButtonElement;
    private readonly title: HTMLElement;
    private readonly detail: HTMLElement;
    private readonly body: HTMLElement;
    private readonly footer: HTMLElement;
    private readonly progress: HTMLElement;
    private readonly segments = new Map<Paper, HTMLElement>();
    private current?: Paper;
    private readonly count: HTMLElement;
    refreshReview?: () => void;

    constructor(private doc: Document, scope: string, private close: () => void, private cancel: () => void,
        private reveal?: (paper: Paper) => Promise<boolean>) {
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
        top.append(caption, this.title);
        heading.append(logo, top);
        this.detail = this.node('p');
        this.body = this.node('section');
        this.footer = this.node('footer');
        this.progress = this.node('div');
        this.progress.className = 'paper-progress';
        this.progress.hidden = true;
        this.progress.setAttribute('role', 'progressbar');
        this.progress.setAttribute('aria-label', 'Papers finished');
        this.count = this.node('strong');
        this.root.append(heading, this.detail, this.progress, this.body, this.footer);
        this.panel();
    }

    open() {
        return !!this.doc.defaultView && !this.doc.defaultView.closed;
    }

    checking() {
        this.refreshReview = undefined;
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
        this.doc.title = 'Beaver · Find missing PDFs';
    }

    private row(paper: Paper, box?: HTMLInputElement) {
        const row = this.node(box ? 'label' : 'div');
        row.className = 'paper';
        const description = this.node('div');
        const reveal = this.reveal;
        if (!box && paper.attachmentKey && reveal) {
            const link = this.button(paper.title, async () => {
                if (!await reveal(paper)) {
                    link.disabled = true;
                    description.append(this.node('small', 'Could not show this attachment in Zotero'));
                }
            });
            link.className = 'reveal';
            link.title = 'Show attachment in Zotero';
            link.setAttribute('aria-label', 'Show attachment in Zotero — ' + paper.title);
            description.append(link);
        } else description.append(this.node('b', paper.title));
        if (paper.byline) description.append(this.node('small', paper.byline));
        if (box && paper.review) description.append(this.node('small', paper.review.reason));
        if (box) row.append(box);
        row.append(description);
        if (paper.outcome) {
            const status = this.node('strong', paper.outcome);
            if (paper.outcome === 'Saved') status.className = 'saved';
            const result = this.node('div');
            result.className = 'outcome';
            result.append(status);
            const source = paper.source ?? (paper.outcome === 'Cancelled' || paper.outcome === 'Library not tried' ? paper.freeResult : undefined);
            if (source) result.append(this.node('small', source));
            row.append(result);
        }
        return row;
    }

    private allowance(remaining: number | null, selected: number, guidance: string) {
        const warn = remaining !== null && selected > remaining;
        this.detail.className = warn ? 'review-allowance allowance-warning' : 'review-allowance';
        if (remaining === null) {
            this.detail.textContent = guidance;
            return;
        }
        const left = remaining === 0 ? 'No library requests left today' :
            `${remaining} library request${remaining === 1 ? '' : 's'} left today`;
        if (!warn) {
            this.detail.textContent = `${left}. ${guidance}`;
            return;
        }
        const heading = this.node('strong', left);
        const message = 'Publishers may restrict access after unusually high download activity. '
            + `To protect library access, Beaver makes up to ${LIBRARY_DAILY_LIMIT} PDF requests a day through your library. `
            + 'Failed attempts count toward this limit. ';
        const next = remaining === 0 ? 'Library requests resume tomorrow. ' : '';
        this.detail.replaceChildren(heading, message, this.node('span', next + guidance));
    }

    async review({ papers, skipped, canRetry }: Discovery, remaining: () => number | null, retry: () => void, start: (chosen: Paper[]) => void,
        guidance = 'Beaver checks free sources for every selected paper first.', usesLibrary?: (paper: Paper) => boolean) {
        const size = papers.length;
        this.title.textContent = size ? `${size} ${size === 1 ? 'paper needs' : 'papers need'} a PDF` : 'No eligible papers';
        const skippedCount = [...skipped.values()].reduce((sum, n) => sum + n, 0);
        const reasons = [...skipped].map(([reason, n]) => `${reason} (${n})`).join(' · ');
        this.body.replaceChildren();
        if (skippedCount) {
            const summary = this.node('p');
            summary.className = 'skipped';
            summary.append(this.node('strong', `${skippedCount} skipped`), this.node('span', reasons));
            this.body.append(summary);
        }
        const again = this.button('Check again', retry);
        if (!size) {
            this.detail.textContent = skippedCount ? '' : 'There are no papers to check.';
            const done = this.button('Done', this.close, true);
            this.footer.replaceChildren(again, done);
            done.focus();
            return;
        }
        const boxes: HTMLInputElement[] = [];
        const all = this.node('input');
        all.type = 'checkbox';
        const label = this.node('label', 'Select all');
        label.prepend(all);
        const tools = this.node('aside');
        tools.append(label);
        if (canRetry) tools.append(again);
        tools.inert = true;
        this.body.append(tools);
        const selected = this.node('strong');
        selected.setAttribute('role', 'status');
        const find = this.button('Find PDFs', () => start(papers.filter((_, i) => boxes[i].checked)), true);
        const update = () => {
            const n = boxes.filter(box => box.checked).length;
            selected.textContent = `${n} of ${size} selected`;
            find.disabled = !n;
            const requests = usesLibrary ? papers.filter((p, i) => boxes[i].checked && usesLibrary(p)).length : n;
            this.allowance(remaining(), requests, guidance);
            all.checked = n === size;
            all.indeterminate = n > 0 && n < size;
        };
        all.addEventListener('change', () => {
            for (const box of boxes) box.checked = all.checked;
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
            box.checked = paper.review?.checked ?? true;
            box.addEventListener('change', update);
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
        this.refreshReview = undefined;
        this.detail.className = 'current-paper';
        this.detail.textContent = '';
        this.title.textContent = 'Waiting for PDF retrieval…';
        this.body.replaceChildren();
        this.progress.hidden = papers.length < 2;
        this.progress.setAttribute('aria-valuemax', String(papers.length));
        this.progress.style.setProperty('--papers', String(papers.length));
        for (const paper of papers) {
            const element = this.node('span');
            element.className = 'bl-segment';
            this.segments.set(paper, element);
            this.progress.append(element);
        }
        this.updateProgress(0, 0);
        this.stop = this.button('Stop', this.cancel);
        this.footer.replaceChildren(this.count, this.stop);
        this.stop.focus();
    }

    complete(paper: Paper, added: boolean) {
        const segment = this.segments.get(paper);
        if (!segment) return;
        const state = added ? 'added' : 'failed';
        if (segment.dataset.state !== state) segment.dataset.state = state;
    }

    waiting(done: number, saved: number, status: string) {
        this.panel();
        this.title.textContent = status;
        this.updateProgress(done, saved);
        this.detail.textContent = '';
        this.detail.removeAttribute('title');
    }

    advance(paper: Paper, done: number, saved: number, browser = false, status = 'Checking free sources') {
        this.title.textContent = status;
        if (this.current !== paper) {
            this.detail.replaceChildren(this.node('strong', 'Current paper'), this.node('cite', paper.title));
            this.detail.title = paper.title;
        }
        this.updateProgress(done, saved, paper);
        if (browser) this.doc.documentElement.setAttribute('data-selection', 'browser');
        else this.panel();
    }

    private updateProgress(done: number, saved: number, current?: Paper) {
        // A free search can leave a paper waiting for a second pass through the library.
        if (this.current !== current) {
            const previous = this.current && this.segments.get(this.current);
            if (previous?.dataset.state === 'current') previous.dataset.state = 'checked';
            const active = current && this.segments.get(current);
            if (active) active.dataset.state = 'current';
            this.current = current;
        }
        this.count.textContent = `${done} of ${this.segments.size} finished · ${saved} saved`;
        this.progress.setAttribute('aria-valuenow', String(done));
        this.progress.setAttribute('aria-valuetext', this.count.textContent);
    }

    stopping() {
        this.title.textContent = 'Stopping…';
        if (this.stop) this.stop.disabled = true;
    }

    results(papers: Paper[], saved: number) {
        this.panel();
        this.progress.hidden = true;
        this.progress.replaceChildren();
        this.segments.clear();
        this.current = undefined;
        this.detail.className = '';
        this.title.textContent = papers.length === 1 ? papers[0].outcome! : `${saved} of ${papers.length} PDFs saved`;
        const hints = [];
        if (papers.some(p => p.outcome === 'Daily limit reached')) hints.push('Library requests resume tomorrow.');
        if (papers.some(p => p.outcome === 'Library link disabled')) hints.push('Check your library link in Beaver Settings.');
        this.detail.textContent = hints.join(' ');
        this.detail.removeAttribute('title');
        this.body.replaceChildren();
        this.body.tabIndex = 0;
        const stopped = papers.filter(p => p.outcome === 'Cancelled');
        for (const paper of papers) if (paper.outcome === 'Saved') this.body.append(this.row(paper));
        for (const paper of papers) {
            if (paper.outcome !== 'Saved' && paper.outcome !== 'Cancelled') this.body.append(this.row(paper));
        }
        if (stopped.length) {
            const group = this.node('details');
            group.append(this.node('summary', `${stopped.length} cancelled`));
            for (const paper of stopped) group.append(this.row(paper));
            this.body.append(group);
        }
        this.body.scrollTop = 0;
        const done = this.button('Done', this.close, true);
        this.footer.replaceChildren(done);
        done.focus();
    }
}
