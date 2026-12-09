// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';
import HistoryRow, { type HistoryRowProps } from '../../../packages/agent-ui/src/primitives/HistoryRow';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

const NullIcon = () => null;

const render = (props: Partial<HistoryRowProps> = {}) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(React.createElement(HistoryRow, {
        density: 'compact',
        name: 'Reading list',
        onOpen: vi.fn(),
        ...props,
    })));
};

const row = () => container.querySelector<HTMLElement>('.history-row')!;
const openButton = () => container.querySelector<HTMLButtonElement>('.history-row-main')!;
const menu = () => container.querySelector<HTMLElement>('[role="menu"]');
const menuLabels = () => Array.from(menu()!.querySelectorAll('[role="menuitem"]')).map(el => el.getAttribute('aria-label'));

const rightClick = (target: Element, x: number, y: number) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
};

const typeKey = (input: HTMLInputElement, key: string, init: KeyboardEventInit = {}) => {
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })); });
};

const setInputValue = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
};

afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

describe('HistoryRow layout', () => {
    it('keeps the meta in the row and reserves room for one ⋯ button', () => {
        render({ meta: '4h', menuItems: () => [] });
        expect(container.querySelector('.history-row-meta')?.textContent).toBe('4h');
        expect(row().style.getPropertyValue('--history-row-actions-width')).toBe('28px');
        expect(container.querySelectorAll('.history-row-action')).toHaveLength(1);
    });

    it('reserves room for every inline action', () => {
        const actions = ['Pin chat', 'Rename chat', 'Delete chat'].map(label => ({ label, icon: NullIcon, onClick: vi.fn() }));
        render({ quickActions: actions, menuItems: () => [] });
        expect(row().style.getPropertyValue('--history-row-actions-width')).toBe(`${3 * 24 + 2 * 2 + 4}px`);
        expect(Array.from(container.querySelectorAll('.history-row-action')).map(b => b.getAttribute('aria-label')))
            .toEqual(['Pin chat', 'Rename chat', 'Delete chat']);
    });

    it('runs an inline action without opening the row', () => {
        const onOpen = vi.fn();
        const onClick = vi.fn();
        render({ onOpen, quickActions: [{ label: 'Pin chat', icon: NullIcon, onClick }] });
        act(() => container.querySelector<HTMLButtonElement>('.history-row-action')!.click());
        expect(onClick).toHaveBeenCalledTimes(1);
        expect(onOpen).not.toHaveBeenCalled();
    });

    it('marks the current row for assistive technology', () => {
        render({ current: true });
        expect(row().classList.contains('history-row-current')).toBe(true);
        expect(openButton().getAttribute('aria-current')).toBe('page');
    });

    it('shows a spinner in place of the actions while busy, with no menu', () => {
        render({ busy: true, menuItems: () => [{ label: 'Rename', onClick: vi.fn() }] });
        expect(container.querySelector('.history-row-spinner')).not.toBeNull();
        expect(container.querySelector('.history-row-action')).toBeNull();
        expect(rightClick(openButton(), 10, 10)).toBe(false);
        expect(menu()).toBeNull();
    });
});

describe('HistoryRow menu', () => {
    const items = () => [
        { label: 'Rename chat…', onClick: vi.fn() },
        { label: 'Delete chat…', onClick: vi.fn(), danger: true },
    ];

    it('opens at the pointer on right-click, suppressing the native menu', () => {
        render({ menuItems: items });
        expect(rightClick(openButton(), 120, 240)).toBe(true);
        expect(menu()!.style.left).toBe('120px');
        expect(menu()!.style.top).toBe('240px');
        expect(menuLabels()).toEqual(['Rename chat…', 'Delete chat…']);
        expect(row().classList.contains('history-row-menu-open')).toBe(true);
    });

    it('opens on right-click with inline actions too', () => {
        render({ menuItems: items, quickActions: [{ label: 'Pin chat', icon: NullIcon, onClick: vi.fn() }] });
        expect(rightClick(openButton(), 50, 60)).toBe(true);
        expect(menuLabels()).toEqual(['Rename chat…', 'Delete chat…']);
    });

    it('hangs a keyboard-invoked context menu from the row when it has no ⋯ button', () => {
        render({ menuItems: items, quickActions: [] });
        row().getBoundingClientRect = () => ({ left: 0, top: 30, right: 300, bottom: 60, width: 300, height: 30, x: 0, y: 30, toJSON: () => ({}) });
        rightClick(openButton(), 0, 0);
        expect(menu()!.style.left).toBe(`${300 - 24 - 6}px`);
        expect(menu()!.style.top).toBe('65px');
    });

    it('closes when focus leaves it, so its keys cannot act from another row', () => {
        render({ menuItems: items });
        const outside = document.createElement('button');
        document.body.appendChild(outside);
        rightClick(openButton(), 10, 10);
        expect(menu()).not.toBeNull();
        act(() => { menu()!.focus(); });
        act(() => { outside.focus(); });
        expect(menu()).toBeNull();
        outside.remove();
    });

    it('renders a destructive entry in red', () => {
        render({ menuItems: items });
        rightClick(openButton(), 10, 10);
        const destructive = menu()!.querySelector('[aria-label="Delete chat…"]')!;
        expect(destructive.querySelector('.beaver-menu-item-danger')).not.toBeNull();
        const plain = menu()!.querySelector('[aria-label="Rename chat…"]')!;
        expect(plain.querySelector('.beaver-menu-item-danger')).toBeNull();
    });
});

describe('HistoryRow rename', () => {
    const field = () => container.querySelector<HTMLInputElement>('.history-row-rename')!;

    it('replaces the title with a field holding the name, and hides the actions', () => {
        render({ rename: { onCommit: vi.fn(), onCancel: vi.fn() }, menuItems: () => [] });
        expect(field().value).toBe('Reading list');
        expect(container.querySelector('.history-row-actions')).toBeNull();
        expect(container.querySelector('button.history-row-main')).toBeNull();
    });

    it('saves a changed name on Enter', () => {
        const onCommit = vi.fn();
        render({ rename: { onCommit, onCancel: vi.fn() } });
        setInputValue(field(), '  Knee papers ');
        typeKey(field(), 'Enter');
        expect(onCommit).toHaveBeenCalledWith('Knee papers');
    });

    it('cancels on Escape and on an unchanged name', () => {
        const onCommit = vi.fn();
        const onCancel = vi.fn();
        render({ rename: { onCommit, onCancel } });
        typeKey(field(), 'Enter');
        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onCommit).not.toHaveBeenCalled();
    });

    it('leaves Enter and Escape to an IME while it composes', () => {
        const onCommit = vi.fn();
        const onCancel = vi.fn();
        render({ rename: { onCommit, onCancel } });
        setInputValue(field(), '読書');
        typeKey(field(), 'Enter', { isComposing: true });
        typeKey(field(), 'Escape', { isComposing: true });
        expect(onCommit).not.toHaveBeenCalled();
        expect(onCancel).not.toHaveBeenCalled();
    });

    it('starts a rename on double-click', () => {
        const onStartRename = vi.fn();
        render({ onStartRename });
        act(() => { openButton().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
        expect(onStartRename).toHaveBeenCalledTimes(1);
    });
});

describe('HistoryRow title scroll', () => {
    it('scrolls a truncated title on hover, and stops on leave', () => {
        render();
        const name = container.querySelector<HTMLElement>('.history-row-name')!;
        Object.defineProperty(name, 'scrollWidth', { configurable: true, value: 300 });
        Object.defineProperty(name, 'clientWidth', { configurable: true, value: 200 });
        act(() => { row().dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
        expect(name.classList.contains('history-row-name-scrolling')).toBe(true);
        expect(name.style.getPropertyValue('--history-row-name-overflow')).toBe('114px');
        act(() => { row().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
        expect(name.classList.contains('history-row-name-scrolling')).toBe(false);
    });

    it('leaves a title that fits alone', () => {
        render();
        const name = container.querySelector<HTMLElement>('.history-row-name')!;
        Object.defineProperty(name, 'scrollWidth', { configurable: true, value: 100 });
        Object.defineProperty(name, 'clientWidth', { configurable: true, value: 200 });
        act(() => { row().dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
        expect(name.classList.contains('history-row-name-scrolling')).toBe(false);
    });
});
