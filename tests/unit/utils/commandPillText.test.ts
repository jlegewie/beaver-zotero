import { describe, expect, it } from 'vitest';
import { pillIdentity, textBesidesPills } from '../../../react/utils/commandPillText';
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

    it('keeps identical literal tokens and consumes just one unpositioned draft pill', () => {
        const text = '/color-code and /color-code';
        expect(textBesidesPills(text, pills)).toBe(' and /color-code');
        expect(textBesidesPills(text, [{ ...pills[0], offset: text.lastIndexOf('/') }])).toBe('/color-code and ');
    });

    it('ignores stale offsets without selecting a matching literal or dropping neighboring pills', () => {
        const text = '/color-code /color-code';
        for (const offset of [-1, 0.5, 1, 99]) {
            expect(textBesidesPills(text, [
                { ...pills[0], offset, persisted: true },
                { ...pills[0], offset: text.lastIndexOf('/') },
            ])).toBe('/color-code ');
        }
    });
});

describe('pillIdentity', () => {
    it('compares positions against expanded saved actions even when text is unchanged', () => {
        const saved = { ...pill('builtin-summarize', 'summarize'), persisted: true };
        const text = '/summarize /summarize';
        const left = { ...saved, offset: 0 };
        const right = { ...saved, offset: text.lastIndexOf('/') };
        const original = pillIdentity(text, [saved]);
        expect(pillIdentity(text, [left, right])).toBe(original);
        expect(pillIdentity(text, [right])).not.toBe(original);
        expect(pillIdentity(text, [left])).not.toBe(pillIdentity(text, [right]));
        expect(pillIdentity(text, [left, { ...right, persisted: false }])).not.toBe(original);
    });
});
