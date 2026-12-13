import { createStore } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import * as models from '../../../react/atoms/models';
import { setPref } from '../../../src/utils/prefs';

vi.mock('../../../src/utils/prefs', () => ({ getPref: vi.fn(), setPref: vi.fn() }));
vi.mock('../../../react/types/settings', () => ({ getCustomChatModelsFromPreferences: () => [] }));

const model: models.ModelConfig = {
    id: 'demo', snapshot: 'demo', name: 'Demo', provider: 'openai',
    allow_app_key: true, allow_byok: true, is_default: true, credit_cost: 1,
};

describe('model access changes', () => {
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
