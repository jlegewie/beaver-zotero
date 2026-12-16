import { setPref } from '../../../../../src/utils/prefs';
import { openLibrarySettings as openSettings } from '../../../../../src/ui/openPreferencesWindow';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';

/** What the preferences window shows first when it opens on the library's settings. */
const LIBRARY_SETTINGS_FOCUS = 'library-link';

/**
 * Open Beaver's preferences on the University Library settings: their tab,
 * scrolled to the library link (`takeLibrarySettingsFocus`).
 */
export function openLibrarySettings(): void {
    const owner = tryGetWindowRuntime()?.hostWindow;
    if (owner && !owner.closed) openSettings(owner);
}

/** Whether the preferences window was opened on the library's settings; asking clears it. */
export function takeLibrarySettingsFocus(): boolean {
    if ((Zotero as any).__beaverPreferencesFocus !== LIBRARY_SETTINGS_FOCUS) return false;
    delete (Zotero as any).__beaverPreferencesFocus;
    return true;
}

/** Never show the import card's "Connect your library" line again. */
export function dismissLibraryPrompt(): void {
    setPref('libraryAccessPromptDismissed', true);
}
