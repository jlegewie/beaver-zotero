import tsParser from '@typescript-eslint/parser';
import { ESLint, Linter, RuleTester } from 'eslint';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain JS plugin, loaded by eslint.config.mjs
import beaver from '../../../eslint-rules/index.mjs';

Object.assign(RuleTester, { afterAll });
RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({
    languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
});

/** The same source must pass once the mistake is gone, so every rule lists both sides. */
const run = (name: string, cases: { valid: string[]; invalid: { code: string; messageId: string; output?: string }[] }) =>
    tester.run(`beaver/${name}`, beaver.rules[name], {
        valid: cases.valid,
        invalid: cases.invalid.map(({ code, messageId, output }) => ({ code, output: output ?? null, errors: [{ messageId }] })),
    });

run('query-rows', {
    valid: [
        'await Zotero.DB.queryAsync(sql, params, { onRow: (row) => ids.push(row.getResultByIndex(0)) });',
        'await this.queryAsync(`DELETE FROM jobs WHERE id = ?`, [id]);',
        'const done = this.queryAsync("UPDATE jobs SET state = 1");',
        'const rows = await store.queryAsync(sql, params, options);',
        'await Zotero.DB.queryAsync(sql, [], { onRow: (row) => ids.push(row.getResultByName("id")) });',
        'const forward = (...args) => this.queryAsync(...args);',
    ],
    invalid: [
        { code: 'const rows = await Zotero.DB.queryAsync(sql, [id]);', messageId: 'onRow' },
        { code: 'async function f() { return (await Zotero.DB.queryAsync(`SELECT 1`)) as Row[]; }', messageId: 'onRow' },
        { code: 'const rows = await Zotero.DB.queryAsync("SELECT 1", [], { noCache: true });', messageId: 'onRow' },
        { code: 'const rows = await Zotero.DB.queryAsync(sql, params, undefined);', messageId: 'onRow' },
        { code: 'await Zotero.DB.queryAsync(sql, [], { onRow: (row) => ids.push(row.itemID) });', messageId: 'column' },
    ],
});

run('base-field', {
    valid: [`item.getField('title', false, true);`, `item.getField('DOI');`, 'item.getField(name);'],
    invalid: [
        { code: `item.getField('publisher');`, output: `item.getField('publisher', false, true);`, messageId: 'mapped' },
        { code: `item.getField('title', false, false);`, output: `item.getField('title', false, true);`, messageId: 'mapped' },
        { code: `item.getField('date', true);`, output: `item.getField('date', true, true);`, messageId: 'mapped' },
    ],
});

run('loaded-item-data', {
    valid: [
        `async function f() { const item = await Zotero.Items.getAsync(id); await item.loadDataType('itemData'); return item.getField('title'); }`,
        `async function f() { const item = await Zotero.Items.getAsync(id); await Zotero.Items.loadDataTypes([item], ['childItems']); return item.getAttachments(); }`,
        `async function f() { const item = await Zotero.Items.getByLibraryAndKeyAsync(1, key); await loadItemDisplayData([item]); setItem(item); }`,
        `async function f() { const item = await Zotero.Items.getAsync(id); return item.libraryID; }`,
        `Zotero.Items.getAsync(id).then(async (item) => { await item.loadAllData(); setItem(item); });`,
        `async function f() { const item = await Zotero.Items.getAsync(id); await item.loadDataType('itemData'); return item.getNoteTitle(); }`,
        `async function f() { const item = await Zotero.Items.getAsync(id); await Zotero.Items.loadDataTypes([item], types); return item.getTags(); }`,
        `async function f() { const item = await Zotero.Items.getAsync(id); await loadItemDisplayData([item]); return item.parentItem; }`,
        `async function f() { const item = await Zotero.Items.getAsync(id); await item.loadDataType('itemData'); await item.loadDataType('childItems'); return item.getBestAttachment(); }`,
    ],
    invalid: [
        { code: `async function f() { const item = await Zotero.Items.getAsync(id); return item.getField('title', false, true); }`, messageId: 'read' },
        { code: `async function f() { const item = (await Zotero.Items.getByLibraryAndKeyAsync(1, key)) as Zotero.Item; return item.parentItem; }`, messageId: 'read' },
        { code: `async function f() { const item = await Zotero.Items.getAsync(id); if (item) setNoteItem(item); }`, messageId: 'store' },
        { code: `Zotero.Items.getAsync(id).then((item) => { if (item) set(noteAtom, [item]); });`, messageId: 'store' },
        // Loading other data does not help, and an item's own data does not include its parent.
        { code: `async function f() { const item = await Zotero.Items.getAsync(id); await item.loadDataType('tags'); return item.getField('title', false, true); }`, messageId: 'read' },
        { code: `async function f() { const item = await Zotero.Items.getAsync(id); await item.loadAllData(); return item.parentItem; }`, messageId: 'read' },
        { code: `async function f() { const item = await Zotero.Items.getAsync(id); await Zotero.Items.loadDataTypes([item], ['childItems']); return item.getBestAttachment(); }`, messageId: 'read' },
        // Neither does loading after the read.
        { code: `async function f() { const item = await Zotero.Items.getAsync(id); item.getTags(); await item.loadDataType('tags'); }`, messageId: 'read' },
    ],
});

run('sync-item-lookup', {
    valid: ['await Zotero.Items.getAsync(id);', 'cache.get(id);', 'Zotero.Collections.get(id);'],
    invalid: [
        { code: 'Zotero.Items.get(id);', messageId: 'sync' },
        { code: 'Zotero.Items.getByLibraryAndKey(1, key);', messageId: 'sync' },
    ],
});

run('note-schema', {
    valid: [
        `const note = new Zotero.Item('note'); note.setNote(wrapWithSchemaVersion(html));`,
        `const note = new Zotero.Item('note'); const wrapped = wrapWithSchemaVersion(html); note.setNote(wrapped);`,
        'async function f(item) { item.setNote(newHtml); }',
    ],
    invalid: [
        { code: `const note = new Zotero.Item('note'); note.setNote(html + footer);`, messageId: 'wrap' },
        { code: `const note = new Zotero.Item('note'); note.setNote(wrapInParagraph(html));`, messageId: 'wrap' },
    ],
});

run('observer-lifetime', {
    valid: [`const id = Zotero.Notifier.registerObserver(o, ['item']); stop = () => Zotero.Notifier.unregisterObserver(id);`],
    invalid: [
        { code: `Zotero.Notifier.registerObserver(o, ['item']); Zotero.Notifier.unregisterObserver(other);`, messageId: 'dropped' },
        { code: `void Zotero.Notifier.registerObserver(o, ['item']); Zotero.Notifier.unregisterObserver(other);`, messageId: 'dropped' },
        { code: `const id = Zotero.Prefs.registerObserver('x', f);`, messageId: 'never' },
    ],
});

run('ime-keys', {
    valid: [
        `const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => { if (isImeKeyEvent(e.nativeEvent)) return; if (e.key === 'Enter') submit(); };`,
        `const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => { if (e.key === 'Enter') open(); };`,
        `const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'a') all(); };`,
        `<div onKeyDown={(e) => { if (e.key === 'Enter') open(); }} />;`,
        `<textarea onKeyDown={(e) => { if (e.key === 'Enter') e.stopPropagation(); }} />;`,
        `<textarea onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); } }} />;`,
    ],
    invalid: [
        { code: `const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === 'Enter' && !e.shiftKey) submit(); };`, messageId: 'ime' },
        { code: `<input onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />;`, messageId: 'ime' },
        { code: `<input onKeyDown={(e) => { if (e.key !== 'Enter') e.stopPropagation(); else submit(); }} />;`, messageId: 'ime' },
        { code: `<textarea onKeyDown={(e) => { switch (e.key) { case 'Escape': close(); } }} />;`, messageId: 'ime' },
        { code: `<input onKeyDown={(e) => { if (e.key === 'Enter') submit(); if (isImeKeyEvent(e.nativeEvent)) return; }} />;`, messageId: 'ime' },
        { code: `function onKeyDown(e: KeyboardEvent<HTMLInputElement>) { if (e.key !== 'Escape') return; close(); }`, messageId: 'ime' },
    ],
});

/** The bans in eslint.config.mjs, as they apply to a component. */
describe("the class 'flex'", async () => {
    const { rules } = await new ESLint().calculateConfigForFile('react/components/Sidebar.tsx');
    const reports = (code: string) => new Linter().verify(code, {
        files: ['**/*.tsx'],
        languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
        rules: { 'no-restricted-syntax': rules['no-restricted-syntax'] },
    } as Linter.Config, 'component.tsx').filter((message) => message.message.includes("class 'flex'") || message.fatal);

    it.each([
        '<div className="flex" />;',
        '<div className={`rounded-md flex ${open ? "mb-2" : ""}`} />;',
        '<Card headerClassName="p-3 flex" />;',
        `const container = ['flex flex-col-reverse gap-2', className].join(' ');`,
        `const containerClassName = 'flex p-4';`,
        `const rowClasses = ['flex', open && 'mb-2'].filter(Boolean).join(' ');`,
        // eslint-disable-next-line no-restricted-syntax -- the mistake under test
        'const container = `\n    gap-2\n    flex ${extra}\n`;',
    ])('is reported in %s', (code) => {
        expect(reports(code).map((message) => message.ruleId)).toEqual(['no-restricted-syntax']);
    });

    it.each([
        '<div className="display-flex flex-col inline-flex flex-1" />;',
        `<div style={{ display: single ? 'flex' : 'block' }} />;`,
        `const hint = 'Items sit in a flex container.';`,
        `const containerClassName = 'display-flex flex-col gap-2';`,
        `const display = single ? 'flex' : 'block';`,
    ])('is not reported in %s', (code) => {
        expect(reports(code)).toEqual([]);
    });
});
