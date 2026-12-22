import React, { useMemo } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { HomeActionButtons, type HomeButton } from "@beaver/agent-ui/chat/HomeActionButtons";
import { actionGroupsAtom, actionsAtom, homeActionsAtom } from "../atoms/actions";
import { featureCreditRewardsAtom, startFeatureTaskAtom } from "../atoms/featureCredits";
import { completeCreditsFirstRunAtom } from "../atoms/firstRun";
import FeatureCreditBadge from "./featureCredits/FeatureCreditBadge";
import FeatureCreditsCaption from "./featureCredits/FeatureCreditsCaption";
import { SMALL_LIBRARY_THRESHOLD } from "../atoms/zoteroContext";
import { plusToolsAccessAtom } from "../atoms/chatAccess";
import { bindingForAction } from "../utils/actionVisibility";
import { homeActionUnavailableReason } from "../utils/homeActions";
import { actionPlusToolsReason } from "../utils/plusToolsAccess";
import { useActionRunner } from "../hooks/useActionRunner";
import { useSurfaceWindow } from "../runtime/SurfaceWindowContext";
import { openPreferencesWindow } from "../ui/openPreferencesWindow";

/** Bind launcher clicks to the visible context. Unlocked rewards start their setup task. */
const HomeLauncher: React.FC = () => {
    const homeActions = useAtomValue(homeActionsAtom);
    const allActions = useAtomValue(actionsAtom);
    const rewards = useAtomValue(featureCreditRewardsAtom);
    const startFeatureTask = useSetAtom(startFeatureTaskAtom);
    const completeCreditsFirstRun = useSetAtom(completeCreditsFirstRunAtom);
    const actions = useMemo(() => {
        const shown = new Set(homeActions.map(action => action.id));
        const missing = allActions.filter(action => rewards.get(action.id)?.locked === false && !shown.has(action.id));
        return missing.length > 0 ? [...homeActions, ...missing] : homeActions;
    }, [homeActions, allActions, rewards]);
    const groups = useAtomValue(actionGroupsAtom);
    const plusToolsAccess = useAtomValue(plusToolsAccessAtom);
    const { runAction, isBusy } = useActionRunner({ replaceStaged: true });
    const surfaceWindow = useSurfaceWindow();

    const buttons = actions.map((action): HomeButton => {
        const badge = rewards.get(action.id);
        // A locked task's button runs the action as usual.
        const reward = badge && !badge.locked ? badge : undefined;
        const unavailable = reward ? null : homeActionUnavailableReason(action, { groups, plusToolsAccess });
        // Missing Plus Tools still take a click: the runner's popup offers the
        // fix. A missing selection has nothing to offer.
        const inert = unavailable !== null && !actionPlusToolsReason(action, plusToolsAccess);
        return {
            id: action.id,
            title: action.title,
            shortTitle: action.shortTitle,
            description: action.description,
            category: action.category,
            unavailable,
            onClick: inert ? undefined : (win) => {
                const binding = bindingForAction(action, groups);
                if (reward) {
                    if (isBusy) return;
                    if (startFeatureTask({ key: reward.definition.key, targetWindow: win ?? undefined, binding })) {
                        void completeCreditsFirstRun(reward.definition.key);
                    }
                    return;
                }
                runAction(action, binding, win);
            },
            tooltipExtra: badge && (
                <span className={`text-sm ${badge.locked ? 'font-color-secondary' : 'feature-credits-tooltip-reward'}`}>
                    {badge.locked
                        ? `Earns ${badge.task.credits} free credits once your library has ${SMALL_LIBRARY_THRESHOLD} items`
                        : `Your first try earns ${badge.task.credits} free credits`}
                </span>
            ),
            badge: badge && (
                <>
                    <FeatureCreditBadge credits={badge.task.credits} locked={badge.locked} hidden />
                    <span className="sr-only">
                        {badge.locked
                            ? `, earns ${badge.task.credits} free credits once your library has ${SMALL_LIBRARY_THRESHOLD} items`
                            : `, earns ${badge.task.credits} free credits`}
                    </span>
                </>
            ),
        };
    });

    const customize = () => openPreferencesWindow('actions', undefined, undefined, surfaceWindow);
    return (
        <HomeActionButtons actions={buttons} onCustomize={rewards.size === 0 || !actions.length ? customize : undefined}>
            <FeatureCreditsCaption />
        </HomeActionButtons>
    );
};

export default HomeLauncher;
