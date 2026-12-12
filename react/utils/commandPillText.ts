/**
 * The text a composer message holds besides its /command pills: what the user
 * typed for the action, such as a topic or a focus.
 *
 * Pure and Zotero-free.
 */

import { splitContentByCommandTokens, type SlashCommandDescriptor } from '@beaver/agent-ui/composer/slashCommands';

/** The message's text other than its /command tokens. */
export function textBesidesPills(content: string, pills: SlashCommandDescriptor[]): string {
    return splitContentByCommandTokens(content, pills, pill => pill.commandName)
        .filter(segment => !segment.match)
        .map(segment => segment.text)
        .join('');
}
