/**
 * The text a composer message holds besides its /command pills: what the user
 * typed for the action, such as a topic or a focus.
 *
 * Pure and Zotero-free.
 */

import { splitDraftByPills, type SlashCommandDescriptor } from '@beaver/agent-ui/composer/slashCommands';

/** The message's text other than its /command tokens. */
export function textBesidesPills(content: string, pills: SlashCommandDescriptor[]): string {
    return splitDraftByPills(content, pills)
        .filter(segment => !segment.match)
        .map(segment => segment.text)
        .join('');
}

/** Compare an edit with the saved message even when moving or rebinding a pill left the text unchanged. */
export function pillIdentity(content: string, pills: SlashCommandDescriptor[]): string {
    return JSON.stringify(splitDraftByPills(content, pills).map(({ text, match }) =>
        match ? [match.commandName, match.actionId, !!match.persisted] : text.length));
}
