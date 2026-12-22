import React, { useCallback } from "react";
import { API_KEY_PRICING } from './CreditPricing';
import Button from "@beaver/agent-ui/primitives/Button";
import { SettingsGroup, SettingsRow, SectionLabel, DocLink } from "./components/SettingsElements";
import { setPref } from "../../../src/utils/prefs";
import { activePreferencePageTabAtom, requestPlusToolsAtom } from "../../atoms/ui";
import { remainingBeaverCreditsAtom } from "../../atoms/profile";
import { useAtom, useAtomValue, useSetAtom } from "jotai";

/** Plus Tools toggle for API-key users: status badge plus an enable/disable row keyed on credit balance. */
const PlusToolsSection: React.FC = () => {
    const setActiveTab = useSetAtom(activePreferencePageTabAtom);
    const [requestPlusTools, setRequestPlusTools] = useAtom(requestPlusToolsAtom);
    const remainingBeaverCredits = useAtomValue(remainingBeaverCreditsAtom);
    const hasCredits = remainingBeaverCredits > 0;

    const handleRequestPlusToolsToggle = useCallback(() => {
        const newValue = !requestPlusTools;
        setPref('requestPlusTools', newValue);
        setRequestPlusTools(newValue);
    }, [requestPlusTools, setRequestPlusTools]);

    return (
        <>
            <div className="display-flex flex-row gap-2">
                <SectionLabel>Plus Tools</SectionLabel>
                {requestPlusTools ? (
                    hasCredits ? (
                        <span
                            className="text-sm font-color-secondary px-15 py-05 rounded-md bg-quinary border-quinary"
                            style={{
                                marginTop: '20px', marginBottom: '6px',
                                backgroundColor: 'var(--tag-green-quinary)',
                                color: 'var(--tag-green-secondary)',
                                borderColor: 'var(--tag-green-tertiary)',
                            }}
                        >
                            Active
                        </span>
                    ) : (
                        <span
                            className="text-sm font-color-secondary px-15 py-05 rounded-md bg-quinary border-quinary"
                            style={{
                                marginTop: '20px', marginBottom: '6px',
                                backgroundColor: 'var(--tag-orange-quinary)',
                                color: 'var(--tag-orange-secondary)',
                                borderColor: 'var(--tag-orange-tertiary)',
                            }}
                        >
                            Paused &middot; No credits
                        </span>
                    )
                ) : (
                    <span
                        className="text-sm font-color-secondary px-15 py-05 rounded-md bg-quinary border-quinary"
                        style={{ marginTop: '20px', marginBottom: '6px' }}
                    >
                        Inactive
                    </span>
                )}
            </div>
            <SettingsGroup className="bg-senary">
                <SettingsRow
                    className="items-start"
                    title="Use Plus Tools with your API key"
                    description={
                        <>
                            {requestPlusTools && !hasCredits && <>Plus Tools are paused until you add credits. </>}
                            Plus Tools let you fill research tables, run batch jobs and rank results with AI.
                            {' '}{API_KEY_PRICING} Your provider may charge separately.
                            {' '}<DocLink path="credits">See file, batch and table pricing</DocLink>
                            {hasCredits ? (
                                <>
                                    <br /><br />
                                    <span className="font-semibold font-color-primary text-lg">{remainingBeaverCredits.toLocaleString()}</span>
                                    {' '}<span className="font-color-primary text-base">{requestPlusTools ? 'credits left' : 'credits ready to use'}</span>
                                </>
                            ) : requestPlusTools && (
                                <>
                                    <br /><br />
                                    <Button variant="outline" className="mt-1" onClick={handleRequestPlusToolsToggle} style={{ padding: '4px 6px' }}>
                                        Disable Plus Tools
                                    </Button>
                                </>
                            )}
                        </>
                    }
                    control={hasCredits ? (
                        <Button variant={requestPlusTools ? 'outline' : 'solid'} className="mt-1" onClick={handleRequestPlusToolsToggle} style={{ padding: '4px 6px' }}>
                            {requestPlusTools ? 'Disable' : 'Enable'}
                        </Button>
                    ) : (
                        <Button variant="solid" className="mt-1" onClick={() => {
                            if (!requestPlusTools) handleRequestPlusToolsToggle();
                            setActiveTab('billing');
                        }} style={{ padding: '4px 6px' }}>
                            Get credits &rarr;
                        </Button>
                    )}
                />
            </SettingsGroup>
        </>
    );
};

export default PlusToolsSection;
