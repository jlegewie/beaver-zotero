import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import type { FeatureTipActionsProps } from '../../../../constants/featureTips';
import { openPreferencesWindow } from '../../../../ui/openPreferencesWindow';
import { useSurfaceWindow } from '../../../../runtime/SurfaceWindowContext';
import { setPref } from '../../../../../src/utils/prefs';
import { ENGLISH_LANGUAGE_TAG, getZoteroLocale, nativeLanguageName } from '../../../../../src/utils/preferredLanguage';

/**
 * The language choice: the interface language (named in itself, and the
 * suggested answer) keeps the "Same as Zotero" default, "English" stores
 * English, and "Other language…" opens the setting. Each retires the tip.
 */
export const PreferredLanguageTipActions: React.FC<FeatureTipActionsProps> = ({ dismiss }) => {
    const surfaceWindow = useSurfaceWindow();
    const zoteroLocale = getZoteroLocale();

    const handleInterfaceLanguage = () => {
        setPref('preferredLanguage', '');
        dismiss();
    };
    const handleEnglish = () => {
        setPref('preferredLanguage', ENGLISH_LANGUAGE_TAG);
        dismiss();
    };
    const handleOther = () => {
        dismiss();
        openPreferencesWindow('advanced', undefined, undefined, surfaceWindow);
    };

    return (
        <>
            <button
                type="button"
                className="text-link-muted text-sm p-0 border-0 bg-transparent cursor-pointer"
                style={{ marginRight: 'auto' }}
                onClick={handleOther}
            >
                Other language…
            </button>
            {zoteroLocale && (
                <Button variant="solid" onClick={handleInterfaceLanguage} style={{ padding: '3px 10px' }}>
                    {nativeLanguageName(zoteroLocale)}
                </Button>
            )}
            <Button variant="outline" onClick={handleEnglish} style={{ padding: '3px 10px' }}>
                English
            </Button>
        </>
    );
};
