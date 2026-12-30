import { setPref } from '../../../../../src/utils/prefs';
import { openLibrarySettings as openSettings } from '../../../../../src/ui/openPreferencesWindow';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';

/**
 * Open Beaver's preferences on the University Library settings: their tab,
 * scrolled to the library link (`takeLibrarySettingsFocus`).
 */
export function openLibrarySettings(fromChat: boolean): void {
    const owner = tryGetWindowRuntime()?.hostWindow;
    if (owner && !owner.closed) openSettings(owner, fromChat);
}

/** Whether the preferences window was opened on the library's settings, and from a chat; asking clears it. */
export function takeLibrarySettingsFocus(): { fromChat: boolean } | null {
    const focus = (Zotero as any).__beaverPreferencesFocus;
    if (focus !== 'library-link' && focus !== 'library-link-from-chat') return null;
    delete (Zotero as any).__beaverPreferencesFocus;
    return { fromChat: focus === 'library-link-from-chat' };
}

/** Never show the import card's "Connect your library" line again. */
export function dismissLibraryPrompt(): void {
    setPref('libraryAccessPromptDismissed', true);
}
