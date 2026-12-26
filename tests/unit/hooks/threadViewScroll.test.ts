// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Provider, atom } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../react/atoms/ui', () => ({
    userScrolledAtom: atom(false), windowUserScrolledAtom: atom(false),
    isAtBottomAtom: atom(true), windowIsAtBottomAtom: atom(true),
}));
vi.mock('../../../react/atoms/threads', () => ({
    currentThreadIdAtom: atom(null), pendingScrollToRunAtom: atom(null),
    isLoadingThreadAtom: atom(false), currentThreadScrollPositionAtom: atom(undefined),
    windowScrollPositionAtom: atom(undefined),
}));
vi.mock('@beaver/agent-core/run-state/atoms', () => ({
    allRunsAtom: atom([]), activeRunAtom: atom(null),
}));
vi.mock('../../../react/agents/agentActions', () => ({ pendingApprovalsAtom: atom(new Map()) }));
vi.mock('../../../react/atoms/messageUIState', () => ({
    toolExpansionRevisionAtom: atom(0), messageSourcesVisibilityAtom: atom({}), annotationPanelStateAtom: atom({}),
}));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
vi.mock('../../../react/components/agentRuns/AgentRunView', () => ({
    // Model the DOM replacement caused by the streaming-only context provider.
    // A `hidden` run models one with nothing to show, which renders no element.
    AgentRunView: ({ run }: any) => run.hidden ? null : React.createElement(run.status === 'in_progress' ? 'section' : 'article', { id: `run-${run.id}` }),
}));

import { FIGURE_SHOWN_EVENT } from '@beaver/agent-ui/chat/FigureLink';
import { ThreadView } from '../../../react/components/agentRuns/ThreadView';
import { allRunsAtom, activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import { pendingScrollToRunAtom } from '../../../react/atoms/threads';
import { store } from '../../../react/store';
import { scrollAtoms } from '../../../react/utils/scrollPosition';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const observers: ResizeObserverStub[] = [];
class ResizeObserverStub {
    targets = new Set<Element>();
    constructor(public callback: () => void) { observers.push(this); }
    observe(target: Element) { this.targets.add(target); }
    disconnect() { this.targets.clear(); }
}
let root: Root;
let host: HTMLDivElement;
let container: HTMLDivElement;
let height: number;
const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;

function flushFrames() {
    const pending = [...frames.values()];
    frames.clear();
    act(() => pending.forEach(callback => callback(0)));
}

const run = (status: string, id = 'one') => ({ id, status }) as any;
function resizeContent() {
    // Deliver only to observers whose targets are still in the rendered tree.
    for (const observer of observers) {
        if ([...observer.targets].some(target => target !== container && container.contains(target))) {
            act(() => observer.callback());
        }
    }
}
beforeEach(() => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
        frames.set(++nextFrame, callback);
        return nextFrame;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    store.set(allRunsAtom, [run('in_progress')]);
    store.set(activeRunAtom, run('in_progress'));
    store.set(scrollAtoms.userScrolled, false);
    store.set(scrollAtoms.isAtBottom, true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(React.createElement(Provider, { store }, React.createElement(ThreadView))));
    container = host.firstElementChild as HTMLDivElement;
    height = 1000;
    Object.defineProperty(container, 'clientHeight', { value: 500 });
    Object.defineProperty(container, 'scrollHeight', { get: () => height });
    container.scrollTop = 500;
    resizeContent();
});
afterEach(() => {
    act(() => root.unmount());
    host.remove();
    observers.length = 0;
    frames.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});
it('follows terminal reviews and a follow-up after a run replaces its DOM root', () => {
    const oldRoot = container.querySelector('#run-one');
    act(() => {
        store.set(allRunsAtom, [run('completed')]);
        store.set(activeRunAtom, null);
    });
    expect(oldRoot?.isConnected).toBe(false);
    height = 1400;
    resizeContent();
    expect(container.scrollTop).toBe(900);

    act(() => {
        store.set(allRunsAtom, [run('completed'), run('in_progress', 'two')]);
        store.set(activeRunAtom, run('in_progress', 'two'));
    });
    height = 1800;
    resizeContent();
    expect(container.scrollTop).toBe(1300);
});
it('updates the bottom measurement after a root replacement while the reader stays scrolled back', () => {
    act(() => store.set(allRunsAtom, [run('completed')]));
    store.set(scrollAtoms.userScrolled, true);
    height = 1600;
    resizeContent();
    expect(container.scrollTop).toBe(500);
    expect(store.get(scrollAtoms.isAtBottom)).toBe(false);
    expect(store.get(scrollAtoms.userScrolled)).toBe(true);
});

it('catches up when a follow-up finishes while browser frames are suspended', () => {
    flushFrames();
    act(() => {
        store.set(allRunsAtom, [run('completed')]);
        store.set(activeRunAtom, null);
    });
    flushFrames();

    act(() => {
        store.set(allRunsAtom, [run('completed'), run('in_progress', 'two')]);
        store.set(activeRunAtom, run('in_progress', 'two'));
    });
    height = 2000;
    act(() => {
        store.set(allRunsAtom, [run('completed'), run('completed', 'two')]);
        store.set(activeRunAtom, null);
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    resizeContent();
    flushFrames();
    expect(container.scrollTop).toBe(1500);

    // An idle expansion after catching up must not pull the reader down.
    vi.mocked(Date.now).mockReturnValue(Date.now() + 5000);
    height = 2400;
    resizeContent();
    flushFrames();
    expect(container.scrollTop).toBe(1500);
});

it('follows terminal layout even when the last streamed resize was long ago', () => {
    flushFrames();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    act(() => store.set(activeRunAtom, null));
    height = 1400;
    resizeContent();
    flushFrames();
    expect(container.scrollTop).toBe(900);
});

it('respects a reader who scrolls back before a queued terminal frame', () => {
    flushFrames();
    act(() => store.set(activeRunAtom, null));
    store.set(scrollAtoms.userScrolled, true);
    height = 1800;
    flushFrames();
    expect(container.scrollTop).toBe(500);
});

it('lands a scroll target naming a skipped run on the answer it continues', () => {
    const scrolledTo: string[] = [];
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    (HTMLElement.prototype as any).scrollIntoView = function (this: HTMLElement) { scrolledTo.push(this.id); };
    try {
        act(() => {
            store.set(allRunsAtom, [run('completed', 'one'), { ...run('completed', 'two'), hidden: true }, run('completed', 'three')]);
            store.set(activeRunAtom, null);
        });
        act(() => store.set(pendingScrollToRunAtom, 'two'));
        expect(scrolledTo).toEqual(['run-one']);
        // Cleared, so restore and bottom-following are not held back by it.
        expect(store.get(pendingScrollToRunAtom)).toBeNull();
    } finally {
        delete (HTMLElement.prototype as any).scrollIntoView;
    }
});

const showFigure = () => act(() => {
    container.querySelector('#run-one')!.dispatchEvent(new Event(FIGURE_SHOWN_EVENT, { bubbles: true }));
});
const grow = (to: number) => { height = to; resizeContent(); };

it('stops following when a link shows a figure in view at the bottom, until the reader returns there', () => {
    const scrollEvent = () => act(() => { container.dispatchEvent(new Event('scroll')); });
    grow(1200);
    scrollEvent();
    grow(1240);
    expect(container.scrollTop).toBe(740);

    showFigure();
    const place = container.scrollTop;
    expect(740 - place).toBeLessThanOrEqual(12);
    // The scroll event of the last follow is delivered after the click.
    scrollEvent();
    grow(1244);
    grow(1600);
    expect(container.scrollTop).toBe(place);
    expect(store.get(scrollAtoms.isAtBottom)).toBe(false);

    container.scrollTop = 1100;
    scrollEvent();
    grow(1700);
    expect(container.scrollTop).toBe(1200);
});

it('leaves a reader who is further up where they are when a link shows a figure', () => {
    grow(1200);
    container.scrollTop = 300;
    showFigure();
    expect(container.scrollTop).toBe(300);
    expect(store.get(scrollAtoms.userScrolled)).toBe(true);
});

it.each(['completed', 'error', 'canceled'])('changes nothing when a link shows a figure and the run is %s', (status) => {
    act(() => store.set(activeRunAtom, run(status)));
    showFigure();
    expect(container.scrollTop).toBe(500);
    act(() => {
        store.set(allRunsAtom, [run('completed'), run('in_progress', 'two')]);
        store.set(activeRunAtom, run('in_progress', 'two'));
    });
    grow(1800);
    expect(container.scrollTop).toBe(1300);
});
