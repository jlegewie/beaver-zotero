// @vitest-environment jsdom

import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LexicalEditorInputHandle, SlashCommandDescriptor } from '@beaver/agent-ui/composer/LexicalEditorInput';

vi.mock('@beaver/agent-ui/composer/SlashCommandHoverCardPlugin', () => ({
    SlashCommandHoverCardPlugin: () => null,
}));

type SavedDescriptor = { target: object; key: PropertyKey; descriptor: PropertyDescriptor | undefined };

const annotate: SlashCommandDescriptor = { actionId: 'builtin-annotate', commandName: 'annotate', title: 'Annotate', targetType: 'global' };
const summarize: SlashCommandDescriptor = { actionId: 'builtin-summarize', commandName: 'summarize', title: 'Summarize' };

describe('LexicalEditorInputHandle.setCommandArgument', () => {
    let container: HTMLDivElement | null = null;
    let reactRoot: ReturnType<typeof createRoot> | null = null;
    let saved: SavedDescriptor[] = [];
    // What the parent holds, as published by the editor.
    let published = { value: '', pills: [] as SlashCommandDescriptor[] };
    // Clears the parent's text and pills, as a programmatic composer reset does.
    let clear = () => {};

    const patch = (target: object, key: PropertyKey, value: unknown) => {
        saved.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) });
        Object.defineProperty(target, key, { configurable: true, value });
    };

    beforeEach(() => {
        published = { value: '', pills: [] };
        patch(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
        patch(InputEvent.prototype, 'getTargetRanges', () => []);
        patch(Node.prototype, 'getBoundingClientRect', () => new DOMRect());
        patch(Range.prototype, 'getBoundingClientRect', () => new DOMRect());
        patch(Document.prototype, 'hasFocus', () => true);
    });

    afterEach(async () => {
        if (reactRoot) await act(async () => reactRoot?.unmount());
        container?.remove();
        container = null;
        reactRoot = null;
        for (const { target, key, descriptor } of saved.reverse()) {
            if (descriptor) Object.defineProperty(target, key, descriptor);
            else Reflect.deleteProperty(target, key);
        }
        saved = [];
    });

    const mount = async (initial = published) => {
        const { LexicalEditorInput } = await import('@beaver/agent-ui/composer/LexicalEditorInput');
        const handle = React.createRef<LexicalEditorInputHandle>();
        let syncPills: (next: SlashCommandDescriptor[]) => void;
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);

        function Harness() {
            const [value, setValue] = useState(initial.value);
            const [pills, setPills] = useState(initial.pills);
            syncPills = setPills;
            clear = () => { published = { value: '', pills: [] }; setValue(''); setPills([]); };
            return React.createElement(LexicalEditorInput, {
                ref: handle,
                value,
                pills,
                onChange: (text: string) => { published.value = text; setValue(text); },
                onPillsChange: (next: SlashCommandDescriptor[]) => { published.pills = next; setPills(next); },
                onSubmit: () => {},
            });
        }

        await act(async () => reactRoot?.render(React.createElement(Harness)));
        const editable = container.querySelector<HTMLElement>('.beaver-lexical-content')!;
        editable.focus();
        return { handle, editable, syncPills: (next: SlashCommandDescriptor[]) => syncPills(next) };
    };

    const reopen = async () => {
        const draft = JSON.parse(JSON.stringify(published));
        await act(async () => reactRoot?.unmount());
        container?.remove();
        return mount(draft);
    };

    it('keeps the home source through argument edits and reopening, but not a new slash pick', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.insertSlashCommand({ ...annotate, fromHome: true }, null));
        await act(async () => { handle.current!.setCommandArgument(annotate.actionId, 'methods'); });
        const reopened = (await reopen()).handle.current!;
        expect(reopened.getSlashCommands()[0].fromHome).toBe(true);
        await act(async () => { reopened.removeCommandsWithArguments(annotate.actionId); });
        await act(async () => reopened.insertSlashCommand(annotate, null));
        expect(reopened.getSlashCommands()[0].fromHome).toBeUndefined();
    });

    it.each([
        { count: 1, literal: true },
        { count: 2, literal: false },
        { count: 2, literal: true },
    ])('restores a draft with $count pills and literal argument $literal on remount', async ({ count, literal }) => {
        const { handle } = await mount();
        for (let i = 0; i < count; i++) {
            await act(async () => handle.current!.insertSlashCommand(summarize, null));
        }
        if (literal) await act(async () => { handle.current!.setCommandArgument(summarize.actionId, '/summarize'); });
        const draft = { ...published };
        expect(draft.pills).toHaveLength(count);
        expect(handle.current!.hasUserText(draft.value)).toBe(literal);
        const reopened = await reopen();
        expect(reopened.handle.current!.getSlashCommands()).toEqual(draft.pills);
        expect(reopened.handle.current!.hasUserText(draft.value)).toBe(literal);
    });

    it('keeps a literal before a matching pill through reopen, clearing the argument and reopening again', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        await act(async () => handle.current!.insertSlashCommand(summarize, null));
        await act(async () => { handle.current!.setCommandArgument(annotate.actionId, '/summarize'); });
        const reopened = (await reopen()).handle.current!;
        expect(reopened.getSlashCommands()[1].offset).toBe(published.value.lastIndexOf('/summarize'));
        await act(async () => { reopened.setCommandArgument(annotate.actionId, ''); });
        const cleared = (await reopen()).handle.current!;
        expect(cleared.getSlashCommands()).toMatchObject([annotate, summarize]);
        expect(cleared.hasUserText(published.value)).toBe(false);
    });

    it('keeps a literal argument while reopening a stashed edit of a persisted pill', async () => {
        const pill = { ...summarize, persisted: true };
        const { handle } = await mount({ value: '/summarize', pills: [pill] });
        await act(async () => { handle.current!.setCommandArgument(summarize.actionId, '/summarize'); });
        const editor = (await reopen()).handle.current!;
        expect(editor.getSlashCommands()).toMatchObject([{ ...pill, offset: 0 }]);
        expect(editor.hasUserText('/summarize /summarize')).toBe(true);
    });

    it('syncs a pill moved to a different occurrence even when the shared text stays the same', async () => {
        const value = '/summarize /summarize';
        const first = { ...summarize, offset: 0 };
        const last = { ...summarize, offset: value.lastIndexOf('/summarize') };
        const { handle, syncPills } = await mount({ value, pills: [first] });
        await act(async () => syncPills([last]));
        expect(handle.current!.getSlashCommands()).toMatchObject([last]);
        expect(handle.current!.hasUserText(value)).toBe(true);
        await act(async () => syncPills([first, last]));
        expect(handle.current!.hasUserText(value)).toBe(false);
    });

    it('counts UTF-16 units across newlines and restores adjacent pills without token boundaries', async () => {
        const prefix = '📄 中文\n\n/summarize ';
        const value = prefix + '/summarize/annotate';
        const pills = [
            { ...summarize, offset: prefix.length },
            { ...annotate, offset: prefix.length + '/summarize'.length },
        ];
        const { handle } = await mount({ value, pills });
        expect(handle.current!.getSlashCommands()).toMatchObject(pills);
        expect(handle.current!.hasUserText(value)).toBe(true);
    });

    it('publishes the committed IME argument and shifted pill together on an immediate flush', async () => {
        const { handle, editable } = await mount();
        const editor = handle.current!;
        await act(async () => editor.setText('Start '));
        await act(async () => editor.insertSlashCommand(summarize, null));
        const before = published.value;
        const node = editable.querySelector('[data-lexical-text]')!.firstChild as Text;
        await act(async () => {
            window.getSelection()?.collapse(node, 5);
            editable.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            node.insertData(5, '中文 📄');
            window.getSelection()?.collapse(node, node.length - 1);
            editable.dispatchEvent(new InputEvent('input', {
                bubbles: true, data: '中文 📄', inputType: 'insertCompositionText', isComposing: true,
            }));
        });
        expect(published.value).toBe(before);
        await act(async () => {
            editable.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文 📄' }));
            editable.dispatchEvent(new InputEvent('input', {
                bubbles: true, data: '中文 📄', inputType: 'insertCompositionText', isComposing: false,
            }));
            editor.flushPendingText();
        });
        expect(published.value).toBe('Start中文 📄 /summarize ');
        expect(published.pills[0].offset).toBe(published.value.indexOf('/summarize'));
        expect(editor.hasUserText(published.value)).toBe(true);
    });

    it('restores every repeated pill when editing a saved message with one action per command', async () => {
        const value = '/summarize /summarize';
        const pill = { ...summarize, persisted: true };
        const { handle } = await mount({ value, pills: [pill] });
        expect(handle.current!.getSlashCommands()).toMatchObject([pill, pill]);
        expect(handle.current!.hasUserText(value)).toBe(false);
    });

    it('distinguishes literal command text from pills and ignores whitespace after edits', async () => {
        const { handle } = await mount();
        const editor = handle.current!;
        await act(async () => editor.insertSlashCommand(annotate, null));
        await act(async () => editor.insertSlashCommand(summarize, null));
        expect(editor.hasUserText(published.value)).toBe(false);
        expect(editor.hasUserText('stale content')).toBeUndefined();

        await act(async () => { editor.setCommandArgument(annotate.actionId, '/summarize'); });
        expect(published.value.trim()).toBe('/annotate /summarize /summarize');
        expect(editor.hasUserText(published.value)).toBe(true);
        await act(async () => { editor.setCommandArgument(annotate.actionId, '  \n '); });
        expect(editor.hasUserText(published.value)).toBe(false);
    });

    it('sets the text after a freshly staged pill and publishes it', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        let found = false;
        await act(async () => { found = handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });

        expect(found).toBe(true);
        expect(published.value).toBe('/annotate the methods');
        expect(published.pills.map(p => p.actionId)).toEqual(['builtin-annotate']);
        expect(handle.current!.getSelectionOffset()).toBe('/annotate the methods'.length);
    });

    it('finds a pill inserted in the same tick, as a staged insert with text does', async () => {
        const { handle } = await mount();
        await act(async () => {
            handle.current!.insertSlashCommand(annotate, null);
            expect(handle.current!.setCommandArgument('builtin-annotate', 'the methods')).toBe(true);
        });
        expect(published.value).toBe('/annotate the methods');
    });

    it('replaces the text already after the pill, including later lines', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'old words'); });
        await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'every definition of social capital'); });

        expect(published.value).toBe('/annotate every definition of social capital');
        expect(handle.current!.getSlashCommands().map(p => p.actionId)).toEqual(['builtin-annotate']);

        // A pill typed in front of more lines: those lines go too.
        await act(async () => handle.current!.setText('/ann more\nthe rest'));
        await act(async () => handle.current!.insertSlashCommand(annotate, 3, ' more\nthe rest'.length));
        expect(published.value).toBe('/annotate more\nthe rest');
        await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
        expect(published.value).toBe('/annotate the methods');
    });

    it('keeps the text before the pill, and later commands with their text', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.setText('please'));
        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        await act(async () => handle.current!.insertSlashCommand(summarize, null));
        await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the results'); });

        expect(published.value.trimEnd()).toBe('please /annotate the results /summarize');
        expect(published.pills.map(p => p.actionId)).toEqual(['builtin-annotate', 'builtin-summarize']);

        // Replacing it again replaces only its own text.
        await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
        expect(published.value.trimEnd()).toBe('please /annotate the methods /summarize');
    });

    it('leaves the caret after an argument a later command follows', async () => {
        const { handle, editable } = await mount();
        // Each staged insert pins the caret to the end of the content.
        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        await act(async () => handle.current!.insertSlashCommand(summarize, null));
        await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
        editable.focus();
        await act(async () => { document.dispatchEvent(new Event('selectionchange')); });

        expect(handle.current!.getSelectionOffset()).toBe('/annotate the methods'.length);
    });

    it('collapses line breaks in the text to spaces', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        await act(async () => { handle.current!.setCommandArgument('builtin-annotate', '  methods\nand   results '); });
        expect(published.value).toBe('/annotate methods and results');
    });

    it('changes nothing and returns false when the action has no pill', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.setText('hello'));
        let found = true;
        await act(async () => { found = handle.current!.setCommandArgument('builtin-annotate', 'x'); });
        expect(found).toBe(false);
        expect(published.value).toBe('hello');
    });

    describe('removeCommandsWithArguments', () => {
        it('removes the pill and the text after it, keeping what comes before', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.setText('please'));
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
            let removed = 0;
            await act(async () => { removed = handle.current!.removeCommandsWithArguments('builtin-annotate'); });

            expect(removed).toBe(1);
            expect(published.value).toBe('please');
            expect(published.pills).toEqual([]);
        });

        it('keeps later commands and their text', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => handle.current!.insertSlashCommand(summarize, null));
            await act(async () => { handle.current!.setCommandArgument('builtin-summarize', 'focus on methods'); });
            await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
            expect(published.value).toBe('/annotate the methods /summarize focus on methods');

            await act(async () => { handle.current!.removeCommandsWithArguments('builtin-annotate'); });
            expect(published.value.trim()).toBe('/summarize focus on methods');
            expect(published.pills.map(p => p.actionId)).toEqual(['builtin-summarize']);
        });

        it('keeps a space between the text before it and a command after it', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.setText('please'));
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => handle.current!.insertSlashCommand(summarize, null));
            await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
            await act(async () => { handle.current!.removeCommandsWithArguments('builtin-annotate'); });
            expect(published.value.trimEnd()).toBe('please /summarize');
        });

        it('makes room for the pill that replaces it', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'old words'); });
            await act(async () => {
                handle.current!.removeCommandsWithArguments('builtin-annotate');
                handle.current!.insertSlashCommand(summarize, null);
            });

            expect(published.value.trim()).toBe('/summarize');
            expect(published.pills.map(p => p.actionId)).toEqual(['builtin-summarize']);
        });

        it('removes every pill of the action, keeping other commands', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => handle.current!.insertSlashCommand(summarize, null));
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            let removed = 0;
            await act(async () => { removed = handle.current!.removeCommandsWithArguments('builtin-annotate'); });

            expect(removed).toBe(2);
            expect(published.value.trim()).toBe('/summarize');
            expect(published.pills.map(p => p.actionId)).toEqual(['builtin-summarize']);
        });

        it('changes nothing and returns 0 when the action has no pill', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.setText('hello'));
            let removed = -1;
            await act(async () => { removed = handle.current!.removeCommandsWithArguments('builtin-annotate'); });
            expect(removed).toBe(0);
            expect(published.value).toBe('hello');
        });
    });

    describe('replaceCommands', () => {
        const skim: SlashCommandDescriptor = { actionId: 'builtin-skim', commandName: 'skim', title: 'Skim', targetType: 'attachment' };

        it('puts the new pill where the old one was, keeping the text around it', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.setText('please'));
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
            let replaced = false;
            await act(async () => { replaced = handle.current!.replaceCommands(['builtin-annotate'], summarize); });

            expect(replaced).toBe(true);
            expect(published.value).toBe('please /summarize the methods');
            expect(published.pills.map(p => p.actionId)).toEqual(['builtin-summarize']);
            expect(handle.current!.getSelectionOffset()).toBe(published.value.length);
        });

        it('replaces the first of the pills and removes the others, keeping all text', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => handle.current!.insertSlashCommand(summarize, null));
            await act(async () => { handle.current!.setCommandArgument('builtin-summarize', 'briefly'); });
            await act(async () => { handle.current!.replaceCommands(['builtin-annotate', 'builtin-summarize'], skim); });

            expect(published.value).toBe('/skim briefly');
            expect(published.pills.map(p => p.actionId)).toEqual(['builtin-skim']);
        });

        it('leaves pills of other actions alone', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => handle.current!.insertSlashCommand(summarize, null));
            await act(async () => { handle.current!.replaceCommands(['builtin-annotate'], skim); });

            expect(published.value.trim()).toBe('/skim /summarize');
            expect(published.pills.map(p => p.actionId)).toEqual(['builtin-skim', 'builtin-summarize']);
        });

        it('replaces a pill with one of the same action', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.insertSlashCommand(annotate, null));
            await act(async () => { handle.current!.setCommandArgument('builtin-annotate', 'the methods'); });
            await act(async () => { handle.current!.replaceCommands(['builtin-annotate'], annotate); });

            expect(published.value).toBe('/annotate the methods');
            expect(published.pills.map(p => p.actionId)).toEqual(['builtin-annotate']);
        });

        it('keeps the token of the new pill when only a replaced pill shared it', async () => {
            const { handle } = await mount();
            const otherSummarize: SlashCommandDescriptor = { actionId: 'custom-summarize', commandName: 'summarize', title: 'Summarize' };
            await act(async () => handle.current!.insertSlashCommand(summarize, null));
            await act(async () => { handle.current!.replaceCommands(['builtin-summarize'], otherSummarize); });

            expect(published.value.trim()).toBe('/summarize');
            expect(published.pills).toMatchObject([{ actionId: 'custom-summarize', commandName: 'summarize' }]);
        });

        it('changes nothing and returns false when none of the actions has a pill', async () => {
            const { handle } = await mount();
            await act(async () => handle.current!.setText('hello'));
            let replaced = true;
            await act(async () => { replaced = handle.current!.replaceCommands(['builtin-annotate'], summarize); });
            expect(replaced).toBe(false);
            expect(published.value).toBe('hello');
            expect(published.pills).toEqual([]);
        });
    });

    it('publishes a pill inserted again after the parent cleared it', async () => {
        const { handle } = await mount();
        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        await act(async () => clear());
        expect(handle.current!.getSlashCommands()).toEqual([]);

        await act(async () => handle.current!.insertSlashCommand(annotate, null));
        expect(published.value).toBe('/annotate ');
        expect(published.pills.map(p => p.actionId)).toEqual(['builtin-annotate']);
    });
});
