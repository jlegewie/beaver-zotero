import React, { useState, useCallback, useRef } from "react";
import Button from "@beaver/agent-ui/primitives/Button";
import {SettingsGroup, SectionLabel, DocLink, ExternalLink, SectionDescription, INTELLIGENCE_INDEX_URL} from "./components/SettingsElements";
import ApiKeyInput from "./ApiKeyInput";
import CustomProviderCard from "./CustomProviderCard";
import PlusToolsSection from "./PlusToolsSection";
import PlusSignIcon from "@beaver/agent-ui/icons/PlusSignIcon";
import { Icon, AlertIcon } from "../icons/icons";
import { getPref } from "../../../src/utils/prefs";
import { handlePrefSave } from "./utils";
import { refreshCustomModelsAtom } from "../../atoms/models";
import {
    CustomChatModel,
    getCustomChatModelsForEditing,
    saveCustomChatModelsToPreferences,
    OPENROUTER_API_BASE,
} from "../../types/settings";
import { useSetAtom } from "jotai";

/** Editor entry: a custom model plus a stable key for React list rendering. */
interface CustomProviderEntry {
    _id: string;
    model: CustomChatModel;
}

const createProviderId = (): string => crypto.randomUUID();

// New providers default to OpenRouter's endpoint, the most common custom setup.
const emptyCustomModel = (): CustomChatModel => ({
    name: '',
    snapshot: '',
    api_base: OPENROUTER_API_BASE,
    format: 'openai',
    api_key: '',
    supports_vision: false,
});

const ApiKeysSection: React.FC = () => {
    const refreshCustomModels = useSetAtom(refreshCustomModelsAtom);

    // --- Atoms: API Keys ---
    const [geminiKey, setGeminiKey] = useState(() => getPref('googleGenerativeAiApiKey'));
    const [openaiKey, setOpenaiKey] = useState(() => getPref('openAiApiKey'));
    const [anthropicKey, setAnthropicKey] = useState(() => getPref('anthropicApiKey'));

    // --- State: Custom Providers ---
    const [customProviders, setCustomProviders] = useState<CustomProviderEntry[]>(() =>
        getCustomChatModelsForEditing().map((model) => ({ _id: createProviderId(), model }))
    );
    // Only one provider card is expanded at a time.
    const [expandedProviderId, setExpandedProviderId] = useState<string | null>(null);
    // The newly added provider whose Name field should receive focus on mount.
    const [autoFocusProviderId, setAutoFocusProviderId] = useState<string | null>(null);

    // Latest list, so handlers can derive the next one without a state updater.
    // Updaters may run during render, and the preference write below notifies
    // observers that set state in other components.
    const customProvidersRef = useRef(customProviders);

    // Apply a change to the providers list, persist it to preferences and
    // refresh the live model selector.
    const updateProviders = useCallback((change: (prev: CustomProviderEntry[]) => CustomProviderEntry[]) => {
        const prev = customProvidersRef.current;
        const next = change(prev);
        if (next === prev) return;
        customProvidersRef.current = next;
        setCustomProviders(next);
        saveCustomChatModelsToPreferences(next.map((e) => e.model));
        refreshCustomModels();
    }, [refreshCustomModels]);

    const handleAddProvider = useCallback(() => {
        const id = createProviderId();
        // Add new providers to the top of the list so they're immediately visible.
        updateProviders((prev) => [{ _id: id, model: emptyCustomModel() }, ...prev]);
        setExpandedProviderId(id);
        setAutoFocusProviderId(id);
    }, [updateProviders]);

    const handleProviderChange = useCallback((id: string, model: CustomChatModel) => {
        updateProviders((prev) => prev.map((e) => (e._id === id ? { ...e, model } : e)));
    }, [updateProviders]);

    const handleRemoveProvider = useCallback((id: string) => {
        updateProviders((prev) => prev.filter((e) => e._id !== id));
        setExpandedProviderId((current) => (current === id ? null : current));
    }, [updateProviders]);

    // Insert a copy named "{name} (copy)" directly below the source and expand it.
    const handleDuplicateProvider = useCallback((id: string) => {
        const copyId = createProviderId();
        updateProviders((prev) => {
            const index = prev.findIndex((e) => e._id === id);
            if (index === -1) return prev;
            const source = prev[index].model;
            const copy: CustomChatModel = {
                ...source,
                name: `${source.name?.trim() || 'Untitled provider'} (copy)`,
            };
            const next = [...prev];
            next.splice(index + 1, 0, { _id: copyId, model: copy });
            return next;
        });
        setExpandedProviderId(copyId);
    }, [updateProviders]);

    const handleToggleExpand = useCallback((id: string) => {
        setExpandedProviderId((current) => (current === id ? null : id));
    }, []);

    return (
        <>
            <SectionDescription>
                Connect your own API keys (see our <DocLink path="api-key">guide</DocLink>),
                or add a <DocLink path="custom-models">custom endpoint</DocLink>. Free and new paid keys (Tier 1) keys often hit rate limits. A key with higher rate limits works best (Tier 2+).
                <DocLink path="api-key#why-beaver-needs-more-from-your-api-key"> Why?</DocLink>
            </SectionDescription>

            {/* API Keys */}
            <SettingsGroup className="bg-senary">
                <div style={{ padding: '8px 12px' }}>
                    <ApiKeyInput
                        id="gemini-key"
                        label="Google API Key"
                        provider="google"
                        value={geminiKey}
                        onChange={setGeminiKey}
                        savePref={(newValue) => handlePrefSave('googleGenerativeAiApiKey', newValue)}
                        placeholder="Enter your Google AI Studio API Key"
                        linkUrl="https://aistudio.google.com/app/apikey"
                    />
                </div>
                <div className="border-top-quinary" style={{ padding: '8px 12px' }}>
                    <ApiKeyInput
                        id="openai-key"
                        label="OpenAI API Key"
                        provider="openai"
                        value={openaiKey}
                        onChange={setOpenaiKey}
                        savePref={(newValue) => handlePrefSave('openAiApiKey', newValue)}
                        placeholder="Enter your OpenAI API Key"
                        linkUrl="https://platform.openai.com/api-keys"
                    />
                </div>
                <div className="border-top-quinary" style={{ padding: '8px 12px' }}>
                    <ApiKeyInput
                        id="anthropic-key"
                        label="Anthropic API Key"
                        provider="anthropic"
                        value={anthropicKey}
                        onChange={setAnthropicKey}
                        savePref={(newValue) => handlePrefSave('anthropicApiKey', newValue)}
                        placeholder="Enter your Anthropic API Key"
                        linkUrl="https://console.anthropic.com/settings/keys"
                    />
                </div>
            </SettingsGroup>

            <PlusToolsSection />

            {/* Custom Providers */}
            <div>
                <div className="display-flex flex-row items-end justify-between">
                    <SectionLabel>Custom Providers</SectionLabel>
                    <Button
                        variant="outline"
                        icon={PlusSignIcon}
                        className="text-base mb-15"
                        onClick={handleAddProvider}
                        style={{ padding: '4px 6px' }}
                    >
                        Add Provider
                    </Button>
                </div>

                <div className="text-base font-color-secondary mb-2" style={{ paddingLeft: '2px' }}>
                    OpenRouter, OpenAI-compatible proxies, or self-hosted HTTPS endpoints.
                    Requests are routed through Beaver's server. Each endpoint must be reachable from the public
                    internet over HTTPS.
                    {' '}<DocLink path="custom-models">Learn more</DocLink>
                </div>

                <div
                    className="display-flex flex-row items-start gap-2 rounded-md px-2 py-15 text-base mb-2"
                    style={{ border: '1px solid var(--tag-orange-tertiary)', background: 'var(--tag-orange-quinary)' }}
                >
                    <Icon icon={AlertIcon} className="flex-shrink-0 mt-020 stroke-width-2" style={{ color: 'var(--tag-orange-secondary)' }} />
                    <span style={{ color: 'var(--tag-orange)' }} >
                        <span className="font-medium">Choose a capable model.</span>
                        {' '}Beaver plans, calls tools, and reads long documents. Small or older
                        models often produce poor results. Pick a model scoring at
                        least <span className="font-medium">26</span> on the{' '}
                        <ExternalLink href={INTELLIGENCE_INDEX_URL}>Artificial Analysis Intelligence Index</ExternalLink>.
                        {' '}We recommend a score of <span className="font-medium">35</span> or higher for the best experience.
                    </span>
                </div>

                {customProviders.length > 0 ? (
                    <div className="display-flex flex-col" style={{ gap: '4px' }}>
                        {customProviders.map((entry) => (
                            <CustomProviderCard
                                key={entry._id}
                                model={entry.model}
                                onChange={(model) => handleProviderChange(entry._id, model)}
                                onRemove={() => handleRemoveProvider(entry._id)}
                                onDuplicate={() => handleDuplicateProvider(entry._id)}
                                isExpanded={entry._id === expandedProviderId}
                                onToggleExpand={() => handleToggleExpand(entry._id)}
                                autoFocusName={entry._id === autoFocusProviderId}
                            />
                        ))}
                    </div>
                ) : (
                    <div className="text-base font-color-tertiary" style={{ paddingLeft: '2px' }}>
                        Click <span className="font-semibold" onClick={handleAddProvider}>Add Provider</span> to add custom endpoints
                    </div>
                )}
            </div>

        </>
    );
};

export default ApiKeysSection;
