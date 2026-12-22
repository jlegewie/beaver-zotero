import { describe, it, expect } from 'vitest';
import {
    toSlashToken,
    getActionCommand,
    splitContentBySlashTokens,
    splitContentByCommandTokens,
    slashDescriptorsEqual,
    hasSlashToken,
    ensurePromptActionTokens,
    filterPromptActionsForContent,
    promptActionsToDescriptors,
    type SlashCommandDescriptor,
} from '@beaver/agent-ui/composer/slashCommands';
import type { PromptAction } from '@beaver/agent-core/agents/types';
import type { Action } from '@beaver/agent-core/types/actions';

const action = (command: string, title?: string): PromptAction => ({
    command,
    action_id: `id-${command}`,
    title: title ?? command,
    prompt: `Prompt for ${command}`,
});

describe('toSlashToken', () => {
    it('lowercases and hyphenates non-alphanumerics', () => {
        expect(toSlashToken('Summarize Paper')).toBe('summarize-paper');
        expect(toSlashToken('  Find & Replace!  ')).toBe('find-replace');
    });

    it('falls back to "action" for empty results', () => {
        expect(toSlashToken('!!!')).toBe('action');
        expect(toSlashToken('')).toBe('action');
    });
});

describe('getActionCommand', () => {
    it('prefers the explicit name over the title', () => {
        expect(getActionCommand({ name: 'summarize', title: 'Summarize this paper' })).toBe('summarize');
    });

    it('derives the command from the title when name is unset', () => {
        expect(getActionCommand({ title: 'Summarize Paper' })).toBe('summarize-paper');
        expect(getActionCommand({ name: undefined, title: 'Find & Replace!' })).toBe('find-replace');
    });

    it('ignores names that are empty or contain whitespace', () => {
        expect(getActionCommand({ name: '', title: 'Summarize Paper' })).toBe('summarize-paper');
        expect(getActionCommand({ name: '   ', title: 'Summarize Paper' })).toBe('summarize-paper');
        expect(getActionCommand({ name: 'has space', title: 'Summarize Paper' })).toBe('summarize-paper');
    });
});

describe('splitContentBySlashTokens', () => {
    it('splits token at start of content', () => {
        const segments = splitContentBySlashTokens('/summarize and more', [action('summarize')]);
        expect(segments).toHaveLength(2);
        expect(segments[0]).toMatchObject({ text: '/summarize' });
        expect(segments[0].action?.command).toBe('summarize');
        expect(segments[1]).toEqual({ text: ' and more' });
    });

    it('matches token at end of string', () => {
        const segments = splitContentBySlashTokens('please /summarize', [action('summarize')]);
        expect(segments.map(s => s.text)).toEqual(['please ', '/summarize']);
        expect(segments[1].action).toBeDefined();
    });

    it('preserves the leading boundary char in the text segment', () => {
        const segments = splitContentBySlashTokens('a (/summarize) b', [action('summarize')]);
        expect(segments.map(s => s.text)).toEqual(['a (', '/summarize', ') b']);
        expect(segments[1].action?.command).toBe('summarize');
    });

    it('does not match a shorter command inside a longer token', () => {
        const segments = splitContentBySlashTokens('/summarize-paper now', [
            action('sum'),
            action('summarize-paper'),
        ]);
        expect(segments[0].action?.command).toBe('summarize-paper');
        expect(segments.some(s => s.action?.command === 'sum')).toBe(false);
    });

    it('does not match inside URLs or paths', () => {
        const segments = splitContentBySlashTokens(
            'see https://x.test/summarize for details',
            [action('summarize')],
        );
        expect(segments).toHaveLength(1);
        expect(segments[0].action).toBeUndefined();
    });

    it('handles multiple and repeated tokens', () => {
        const segments = splitContentBySlashTokens('/a then /b then /a', [action('a'), action('b')]);
        const tokens = segments.filter(s => s.action);
        expect(tokens.map(s => s.text)).toEqual(['/a', '/b', '/a']);
    });

    it('returns whole content as one segment when no actions', () => {
        expect(splitContentBySlashTokens('hello', [])).toEqual([{ text: 'hello' }]);
    });

    it('escapes regex metacharacters in commands', () => {
        // toSlashToken normally prevents these, but the tokenizer must not throw
        const segments = splitContentBySlashTokens('/a.b c', [action('a.b')]);
        expect(segments[0].action?.command).toBe('a.b');
        // The "." must not act as a wildcard
        const noMatch = splitContentBySlashTokens('/aXb c', [action('a.b')]);
        expect(noMatch.every(s => !s.action)).toBe(true);
    });
});

describe('splitContentByCommandTokens', () => {
    const pill = (commandName: string): SlashCommandDescriptor => ({
        commandName,
        actionId: `id-${commandName}`,
        title: commandName,
    });

    it('matches pill descriptors by commandName', () => {
        const segments = splitContentByCommandTokens('/summarize now', [pill('summarize')], p => p.commandName);
        expect(segments[0].match?.actionId).toBe('id-summarize');
        expect(segments[1]).toEqual({ text: ' now' });
    });

    it('materializes every occurrence of a repeated token', () => {
        const segments = splitContentByCommandTokens('/a and /a', [pill('a')], p => p.commandName);
        expect(segments.filter(s => s.match)).toHaveLength(2);
    });
});

describe('slashDescriptorsEqual', () => {
    const d = (commandName: string, actionId = 'a1'): SlashCommandDescriptor => ({
        commandName, actionId, targetType: 'items', title: 'T',
    });

    it('compares by value in order', () => {
        expect(slashDescriptorsEqual([d('x')], [d('x')])).toBe(true);
        expect(slashDescriptorsEqual([{ ...d('x'), offset: 0 }], [{ ...d('x'), offset: 3 }])).toBe(false);
        expect(slashDescriptorsEqual([d('x')], [d('y')])).toBe(false);
        expect(slashDescriptorsEqual([d('x')], [d('x', 'other')])).toBe(false);
        expect(slashDescriptorsEqual([d('x')], [])).toBe(false);
        expect(slashDescriptorsEqual([], [])).toBe(true);
        expect(slashDescriptorsEqual([d('x'), d('y')], [d('y'), d('x')])).toBe(false);
    });

    it('compares argumentHint', () => {
        expect(slashDescriptorsEqual(
            [{ ...d('x'), argumentHint: 'topic' }],
            [{ ...d('x'), argumentHint: 'topic' }],
        )).toBe(true);
        expect(slashDescriptorsEqual(
            [{ ...d('x'), argumentHint: 'topic' }],
            [d('x')],
        )).toBe(false);
    });

    it('compares missing, treating undefined and false as equal', () => {
        expect(slashDescriptorsEqual([{ ...d('x'), missing: true }], [d('x')])).toBe(false);
        expect(slashDescriptorsEqual([{ ...d('x'), missing: false }], [d('x')])).toBe(true);
        expect(slashDescriptorsEqual(
            [{ ...d('x'), missing: true }],
            [{ ...d('x'), missing: true }],
        )).toBe(true);
    });
});

describe('promptActionsToDescriptors', () => {
    const availableAction = (overrides: Partial<Action> & Pick<Action, 'id' | 'title'>): Action => ({
        text: 'Prompt text',
        targets: ['global'],
        ...overrides,
    });

    const wireAction = (command: string, actionId: string): PromptAction => ({
        command,
        action_id: actionId,
        title: `Title of ${command}`,
        prompt: `Prompt for ${command}`,
        target_type: 'items',
    });

    it('returns empty for missing or empty wire actions', () => {
        expect(promptActionsToDescriptors(undefined, [])).toEqual([]);
        expect(promptActionsToDescriptors([], [])).toEqual([]);
    });

    it('re-links by action id and takes title/argumentHint from the current definition', () => {
        const current = availableAction({ id: 'a1', title: 'Renamed Title', argumentHint: 'topic' });
        const [desc] = promptActionsToDescriptors([wireAction('summarize', 'a1')], [current]);
        expect(desc).toEqual({
            commandName: 'summarize', // persisted token, must match the content
            actionId: 'a1',
            targetType: 'items',
            title: 'Renamed Title',
            argumentHint: 'topic',
            persisted: true,
        });
    });

    it('falls back to matching the current /command token when the id is gone', () => {
        const recreated = availableAction({ id: 'new-id', title: 'Summarize Paper' });
        const [desc] = promptActionsToDescriptors([wireAction('summarize-paper', 'old-id')], [recreated]);
        expect(desc.actionId).toBe('new-id');
        expect(desc.missing).toBeUndefined();
        expect(desc.persisted).toBe(true);
    });

    it('marks unmatched actions as missing, keeping the persisted identity', () => {
        const other = availableAction({ id: 'b1', title: 'Other' });
        const [desc] = promptActionsToDescriptors([wireAction('deleted-action', 'gone')], [other]);
        expect(desc).toEqual({
            commandName: 'deleted-action',
            actionId: 'gone',
            targetType: 'items',
            title: 'Title of deleted-action',
            missing: true,
            persisted: true,
        });
    });
});

describe('hasSlashToken', () => {
    it('detects bounded tokens only', () => {
        expect(hasSlashToken('/summarize', 'summarize')).toBe(true);
        expect(hasSlashToken('do /summarize now', 'summarize')).toBe(true);
        expect(hasSlashToken('/summarize-paper', 'summarize')).toBe(false);
        expect(hasSlashToken('https://x.test/summarize', 'summarize')).toBe(false);
    });
});

describe('ensurePromptActionTokens', () => {
    it('returns content unchanged when all action tokens are already present', () => {
        const content = '/a then /b';
        expect(ensurePromptActionTokens(content, [action('a'), action('b')])).toBe(content);
    });

    it('prepends missing action tokens to content', () => {
        expect(ensurePromptActionTokens('focus on methods', [action('a')])).toBe('/a focus on methods');
    });

    it('returns only tokens for action-only content', () => {
        expect(ensurePromptActionTokens('', [action('a'), action('b')])).toBe('/a /b');
    });

    it('does not treat URL paths as existing action tokens', () => {
        expect(ensurePromptActionTokens('https://x.test/a', [action('a')])).toBe('/a https://x.test/a');
    });
});

describe('filterPromptActionsForContent', () => {
    it('keeps actions whose token is still present', () => {
        const actions = [action('a'), action('b')];
        const kept = filterPromptActionsForContent(actions, '/a remains');
        expect(kept?.map(a => a.command)).toEqual(['a']);
    });

    it('returns undefined when nothing remains', () => {
        expect(filterPromptActionsForContent([action('a')], 'no tokens here')).toBeUndefined();
        expect(filterPromptActionsForContent([], 'x')).toBeUndefined();
        expect(filterPromptActionsForContent(undefined, 'x')).toBeUndefined();
    });
});
