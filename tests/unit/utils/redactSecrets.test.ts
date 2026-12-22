import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../../react/utils/redactSecrets';

const SECRET = 'sk-secret-value';

const customModel = () => ({
    id: 'custom:gateway',
    is_custom: true,
    custom_model: { api_base: 'https://gateway.example/v1', format: 'openai', api_key: SECRET, snapshot: 'gateway-pro' },
});

describe('redactSecrets', () => {
    it('removes citation provenance from live and saved diagnostics without touching other origins', () => {
        const origin = { local_user_key: 'profile-a', zotero_user_id: '42', extract_schema_version: '4' };
        const legacy = { account_id: 'user-1', local_user_key: 'profile-b' };
        const citation = { citation_id: 'c1', locations: [{ origin: 'b' }] };
        const state = {
            citationMetadata: [{ ...citation, origin }],
            threadRuns: [{ metadata: { citations: [{ ...citation, origin: legacy }, { ...citation, word_origin: legacy }] } }],
            user_prompt: { origin: { kind: 'first_run' } },
        };

        expect(redactSecrets(state)).toEqual({
            citationMetadata: [citation],
            threadRuns: [{ metadata: { citations: [citation, citation] } }],
            user_prompt: state.user_prompt,
        });
        expect(state.citationMetadata[0].origin).toBe(origin);
    });

    it('masks custom-model keys in atoms and JSON-encoded preferences', () => {
        const state = {
            selectedModel: customModel(),
            availableModels: [customModel()],
            wsRequestAckData: { modelName: 'Gateway', chargeType: 'user_api_key' },
            flags: { has_user_api_key: true },
        };
        const prefs = {
            openAiApiKey: 'sk-openai',
            anthropicApiKey: null,
            lastUsedModel: JSON.stringify(customModel()),
        };

        const redactedState = redactSecrets(state);
        const redactedPrefs = redactSecrets(prefs);

        expect(JSON.stringify([redactedState, redactedPrefs])).not.toContain(SECRET);
        expect(JSON.stringify(redactedPrefs)).not.toContain('sk-openai');
        expect(redactedState.selectedModel.custom_model.api_key).toBe('[MASKED]');
        expect(redactedState.availableModels[0].custom_model.snapshot).toBe('gateway-pro');
        expect(redactedState.wsRequestAckData.chargeType).toBe('user_api_key');
        expect(redactedState.flags.has_user_api_key).toBe(true);
        expect(redactedPrefs.openAiApiKey).toBe('[MASKED]');
        expect(redactedPrefs.anthropicApiKey).toBeNull();
        expect(JSON.parse(redactedPrefs.lastUsedModel).custom_model).toEqual({
            ...customModel().custom_model,
            api_key: '[MASKED]',
        });
    });

    it('leaves the input untouched', () => {
        const state = { selectedModel: customModel() };
        redactSecrets(state);
        expect(state.selectedModel.custom_model.api_key).toBe(SECRET);
    });
});
