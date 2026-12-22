// @vitest-environment jsdom

/**
 * Custom provider edits save the providers list from the event handler, never
 * from a state updater: a preference write notifies observers that set state
 * in other components, which React rejects while this one renders.
 */
import React, { act, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    initial: [] as any[],
    save: vi.fn(),
    // Set by the observer component; the save notifies it like a pref observer.
    notifyObserver: null as null | (() => void),
}));

vi.mock('../../../../src/utils/prefs', () => ({ getPref: vi.fn(() => ''), setPref: vi.fn() }));
vi.mock('../../../../react/components/preferences/utils', () => ({ handlePrefSave: vi.fn() }));
vi.mock('../../../../react/components/preferences/ApiKeyInput', () => ({ default: () => null }));
vi.mock('../../../../react/components/preferences/PlusToolsSection', () => ({ default: () => null }));
vi.mock('../../../../react/atoms/models', async () => {
    const { atom } = await import('jotai');
    return { refreshCustomModelsAtom: atom(null, () => {}) };
});
vi.mock('../../../../react/types/settings', () => ({
    OPENROUTER_API_BASE: 'https://openrouter.ai/api/v1',
    getCustomChatModelsForEditing: () => mocks.initial,
    saveCustomChatModelsToPreferences: (models: any[]) => {
        mocks.save(models);
        mocks.notifyObserver?.();
    },
}));
vi.mock('../../../../react/components/preferences/CustomProviderCard', () => ({
    default: (props: any) => React.createElement('div', { 'data-name': props.model.name },
        React.createElement('button', { 'data-action': 'rename', onClick: () => props.onChange({ ...props.model, name: `${props.model.name}!` }) }),
        React.createElement('button', { 'data-action': 'duplicate', onClick: props.onDuplicate }),
        React.createElement('button', { 'data-action': 'remove', onClick: props.onRemove }),
    ),
}));

import ApiKeysSection from '../../../../react/components/preferences/ApiKeysSection';

/** Stands in for a page whose state follows preference changes. */
const Observer: React.FC = () => {
    const [, setRevision] = useState(0);
    mocks.notifyObserver = () => setRevision((r) => r + 1);
    return null;
};

let root: Root | null = null;
let container: HTMLDivElement;
let consoleError: ReturnType<typeof vi.spyOn>;

const model = (name: string) => ({ name, snapshot: 'm', api_base: 'https://x', format: 'openai', api_key: 'k', supports_vision: false });

function mount(names: string[]) {
    mocks.initial = names.map(model);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
        root!.render(React.createElement(React.StrictMode, null,
            React.createElement(Observer),
            React.createElement(ApiKeysSection),
        ));
    });
}

const cards = () => [...container.querySelectorAll('[data-name]')].map((el) => el.getAttribute('data-name'));
const button = (name: string, action: string) =>
    container.querySelector(`[data-name="${name}"] [data-action="${action}"]`) as HTMLButtonElement;
const savedNames = (call: number) => mocks.save.mock.calls[call][0].map((m: any) => m.name);

beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    consoleError = vi.spyOn(console, 'error');
});

afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    container.remove();
    mocks.notifyObserver = null;
    consoleError.mockRestore();
});

describe('ApiKeysSection custom providers', () => {
    it('saves each of several edits batched into one render once, without updating another component mid-render', () => {
        mount(['A', 'B']);
        act(() => {
            button('A', 'rename').click();
            button('B', 'rename').click();
        });
        expect(cards()).toEqual(['A!', 'B!']);
        expect(mocks.save).toHaveBeenCalledTimes(2);
        expect(savedNames(0)).toEqual(['A!', 'B']);
        expect(savedNames(1)).toEqual(['A!', 'B!']);
        expect(consoleError).not.toHaveBeenCalled();
    });

    it('saves duplicates and removals from the latest list', () => {
        mount(['A', 'B']);
        act(() => { button('A', 'duplicate').click(); });
        expect(cards()).toEqual(['A', 'A (copy)', 'B']);
        act(() => { button('B', 'remove').click(); });
        expect(cards()).toEqual(['A', 'A (copy)']);
        expect(savedNames(1)).toEqual(['A', 'A (copy)']);
        expect(mocks.save).toHaveBeenCalledTimes(2);
        expect(consoleError).not.toHaveBeenCalled();
    });
});
