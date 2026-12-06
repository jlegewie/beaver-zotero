import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import type { FeatureTipActionsProps } from '../../../../constants/featureTips';
import { openPreferencesWindow } from '../../../../ui/openPreferencesWindow';
import { useSurfaceWindow } from '../../../../runtime/SurfaceWindowContext';

/** "Change…" opens the preferences tab with the language setting; both buttons retire the tip. */
export const PreferredLanguageTipActions: React.FC<FeatureTipActionsProps> = ({ dismiss }) => {
    const surfaceWindow = useSurfaceWindow();
    const handleChange = () => {
        dismiss();
        openPreferencesWindow('advanced', undefined, undefined, surfaceWindow);
    };
    return (
        <>
            <Button variant="ghost-secondary" onClick={handleChange} style={{ padding: '3px 8px' }}>
                Change…
            </Button>
            <Button variant="outline" onClick={dismiss} style={{ padding: '3px 10px' }}>
                OK
            </Button>
        </>
    );
};
