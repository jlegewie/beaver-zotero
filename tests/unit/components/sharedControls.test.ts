// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import React, { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getHost, setHost } from '@beaver/agent-ui/host';
import { PaperChip, QuoteChip } from '@beaver/agent-ui/chat/AttachmentChip';
import { HomeActionButtons } from '@beaver/agent-ui/chat/HomeActionButtons';
import { renderContentWithSlashPills } from '@beaver/agent-ui/chat/slashCommandRendering';
import { AddSourcesButton, ComposerControls, SendButton, StopButton } from '@beaver/agent-ui/composer/ComposerControls';
import { SettingsRow } from '@beaver/agent-ui/primitives/SettingsElements';
import HomeActionsTray from '../../../react/components/HomeActionsTray';

vi.mock('../../../react/atoms/actions', async () => {
    const { atom } = await import('jotai');
    return { actionGroupsAtom: atom([{ id: 'items', label: 'A long selection', actions: [] }]) };
});
vi.mock('../../../react/components/projects/ProjectMenus', () => ({
    ProjectPicker: () => h('button', { className: 'project-picker' }),
}));
vi.mock('../../../react/hooks/useActionRunner', () => ({ useActionRunner: () => ({}) }));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
vi.mock('../../../react/ui/openPreferencesWindow', () => ({ openPreferencesWindow: vi.fn() }));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const initialHost = getHost();
beforeEach(() => {
    setHost({});
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setHost(initialHost);
});
const render = (element: React.ReactNode) => act(() => root.render(element));
const click = (selector: string) => act(() => container.querySelector<HTMLElement>(selector)!.click());

it('keeps the button variant sizing ahead of Zotero utilities across window types', () => {
    const read = (file: string) => readFileSync(file, 'utf8');
    const sheets = (source: string) => source.match(/(?:agent-ui-[\w-]+|beaver)\.css/g);
    const order = sheets(read('src/hooks.ts').split('const GLOBAL_STYLESHEETS = [')[1].split(']')[0])!;
    for (const file of ['beaverWindow', 'beaverPreferences', 'beaverTableWindow']) {
        expect(sheets(read(`addon/content/${file}.xhtml`))).toEqual(order);
    }
    container.id = 'beaver-pane-preferences';
    container.className = 'beaver-root';
    for (const name of order) {
        const sheet = document.createElement('style');
        sheet.textContent = read(name === 'beaver.css' ? `addon/content/styles/${name}` : `packages/agent-ui/src/theme/${name}`);
        container.appendChild(sheet);
    }
    const button = container.appendChild(document.createElement('button'));
    button.className = 'variant-ghost-secondary display-flex text-base';
    expect(getComputedStyle(button).display).toBe('inline-flex');
    expect(getComputedStyle(button).fontSize).toBe('0.9rem');
    button.className = 'variant-surface-light import-row-pdf';
    expect(getComputedStyle(button).gap).toBe('6px');
});

it('keeps the same two tray items and sizing when the action tooltip appears', () => {
    container.className = 'beaver-root';
    render(h(HomeActionsTray, { showActions: true }));
    container.appendChild(document.createElement('style')).textContent = readFileSync('addon/content/styles/beaver.css', 'utf8');
    const tray = container.querySelector('.home-actions-tray')!;
    const button = tray.querySelector('button:not(.project-picker)')!;
    const slot = tray.lastElementChild!;
    const checkLayout = () => {
        expect(tray.children).toHaveLength(2);
        expect(tray.lastElementChild).toBe(slot);
        expect(slot.contains(button)).toBe(true);
        const style = getComputedStyle(slot);
        expect(style.display).toBe('grid');
        expect(style.gridTemplateColumns).toBe('minmax(0, 1fr)');
        expect(parseFloat(style.minWidth)).toBe(0);
        expect(style.maxWidth).toContain('18rem');
        expect(style.marginTop).toBe('-3px');
        expect(style.marginBottom).toBe('-3px');
        expect(parseFloat(getComputedStyle(button).minWidth)).toBe(0);
        expect(getComputedStyle(button).maxWidth).toBe('100%');
    };
    checkLayout();
    act(() => { button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    expect(tray.querySelector('[role="tooltip"]')).not.toBeNull();
    checkLayout();
    act(() => { button.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); });
    expect(tray.querySelector('[role="tooltip"]')).toBeNull();
    checkLayout();
});

it('opens the picker without submitting and switches Send to Stop without host controls', () => {
    const submit = vi.fn(e => e.preventDefault());
    const add = vi.fn();
    const send = vi.fn();
    const stop = vi.fn();
    const controls = (running: boolean) => h('form', { onSubmit: submit }, h(ComposerControls, {
        leading: h(AddSourcesButton, { expanded: false, onClick: add }),
        children: running ? h(StopButton, { onClick: stop }) : h(SendButton, { disabled: true, onClick: send }),
    }));
    render(controls(false));
    click('.composer-add-sources');
    click('.composer-send');
    expect(add).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    render(controls(true));
    expect(container.querySelectorAll('.composer-send')).toHaveLength(1);
    click('.composer-send-stop');
    expect(stop).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
});

it('allows removal without revealing the paper, and renders a saved quote without navigation', () => {
    const onRemove = vi.fn();
    const onClick = vi.fn();
    render(h(PaperChip, { label: 'A paper', action: { label: 'Open', icon: () => null, onClick }, remove: { onRemove } }));
    const remove = container.querySelector('.source-remove')!;
    expect(remove.querySelector('svg')).not.toBeNull();
    act(() => { remove.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 2 })); });
    expect(onRemove).not.toHaveBeenCalled();
    click('.source-remove');
    expect(onRemove).toHaveBeenCalledOnce();
    expect(onClick).not.toHaveBeenCalled();
    click('button');
    expect(onClick).toHaveBeenCalledOnce();
    setHost({ components: { chipRemoveIcon: () => h('span', { className: 'icon-x-8' }) } as any });
    render(h(QuoteChip, { source: 'Selection', text: 'A saved passage', remove: { onRemove } }));
    expect(container.querySelector('.source-remove .icon-x-8')).not.toBeNull();
    render(h(QuoteChip, { source: 'Selection', text: 'A saved passage' }));
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Quote, A saved passage, Selection');
    expect(container.querySelector('.source-remove')).toBeNull();
});

it('keeps a missing command readable and lets only editable pills intercept a message click', () => {
    const edit = vi.fn();
    const bubble = vi.fn();
    const actions = [{ command: 'review', action_id: 'a', title: 'Review', prompt: 'Check the passage.' }];
    const pills = (available: boolean) => h('div', { onClick: bubble },
        renderContentWithSlashPills('/review this', actions, 'this', () => available));
    render(pills(true));
    click('.beaver-slash-command');
    setHost({ navigation: { openActionSettings: edit } as any });
    render(pills(false));
    click('.beaver-slash-command-missing');
    expect(container.querySelector('mark')?.textContent).toBe('this');
    expect(edit).not.toHaveBeenCalled();
    render(pills(true));
    click('.beaver-slash-command-clickable');
    expect(edit).toHaveBeenCalledWith('a');
    expect(bubble).toHaveBeenCalledTimes(2);
});

it('distinguishes inert shortcuts from clickable remedies and keeps Customize when empty', () => {
    const remedy = vi.fn();
    const customize = vi.fn();
    render(h(HomeActionButtons, { actions: [
        { id: 'a', title: 'Review', unavailable: 'Select text' },
        { id: 'b', title: 'Search', unavailable: 'Change model', onClick: remedy },
    ] }));
    const inert = container.querySelector('[aria-disabled=true]')!;
    expect(document.getElementById(inert.getAttribute('aria-describedby')!)?.textContent).toBe('Select text');
    click('[aria-disabled=true]');
    expect(remedy).not.toHaveBeenCalled();
    click('[data-unavailable]:not([aria-disabled])');
    expect(remedy).toHaveBeenCalledWith(container.ownerDocument.defaultView);
    render(h(HomeActionButtons, { actions: [], onCustomize: customize }));
    click('.home-launcher-customize');
    expect(customize).toHaveBeenCalledOnce();
});

it('labels settings controls and leaves links independent of row clicks', () => {
    const onClick = vi.fn();
    render(h(SettingsRow, { title: 'Format', description: h('a', {}, 'Help'), control: h('select'), onClick }));
    const label = container.querySelector('select')!.getAttribute('aria-labelledby')!;
    expect(document.getElementById(label)?.textContent).toBe('Format');
    click('a');
    expect(onClick).not.toHaveBeenCalled();
    click('[id]');
    expect(onClick).toHaveBeenCalledOnce();
});
