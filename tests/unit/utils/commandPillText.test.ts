import { describe, expect, it } from 'vitest';
import { textBesidesPills } from '../../../react/utils/commandPillText';
import type { SlashCommandDescriptor } from '@beaver/agent-ui/composer/slashCommands';

const pill = (actionId: string, commandName: string): SlashCommandDescriptor => ({ actionId, commandName });

describe('textBesidesPills', () => {
    const pills = [pill('builtin-color-code', 'color-code')];

    it('returns the text around the pill tokens', () => {
        expect(textBesidesPills('/color-code methods only', pills)).toBe(' methods only');
        expect(textBesidesPills(' /color-code \n ', pills).trim()).toBe('');
    });

    it('keeps a /token that is not a pill', () => {
        expect(textBesidesPills('/color-code', [])).toBe('/color-code');
    });
});
