import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_READER_EXPLAIN_PROMPT, readerExplainMessage } from '../../../react/utils/readerExplainPrompt';

describe('readerExplainMessage', () => {
    it('tags the built-in prompt with the reader_explain origin', () => {
        expect(readerExplainMessage(DEFAULT_READER_EXPLAIN_PROMPT)).toEqual({
            prompt: DEFAULT_READER_EXPLAIN_PROMPT,
            origin: { kind: 'reader_explain' },
        });
    });

    it('sends the built-in prompt with its origin when the pref is empty', () => {
        for (const value of ['', '   ', undefined, null]) {
            expect(readerExplainMessage(value)).toEqual({
                prompt: DEFAULT_READER_EXPLAIN_PROMPT,
                origin: { kind: 'reader_explain' },
            });
        }
    });

    it('sends a customized prompt as the user wrote it, without an origin', () => {
        const message = readerExplainMessage('Erkläre diese Passage auf Deutsch.');
        expect(message).toEqual({ prompt: 'Erkläre diese Passage auf Deutsch.' });
        expect(message).not.toHaveProperty('origin');
    });

    it('matches the readerExplainPrompt default shipped in prefs.js', () => {
        const prefsJs = readFileSync(resolve(__dirname, '../../../addon/prefs.js'), 'utf8');
        const match = prefsJs.match(/pref\("readerExplainPrompt",\s*"((?:[^"\\]|\\.)*)"\);/);
        expect(match?.[1]).toBe(DEFAULT_READER_EXPLAIN_PROMPT);
    });
});
