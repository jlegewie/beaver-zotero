// @vitest-environment jsdom
/**
 * The topic field sits inside a row that is itself a button. Keys typed in the
 * field bubble to the row, which must leave them alone.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { atom, createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const calls = vi.hoisted(() => ({ start: vi.fn(), select: vi.fn() }));
vi.mock('../../../../react/atoms/whereToStart', () => ({
    whereToStartOptionsAtom: atom([{ actionId: 'topic', title: 'Find papers', description: '', category: 'research', requiresTopic: true, requiresWebSearch: false }]),
    whereToStartLoadingAtom: atom(false),
    whereToStartSelectedActionIdAtom: atom('topic'),
    whereToStartTopicAtom: atom(''),
    whereToStartSubmittingAtom: atom(false),
    canStartWhereToStartAtom: atom(true),
    loadWhereToStartOptionsAtom: atom(null, () => {}),
    selectStartOptionAtom: atom(null, () => { calls.select(); }),
    startSelectedOptionAtom: atom(null, () => { calls.start(); }),
    skipWhereToStartAtom: atom(null, () => {}),
}));
vi.mock('../../../../react/atoms/zoteroContext', () => ({ libraryItemCountAtom: atom(10) }));
vi.mock('../../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: atom([1]) }));
vi.mock('../../../../react/components/pages/onboarding', () => ({ OnboardingFooter: () => null }));

import WhereToStartPage from '../../../../react/components/pages/WhereToStartPage';

let root: Root;
let host: HTMLElement;

/** Dispatches the key as typed in the element; returns whether its default (inserting text) still happens. */
function press(target: Element, init: KeyboardEventInit): boolean {
    let allowed = true;
    act(() => { allowed = target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); });
    return allowed;
}

beforeEach(() => {
    calls.start.mockClear();
    calls.select.mockClear();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => { root.render(React.createElement(Provider, { store: createStore() }, React.createElement(WhereToStartPage))); });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it('lets a space, a new line and composed text into the topic field', () => {
    const field = host.querySelector('textarea')!;
    expect(press(field, { key: ' ' })).toBe(true);
    expect(press(field, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(press(field, { key: 'Enter', isComposing: true })).toBe(true);
    expect(calls.start).not.toHaveBeenCalled();
    expect(calls.select).not.toHaveBeenCalled();
});

it('starts once on Enter in the topic field', () => {
    expect(press(host.querySelector('textarea')!, { key: 'Enter' })).toBe(false);
    expect(calls.start).toHaveBeenCalledOnce();
    expect(calls.select).not.toHaveBeenCalled();
});

it("shows the icon of the action's home screen button instead of a number", () => {
    const badge = host.querySelector('.where-to-start-badge')!;
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(badge.textContent).toBe('');
});

it('still selects the row by keyboard', () => {
    press(host.querySelector('.where-to-start-row')!, { key: ' ' });
    expect(calls.select).toHaveBeenCalledOnce();
});
