import { createStore, Provider } from 'jotai';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as models from '../../../react/atoms/models';
import ModelSelectionButton from '../../../react/components/ui/buttons/ModelSelectionButton';
import { setPref } from '../../../src/utils/prefs';

vi.mock('../../../src/utils/prefs', () => ({ getPref: vi.fn(), setPref: vi.fn() }));
vi.mock('../../../react/types/settings', () => ({ getCustomChatModelsFromPreferences: () => [] }));
vi.mock('@beaver/agent-ui/primitives/MenuButton', () => ({
    default: ({ menuItems }: { menuItems: { customContent?: React.ReactNode }[] }) =>
        React.createElement(React.Fragment, null, ...menuItems.map(item => item.customContent)),
}));

const model: models.ModelConfig = {
    id: 'demo', snapshot: 'demo', name: 'Demo', provider: 'openai',
    allow_app_key: true, allow_byok: true, is_default: true, credit_cost: 1,
};

describe('model access changes', () => {
    it.each([
        [0, '0 credits'],
        [0.5, '0.5 credits'],
        [1, '1 credit'],
        [2, '2 credits'],
        [undefined, '1 credit'],
    ] as const)('quotes the server rate of %s per question in the Beaver model menu', (credit_cost, expected) => {
        const store = createStore();
        const included = { ...model, allow_byok: false, is_enabled: true };
        store.set(models.supportedModelsAtom, [
            { ...included, credit_cost } as models.ModelConfig,
            { ...included, id: 'other', name: 'Other', credit_cost: 3 },
        ]);
        const html = renderToStaticMarkup(React.createElement(Provider, { store }, React.createElement(ModelSelectionButton)));
        expect(html).toContain(`${expected} per question`);
        expect(html).toContain('3 credits per question');
    });

    it.each([true, false])('updates the credit indicator and saved choice after key removal (dual mode: %s)', (dual) => {
        const store = createStore();
        const selected = dual ? model : { ...model, id: 'personal', allow_app_key: false, is_default: false };
        store.set(models.openAiApiKeyAtom, 'fixture');
        store.set(models.selectedModelAtom, { ...selected, access_mode: 'byok' });
        store.set(models.setModelsAtom, dual ? [model] : [model, selected]);
        expect(store.get(models.isUsingBeaverCreditsAtom)).toBe(false);

        store.set(models.setApiKeyAtom, { provider: 'openai', value: '' });
        store.set(models.validateSelectedModelAtom);
        const fallback = store.get(models.selectedModelAtom);
        expect(fallback).toMatchObject({ id: model.id, access_mode: 'app_key' });
        expect(store.get(models.isUsingBeaverCreditsAtom)).toBe(true);
        expect(setPref).toHaveBeenLastCalledWith('lastUsedModel', JSON.stringify(fallback));
    });

    it('falls back when a custom model disappears from preferences', () => {
        const store = createStore();
        const custom = { ...model, id: 'custom', is_custom: true, access_mode: 'custom' as const };
        store.set(models.supportedModelsAtom, [model, custom]);
        store.set(models.selectedModelAtom, custom);
        store.set(models.refreshCustomModelsAtom);
        expect(store.get(models.selectedModelAtom)).toMatchObject({ id: model.id, access_mode: 'app_key' });
    });
});

describe('the model restored at startup', () => {
    const restored = async (stored: unknown) => {
        vi.resetModules();
        const { getPref } = await import('../../../src/utils/prefs');
        vi.mocked(getPref).mockImplementation(((key: string) => (key === 'lastUsedModel' ? JSON.stringify(stored) : undefined)) as typeof getPref);
        const fresh = await import('../../../react/atoms/models');
        return (await import('jotai')).createStore().get(fresh.selectedModelAtom);
    };

    it('is the last one used', async () => { expect(await restored(model)).toMatchObject({ id: 'demo' }); });
    // An id-less entry matches no model, so every request would name a model that does not exist.
    it('is none when the saved entry has no id', async () => { expect(await restored({ ...model, id: undefined })).toBeNull(); });
});
