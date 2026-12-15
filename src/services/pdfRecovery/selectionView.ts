import { LIBRARY_DAILY_LIMIT } from './library/types';
import type { Discovery, Paper } from './selection';
import { systemDelay } from '../../utils/systemTimers';

/** Trusted chrome only. No metadata or control is injected into a publisher's document. */
export class SelectionView {
    private readonly root: HTMLElement;
    private readonly stop: HTMLElement;
    private readonly title: HTMLElement;
    private readonly detail: HTMLElement;
    private readonly body: HTMLElement;
    private readonly footer: HTMLElement;
    private readonly progress: HTMLProgressElement;
    private readonly count: HTMLElement;
    refreshReview?: () => void;

    constructor(private doc: Document, scope: string, private close: () => void, private cancel: () => void) {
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
        this.progress = this.node('progress');
        this.progress.setAttribute('aria-label', 'Papers finished');
        this.count = this.node('strong');
        this.root.append(heading, this.detail, this.body, this.footer);
        this.stop = doc.getElementById('pdf-stop')!;
        this.stop.addEventListener('click', cancel);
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
        description.append(this.node('b', paper.title));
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
            if (paper.source) result.append(this.node('small', paper.source));
            row.append(result);
        }
        return row;
    }

    private allowance(remaining: number | null, selected: number) {
        const warn = remaining !== null && selected > remaining;
        this.detail.className = warn ? 'review-allowance allowance-warning' : 'review-allowance';
        if (remaining === null) {
            this.detail.textContent = 'Beaver will look for free copies.';
            return;
        }
        const left = remaining === 0 ? 'No library requests left today' :
            `${remaining} library request${remaining === 1 ? '' : 's'} left today`;
        if (!warn) {
            this.detail.textContent = `${left}. Beaver checks free sources first.`;
            return;
        }
        const heading = this.node('strong', left);
        const message = 'Publishers may restrict access after unusually high download activity. '
            + `To protect library access, Beaver makes up to ${LIBRARY_DAILY_LIMIT} PDF requests a day through your library. `
            + 'Failed attempts count toward this limit. ';
        const next = remaining === 0 ? 'Library requests resume tomorrow. ' : '';
        this.detail.replaceChildren(heading, message, this.node('span', next + 'Beaver checks free sources for every selected paper first.'));
    }

    async review({ papers, skipped, canRetry }: Discovery, remaining: () => number | null, retry: () => void, start: (chosen: Paper[]) => void) {
        const size = papers.length;
        this.title.textContent = size ? `${size} ${size === 1 ? 'paper needs' : 'papers need'} a PDF` : 'No eligible papers';
        const reasons = [...skipped].map(([reason, n]) => `${reason} (${n})`).join(' · ');
        this.body.replaceChildren();
        const again = this.button('Check again', retry);
        if (!size) {
            this.detail.textContent = reasons || 'There are no papers to check.';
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
            this.allowance(remaining(), n);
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
        if (reasons) this.body.append(this.node('p', 'Skipped — ' + reasons));
        tools.inert = false;
        this.refreshReview = update;
        update();
        this.footer.replaceChildren(selected, this.button('Cancel', this.close), find);
        all.focus();
    }

    working() {
        this.refreshReview = undefined;
        this.detail.className = '';
        this.detail.textContent = '';
        this.title.textContent = 'Waiting for PDF retrieval…';
        this.body.replaceChildren(this.progress, this.count);
        const stop = this.button('Stop', this.cancel);
        this.footer.replaceChildren(stop);
        stop.focus();
    }

    waiting(done: number, total: number, saved: number) {
        this.panel();
        this.title.textContent = 'Waiting for your institution…';
        this.updateProgress(done, total, saved);
        this.detail.textContent = '';
    }

    advance(paper: Paper, done: number, total: number, saved: number, browser = false) {
        this.title.textContent = 'Checking free sources';
        this.detail.textContent = paper.title;
        this.updateProgress(done, total, saved);
        if (browser) this.doc.documentElement.setAttribute('data-selection', 'browser');
        else this.panel();
    }

    private updateProgress(done: number, total: number, saved: number) {
        this.progress.max = total;
        if (done) this.progress.value = done;
        else this.progress.removeAttribute('value');
        this.count.textContent = `${done} of ${total} finished · ${saved} saved`;
        this.doc.getElementById('beaver-library-footer-text')!.textContent = this.count.textContent;
    }

    stopping() {
        this.title.textContent = 'Stopping…';
        this.stop.textContent = 'Stopping…';
    }

    results(papers: Paper[], saved: number) {
        this.panel();
        this.title.textContent = papers.length === 1 ? papers[0].outcome! : `${saved} of ${papers.length} PDFs saved`;
        const hints = [];
        if (saved) hints.push('Saved PDFs are attached to their papers in Zotero.');
        const limited = papers.some(p => p.outcome === 'Daily limit reached');
        if (limited) hints.push('Beaver skipped library requests for papers marked “Daily limit reached”. Library requests resume tomorrow.');
        if (papers.some(p => p.outcome === 'Library link disabled')) {
            hints.push('Check your library link in Beaver Settings.');
        } else if (papers.some(p => p.outcome !== 'Saved' && p.outcome !== 'Already attached' && p.outcome !== 'Daily limit reached')) {
            hints.push(limited ? 'You can retry other papers now.' : 'To retry, click Done and choose Find missing PDFs again.');
        }
        this.detail.textContent = hints.join(' ');
        this.body.replaceChildren();
        this.body.tabIndex = 0;
        for (const paper of papers) this.body.append(this.row(paper));
        const done = this.button('Done', this.close, true);
        this.footer.replaceChildren(done);
        done.focus();
    }
}
