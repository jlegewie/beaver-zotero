import { useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { setPref } from '../../src/utils/prefs';
import { logger } from '@beaver/agent-core/platform/logger';
import { addFloatingPopupMessageAtom } from '../atoms/floatingPopup';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';
import { compareVersions, isBetaVersion } from '../../src/utils/compareVersions';
import { canOpenCheckWindow } from '../../src/services/pdfRecovery/checkWindow';
import { getVersionUpdateMessageConfig, type VersionUpdateMessageConfig } from '../constants/versionUpdateMessages';
import { versionUpdatePopupMessage } from '../utils/versionUpdatePopup';
import { deferFeatureTips } from '../utils/featureTipPrefs';

/**
 * Hook to handle tasks that need to run after a plugin upgrade.
 * This runs in the React context, ensuring all APIs are available.
 */
export const useUpgradeHandler = () => {
    const processedVersionsRef = useRef<Set<string>>(new Set());
    const addFloatingPopupMessage = useSetAtom(addFloatingPopupMessageAtom);
    const addPopupMessage = useSetAtom(addPopupMessageAtom);

    // Run version notification popup after upgrade — show the most recent floating
    // and the most recent in-panel version separately.
    // Queued at startup; the popup atoms decide when each one shows.
    // No auth guard: a floating note also shows while Beaver is closed, which
    // re-engages lapsed or signed-out users.
    useEffect(() => {
        const pendingVersions = Zotero.Beaver.background?.claimVersionNotifications() ?? [];
        if (!pendingVersions.length) {
            return;
        }

        // Sort descending to find the most recent version
        const sorted = [...pendingVersions].sort((a, b) => compareVersions(b, a));

        const lacksLibraryAccess = (c: VersionUpdateMessageConfig) =>
            c.primaryAction?.type === 'library-settings' && !canOpenCheckWindow();

        // Resolve configs and split by display mode
        const configs = sorted
            .map(v => getVersionUpdateMessageConfig(v))
            .filter((c): c is NonNullable<typeof c> => !!c)
            // A beta's note asks for help with what only betas offer.
            .filter(c => !isBetaVersion(c.version) || isBetaVersion(Zotero.Beaver.pluginVersion))
            // Where Zotero can't sign in to a library, skip a beta's note. A release's
            // note covers more, so keep it with the default button (Open Beaver).
            .filter(c => !isBetaVersion(c.version) || !lacksLibraryAccess(c))
            .map(c => lacksLibraryAccess(c) ? { ...c, primaryAction: undefined } : c)
            .filter(c => !processedVersionsRef.current.has(c.version));

        const latestFloating = configs.find(c => !c.inPanel);
        const latestInPanel = configs.find(c => c.inPanel);

        if (latestFloating) {
            processedVersionsRef.current.add(latestFloating.version);
            logger(`useUpgradeHandler: Displaying floating release notes popup for version ${latestFloating.version}.`, 3);

            // Record when the version popup is shown so onboarding tips can enforce a gap after it
            setPref('versionUpdatePopupShownAt', new Date().toISOString());

            addFloatingPopupMessage(versionUpdatePopupMessage(latestFloating));
            if (latestFloating.deferFeatureTips) deferFeatureTips(latestFloating.deferFeatureTips, Date.now());
        }

        if (latestInPanel) {
            processedVersionsRef.current.add(latestInPanel.version);
            logger(`useUpgradeHandler: Displaying in-panel release notes for version ${latestInPanel.version}.`, 3);

            addPopupMessage(versionUpdatePopupMessage(latestInPanel));
            if (latestInPanel.deferFeatureTips) deferFeatureTips(latestInPanel.deferFeatureTips, Date.now());
        }

        if (!latestFloating && !latestInPanel && sorted.length > 0) {
            logger(`useUpgradeHandler: No popup configuration found for pending versions. Skipping.`, 2);
        }

    }, [addFloatingPopupMessage, addPopupMessage]);
};
