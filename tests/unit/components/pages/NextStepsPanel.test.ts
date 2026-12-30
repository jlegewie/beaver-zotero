// @vitest-environment jsdom
/** What typing, a suggestion and the × each do to the panel under a first-run answer. */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { atom, createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ send: vi.fn(async () => true) }));
vi.mock('../../../../react/atoms/messageComposition', () => ({ currentMessageContentAtom: atom('') }));
vi.mock('../../../../react/atoms/whereToStart', () => ({ sendFirstRunFollowupAtom: atom(null, () => mocks.send()) }));
vi.mock('../../../../react/atoms/windowLayout', () => ({ windowNavCollapsedAtom: atom(false) }));

import { currentMessageContentAtom } from '../../../../react/atoms/messageComposition';
import NextStepsPanel from '../../../../react/components/pages/firstRun/NextStepsPanel';

const HINT = 'More tasks on the home screen';
const origin = { kind: 'where_to_start', action_id: 'builtin-find-papers' } as const;
const onCloseFollowups = vi.fn();
const onDismiss = vi.fn();
let store: ReturnType<typeof createStore>;
let root: Root;
let host: HTMLElement;

function render(props: Partial<React.ComponentProps<typeof NextStepsPanel>>) {
    act(() => {
        root.render(React.createElement(Provider, { store }, React.createElement(NextStepsPanel, {
            showHomeHint: true, isWindow: false, onCloseFollowups, onDismiss, ...props,
        })));
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    store = createStore();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it('closes only the suggestions when the user types', () => {
    render({ origin });
    expect(host.textContent).toContain('Continue in this chat');
    expect(host.textContent).toContain(HINT);
    act(() => { store.set(currentMessageContentAtom, 'w'); });
    expect(onCloseFollowups).toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
});

it('closes only the suggestions when one is used', async () => {
    render({ origin });
    const suggestion = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Create a collection'))!;
    await act(async () => { suggestion.click(); });
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(onCloseFollowups).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
});

it('closes everything with the ×', () => {
    render({ origin });
    act(() => { host.querySelector<HTMLElement>('[aria-label="Dismiss suggestions"]')!.click(); });
    expect(onDismiss).toHaveBeenCalledOnce();
});

it('leaves the hint out once it is not needed', () => {
    render({ origin, showHomeHint: false });
    expect(host.textContent).toContain('Continue in this chat');
    expect(host.textContent).not.toContain(HINT);
});

it('names the New chat button in the separate window', () => {
    render({ isWindow: true });
    expect(host.textContent).toContain(`${HINT}: in the sidebar, click  New chat.`);
});
