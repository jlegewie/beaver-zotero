import { atom } from 'jotai';
import { runsCountAtom } from '@beaver/agent-core/run-state/atoms';
import { accountService } from '@beaver/agent-core/transport/clients/accountService';
import { profileWithPlanAtom, isDeviceAuthorizedAtom } from './profile';

/**
 * Session-only preview of the "Where should we start?" first-run page (Dev
 * Tools), shown whether or not the account has finished first run. Starting
 * or skipping clears it.
 */
export const firstRunPreviewAtom = atom(false);

/**
 * Session-only set of run ids whose NextStepsPanel the user has dismissed.
 */
export const firstRunNextStepsDismissedAtom = atom<Set<string>>(new Set<string>());

/** Show onboarding in an empty chat or on explicit preview. A reader or quick prompt can start a chat directly. */
export const isFirstRunVisibleAtom = atom((get) => {
    if (get(firstRunPreviewAtom)) return true;
    const profile = get(profileWithPlanAtom);
    return (
        !!profile?.has_authorized_free_access &&
        get(isDeviceAuthorizedAtom) &&
        !profile?.first_run_completed_at &&
        get(runsCountAtom) === 0
    );
});

/** Completion in flight in this window, so a second choice cannot overwrite the first. */
let completing: Promise<void> | null = null;

/**
 * Idempotent stamp of `first_run_completed_at` on the user's profile. The
 * server keeps the first `completionKind` it receives.
 */
export const markFirstRunCompleteAtom = atom(
    null,
    async (get, _set, completionKind?: string) => {
        const profile = get(profileWithPlanAtom);
        if (!profile || profile.first_run_completed_at || completing) return;
        completing = (async () => {
            await accountService.completeFirstRun(completionKind);
            await Zotero.Beaver.account!.invalidateProfile();
        })();
        try {
            await completing;
        } finally {
            completing = null;
        }
    },
);
