// @vitest-environment jsdom

/**
 * Links from an answer to the marks of a figure (`[the peak](fig-ID#1)`),
 * rendered with the figure they name: what stands out while pointing, where
 * following a link leads, and what a copied image contains.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hiddenMarksAtom } from '@beaver/agent-core/run-state/figures';
import { threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import type { FigureMarks, FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { FIGURE_SHOWN_EVENT } from '@beaver/agent-ui/chat/FigureLink';
import { PaperFigureCard } from '@beaver/agent-ui/chat/PaperFigure';
import { setHost } from '@beaver/agent-ui/host';
import { isMacPlatform } from '@beaver/agent-ui/utils/platform';
import MarkdownRenderer from '../../../react/components/messages/MarkdownRenderer';

const ID = 'fig-7K2PQ';

const marks: FigureMarks = {
    frame: { left: 0, top: 0, right: 1, bottom: 1 },
    font_size: 0.02,
    items: [
        { number: 1, kind: 'rectangle', target: 'the peak', color: 'red', box: { left: 0.1, top: 0.1, right: 0.3, bottom: 0.3 } },
        { number: 2, kind: 'arrow', target: 'the last point', color: 'blue', start: { x: 0.5, y: 0.5 }, end: { x: 0.7, y: 0.7 } },
        { number: 1, kind: 'ellipse', target: 'the peak', color: 'red', box: { left: 0.8, top: 0.1, right: 0.9, bottom: 0.2 } },
        { kind: 'rectangle', target: 'no number', color: 'red', box: { left: 0.1, top: 0.8, right: 0.2, bottom: 0.9 } },
    ],
};
const figure: FigureView = {
    view_type: 'figure', figure_id: ID, label: 'Figure 2', library_id: 1, zotero_key: 'ABCD2345', page_number: 4,
    box: { left: 0, top: 0, right: 1, bottom: 1 }, width: 600, height: 600, marks,
};
const runWith = (view: FigureView) => ({
    id: 'r1', status: 'completed', user_prompt: { content: 'q' },
    model_messages: [
        { kind: 'request', parts: [{ part_kind: 'tool-return', tool_name: 'capture_figure', tool_call_id: 'c', content: '', metadata: { view } }] },
    ],
}) as any;

const host = { render: vi.fn(), open: vi.fn(), copy: vi.fn() };
const scrollIntoView = vi.fn();
const rects = new Map<Element, number>();
let store: ReturnType<typeof createStore>;
let root: Root;
let container: HTMLDivElement;

const render = (...children: React.ReactNode[]) => act(async () => {
    root.render(React.createElement(Provider, { store }, ...children));
});
const answer = (content: string, key = content) => React.createElement(MarkdownRenderer, { key, content });
const all = (selector: string) => {
    const found: HTMLElement[] = [];
    container.querySelectorAll<HTMLElement>(selector).forEach((element) => found.push(element));
    return found;
};
const link = (text: string) => all('a').find((a) => a.textContent === text)!;
const fire = (target: Element, event: Event) => act(async () => { target.dispatchEvent(event); });
const mouse = (type: string, init: MouseEventInit = {}) => new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
const enter = (target: Element) => fire(target, mouse('mouseover'));
const leave = (target: Element) => fire(target, mouse('mouseout'));
const drawnMarks = () => all('.paper-figure-mark').map((mark) => mark.getAttribute('class')!.replace('paper-figure-mark', '').trim());

beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    rects.clear();
    host.render.mockResolvedValue({ src: 'data:image/png;base64,AA', width: 1200, height: 1200 });
    host.copy.mockResolvedValue(true);
    setHost({ figures: host as any });
    // jsdom has no layout: every element is visible, at the height a test gives it.
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as any);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        return { left: 0, top: rects.get(this) ?? 0, width: 100, height: 100 } as DOMRect;
    });
    (Element.prototype as any).scrollIntoView = function (this: Element, options: unknown) { scrollIntoView(this, options); };
    store = createStore();
    store.set(threadRunsAtom, [runWith(figure)]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (Element.prototype as any).scrollIntoView;
    setHost({});
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
});

describe('the link', () => {
    it('is led by an icon in the colour of its text and carries no href', async () => {
        await render(answer(`[the peak](${ID}#1) and [Figure 2](${ID})`));
        const icon = link('the peak').querySelector('.markdown-link-icon svg')!;
        expect(icon.getAttribute('stroke')).toBe('currentColor');
        expect(link('the peak').querySelector('[style*="color"]')).toBeNull();
        expect(link('the peak').title).toBe('Show in Figure 2');
        expect(link('Figure 2').querySelector('svg')).toBeNull();
        expect(container.innerHTML).not.toContain('href="fig-');
    });

    it('has the same icon as the toggle that hides the marks', async () => {
        await render(answer(`[the peak](${ID}#1)\n\n<figure id="${ID}"/>`));
        const icon = link('the peak').querySelector('svg')!.innerHTML;
        expect(icon).toContain('<path');
        expect(container.querySelector('.paper-figure-marks-toggle svg')!.innerHTML).toBe(icon);
    });

    it.each([`${ID}#9`, `${ID}#x`, `${ID}#0`, 'fig-AAAAA#1', 'fig-AAAAA'])('is its text alone for %s', async (href) => {
        await render(answer(`see [the peak](${href}).`));
        expect(container.querySelector('a')).toBeNull();
        expect(container.textContent).toBe('see the peak.');
    });

    it('starts to work, with its modifier title, once the thread has the figure', async () => {
        store.set(threadRunsAtom, []);
        await render(answer(`[the peak](${ID}#1)`));
        expect(link('the peak')).toBeUndefined();
        await act(async () => store.set(threadRunsAtom, [runWith(figure)]));
        expect(link('the peak')).toBeDefined();

        vi.useFakeTimers();
        const accelerator = isMacPlatform(window.navigator) ? { key: 'Meta', metaKey: true } : { key: 'Control', ctrlKey: true };
        await fire(document.body, new KeyboardEvent('keydown', { bubbles: true, ...accelerator }));
        await act(async () => { vi.advanceTimersByTime(300); });
        expect(link('the peak').title).toBe('Open Figure 2 in the PDF');
    });
});

describe('pointing', () => {
    const content = `[the peak](${ID}#1) and [the end](${ID}#2)\n\n<figure id="${ID}"/>`;

    it('makes both marks of a number stand out and fades the others', async () => {
        await render(answer(content));
        const frame = container.querySelector<HTMLElement>('.paper-figure-image')!;
        const [style, viewBox] = [frame.getAttribute('style'), frame.querySelector('svg')!.getAttribute('viewBox')];
        await enter(link('the peak'));
        expect(drawnMarks()).toEqual(['is-active', 'is-faded', 'is-active', 'is-faded']);
        expect(frame.getAttribute('style')).toBe(style);
        expect(frame.querySelector('svg')!.getAttribute('viewBox')).toBe(viewBox);
        await leave(link('the peak'));
        expect(drawnMarks()).toEqual(['', '', '', '']);
    });

    it('works with keyboard focus', async () => {
        await render(answer(content));
        await fire(document.body, new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        await act(async () => link('the end').focus());
        expect(drawnMarks()).toEqual(['is-faded', 'is-active', 'is-faded', 'is-faded']);
        await act(async () => link('the end').blur());
        expect(drawnMarks()).toEqual(['', '', '', '']);
    });

    it('shows only the linked marks while they are hidden', async () => {
        store.set(hiddenMarksAtom, new Set([ID]));
        await render(answer(content));
        expect(drawnMarks()).toEqual([]);
        await enter(link('the end'));
        expect(drawnMarks()).toEqual(['is-active']);
        await leave(link('the end'));
        expect(drawnMarks()).toEqual([]);
    });

    it('ends when the link under the pointer goes away', async () => {
        const drawn = React.createElement(PaperFigureCard, { key: 'card', figure });
        await render(answer(`[the peak](${ID}#1)`, 'text'), drawn);
        await enter(link('the peak'));
        expect(drawnMarks()).toContain('is-active');
        await render(drawn);
        expect(drawnMarks()).toEqual(['', '', '', '']);
    });

    it('highlights the links to the mark under the pointer in the figure', async () => {
        await render(answer(`${content}\n\n[Figure 2](${ID})`));
        const image = container.querySelector('.paper-figure-image')!;
        const pointed = () => all('a.is-pointed').map((a) => a.textContent);
        // The drawing is 100 px wide and high.
        await fire(image, mouse('mousemove', { clientX: 20, clientY: 20 }));
        expect(pointed()).toEqual(['the peak']);
        expect(drawnMarks()).toEqual(['', '', '', '']);
        await fire(image, mouse('mousemove', { clientX: 60, clientY: 60 }));
        expect(pointed()).toEqual(['the end']);
        // The line of an outline runs just outside its area.
        await fire(image, mouse('mousemove', { clientX: 20, clientY: 31 }));
        expect(pointed()).toEqual(['the peak']);
        await fire(image, mouse('mousemove', { clientX: 60, clientY: 60 }));
        expect(pointed()).toEqual(['the end']);
        await fire(image, mouse('mousemove', { clientX: 15, clientY: 85 }));
        expect(pointed()).toEqual([]);
    });
});

describe('following', () => {
    const accelerator = isMacPlatform(window.navigator) ? { metaKey: true } : { ctrlKey: true };

    it('scrolls to the figure and flashes the mark, also while marks are hidden', async () => {
        store.set(hiddenMarksAtom, new Set([ID]));
        await render(answer(`[the peak](${ID}#1)\n\n<figure id="${ID}"/>`));
        vi.useFakeTimers();
        const shown = vi.fn();
        container.addEventListener(FIGURE_SHOWN_EVENT, (event) => shown(event.target));
        await fire(link('the peak'), mouse('click'));
        expect(shown.mock.calls).toEqual([[container.querySelector('.paper-figure')]]);
        expect(scrollIntoView).toHaveBeenCalledWith(container.querySelector('.paper-figure-frame'), { block: 'nearest', behavior: 'smooth' });
        expect(drawnMarks()).toEqual(['is-active is-flashing', 'is-active is-flashing']);
        await act(async () => { vi.advanceTimersByTime(1500); });
        expect(drawnMarks()).toEqual([]);
        expect(host.open).not.toHaveBeenCalled();
    });

    it('jumps without animation when motion is reduced, and flashes the whole figure', async () => {
        (window as any).matchMedia = () => ({ matches: true });
        await render(answer(`[Figure 2](${ID})\n\n<figure id="${ID}"/>`));
        await fire(link('Figure 2'), new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        delete (window as any).matchMedia;
        expect(scrollIntoView).toHaveBeenCalledWith(expect.anything(), { block: 'nearest', behavior: 'auto' });
        expect(container.querySelector('.paper-figure-image')!.classList).toContain('is-flashing');
        expect(drawnMarks()).toEqual(['', '', '', '']);
    });

    it('leaves Enter to an input method that is composing', async () => {
        await render(answer(`[the peak](${ID}#1)`));
        await fire(link('the peak'), new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
        expect(host.open).not.toHaveBeenCalled();
    });

    it('prefers the figure of its own answer, then the nearest one', async () => {
        const card = (key: string) => React.createElement(PaperFigureCard, { key, figure });
        await render(
            React.createElement('section', { key: 'a' }, card('1')),
            React.createElement('section', { key: 'b' }, answer(`[the peak](${ID}#1)`), card('2'), card('3')),
            React.createElement('section', { key: 'c' }, answer(`[again](${ID}#1)`)),
        );
        const cards = all(`[data-figure-id="${ID}"]`);
        const target = () => cards.findIndex((element) => element.contains(scrollIntoView.mock.lastCall![0]));
        rects.set(link('the peak'), 500).set(cards[0], 490).set(cards[1], 2000).set(cards[2], 900);
        await fire(link('the peak'), mouse('click'));
        expect(target()).toBe(2);
        rects.set(link('again'), 2100);
        await fire(link('again'), mouse('click'));
        expect(target()).toBe(1);
    });

    it('opens the PDF at the marks when the figure is not drawn or the modifier is held', async () => {
        await render(answer(`[the peak](${ID}#1) [the end](${ID}#2) [Figure 2](${ID})`));
        await fire(link('the peak'), mouse('click'));
        expect(host.open).toHaveBeenLastCalledWith(figure, document, [marks.items[0].box, marks.items[2].box]);
        await fire(link('Figure 2'), mouse('click'));
        expect(host.open).toHaveBeenLastCalledWith(figure, document, undefined);
        await fire(link('the end'), mouse('click'));
        const [tip] = host.open.mock.lastCall![2];
        expect(tip.left).toBeLessThan(0.7);
        expect(tip.right).toBeGreaterThan(0.7);
        expect(tip.right - tip.left).toBeLessThan(0.05);

        await render(answer(`[the peak](${ID}#1)\n\n<figure id="${ID}"/>`));
        host.open.mockClear();
        const shown = vi.fn();
        container.addEventListener(FIGURE_SHOWN_EVENT, shown);
        await fire(link('the peak'), mouse('click', accelerator));
        expect(shown).not.toHaveBeenCalled();
        expect(host.open).toHaveBeenCalledTimes(1);
        expect(scrollIntoView).not.toHaveBeenCalled();
    });
});

it('draws a highlight solid in marker yellow and as a tint otherwise', async () => {
    const box = { left: 0, top: 0, right: 0.1, bottom: 0.1 };
    const items = [
        { number: 1, kind: 'highlight', target: 'a', color: 'yellow', box },
        { number: 2, kind: 'highlight', target: 'b', color: 'red', box },
    ] as FigureMarks['items'];
    store.set(threadRunsAtom, [runWith({ ...figure, marks: { ...marks, items } })]);
    await render(answer(`<figure id="${ID}"/>`));
    const drawn = all('.paper-figure-mark').map((mark) => [mark.getAttribute('color'), mark.firstElementChild!.getAttribute('fill'), mark.firstElementChild!.getAttribute('fill-opacity')]);
    // A yellow mark glows in amber, which shows on white.
    expect(drawn).toEqual([['#b87900', '#ffe85a', '1'], ['#d62246', '#d62246', '0.32']]);
});

it('copies the image without the state of its marks', async () => {
    // jsdom does not implement the view box of an SVG.
    Object.defineProperty(SVGElement.prototype, 'viewBox', { configurable: true, get: () => ({ baseVal: { width: 600, height: 600 } }) });
    try {
        await render(answer(`[the peak](${ID}#1)\n\n<figure id="${ID}"/>`));
        const copy = async () => {
            await fire(container.querySelector('[aria-label="Copy image"]')!, mouse('click'));
            return decodeURIComponent(host.copy.mock.lastCall![0].src);
        };
        const plain = await copy();
        await enter(link('the peak'));
        await fire(link('the peak'), mouse('click'));
        expect(drawnMarks()).toContain('is-active is-flashing');
        expect(await copy()).toBe(plain);
        expect(plain).toContain('<ellipse');
        expect(plain).not.toMatch(/is-(active|faded|flashing)/);
    } finally {
        delete (SVGElement.prototype as any).viewBox;
    }
});
