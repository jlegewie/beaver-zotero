import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { beforeEach, expect, it, vi } from 'vitest';
import { BeaverUIFactory } from '../../../src/ui/ui';

vi.mock('../../../src/utils/prefs', () => ({ getPref: vi.fn() }));
vi.mock('../../../src/utils/locale', () => ({ getString: vi.fn(), getLocaleID: vi.fn() }));
vi.mock('../../../src/utils/keyboardManager', () => ({ KeyboardManager: vi.fn() }));

function main() {
    return {
        closed: false,
        __beaverRuntime: { status: "ready" },
        ZoteroPane: {},
        Zotero_Tabs: {},
        openDialog: vi.fn(),
        BeaverReact: {
        renderWindowSidebar: vi.fn(), renderPreferencesWindow: vi.fn(), unmountFromElement: vi.fn(),
    },
    } as any;
}
let a: any, b: any;
beforeEach(() => {
    vi.restoreAllMocks();
    a = main(); b = main();
    vi.stubGlobal('Zotero', { getMainWindow: vi.fn(() => b), debug: vi.fn() });
    vi.spyOn(BeaverUIFactory, 'findBeaverWindow').mockReturnValue(undefined);
    vi.spyOn(BeaverUIFactory, 'findPreferencesWindow').mockReturnValue(undefined);
});

it.each(['preferences'])(
    'pins the %s owner at creation and closes it with that owner',
    kind => {
    const borrowed: any = { closed: false, close: vi.fn() };
    a.openDialog.mockReturnValue(borrowed);
    if (kind === 'chat') BeaverUIFactory.openBeaverWindow(a);
    else BeaverUIFactory.openPreferencesWindow('actions', '', 'action', a);
    expect(a.openDialog).toHaveBeenCalledOnce();
    expect(b.openDialog).not.toHaveBeenCalled();
    const args = a.openDialog.mock.calls[0][3];
    expect(args.ownerWindowRef.deref()).toBe(a);
    expect(borrowed.__beaverOwnerWindowRef.deref()).toBe(a);
    vi.mocked(kind === 'chat' ? BeaverUIFactory.findBeaverWindow : BeaverUIFactory.findPreferencesWindow).mockReturnValue(borrowed);
    BeaverUIFactory.closeWindowsRenderedBy(b);
    expect(borrowed.close).not.toHaveBeenCalled();
    BeaverUIFactory.closeWindowsRenderedBy(a);
    expect(borrowed.close).toHaveBeenCalledOnce();
},
);

it.each(['chat', 'preferences'])('focusing an existing %s retains its original renderer', kind => {
    const borrowed: any = { closed: false, focus: vi.fn(), __beaverOwnerWindowRef: new WeakRef(a) };
    vi.mocked(kind === 'chat' ? BeaverUIFactory.findBeaverWindow : BeaverUIFactory.findPreferencesWindow).mockReturnValue(borrowed);
    if (kind === 'chat') BeaverUIFactory.openBeaverWindow(b);
    else BeaverUIFactory.openPreferencesWindow('billing', undefined, undefined, b);
    expect(borrowed.focus).toHaveBeenCalledOnce();
    expect(borrowed.__beaverOwnerWindowRef.deref()).toBe(a);
    expect(b.openDialog).not.toHaveBeenCalled();
});

for (const name of ["beaverPreferences"]) {
    function chromePage(
        ownerRef?: WeakRef<any>,
        opener = a,
        initialization = Promise.resolve(),
    ) {
        const container = {};
        const registerRoot = vi.fn();
        const win: any = {
            closed: false,
            opener,
            arguments: [{ ownerWindowRef: ownerRef }],
            addEventListener: vi.fn(),
        };
        win.close = vi.fn(() => {
            win.closed = true;
        });
        const context: any = {
            window: win,
            document: { getElementById: () => container },
            WeakRef,
            ChromeUtils: {
                importESModule: () => ({
                    Zotero: {
                        ...Zotero,
                        initializationPromise: initialization,
                        uiReadyPromise: Promise.resolve(),
                        UIProperties: { registerRoot },
                    },
                }),
            },
        };
        runInNewContext(
            readFileSync(`addon/content/${name}.js`, "utf8"),
            context,
        );
        return { win, context, container, registerRoot };
    }
    it(`${name} renders and unmounts from its explicit owner despite foreign focus and opener`, async () => {
        const { win, context, container, registerRoot } = chromePage(new WeakRef(a), b);
        await context.onLoad();
        // Zotero applies its font size and density to the element React renders into.
        expect(registerRoot).toHaveBeenCalledWith(container);
        expect(win.__beaverOwnerWindowRef.deref()).toBe(a);
        const render =
            name === "beaverWindow"
                ? "renderWindowSidebar"
                : "renderPreferencesWindow";
        expect(a.BeaverReact[render]).toHaveBeenCalled();
        expect(b.BeaverReact[render]).not.toHaveBeenCalled();
        context.onUnload();
        expect(a.BeaverReact.unmountFromElement).toHaveBeenCalledWith(
            container,
        );
        expect(Zotero.getMainWindow).not.toHaveBeenCalled();
    });
    it(`${name} accepts a validated opener when no owner argument is supplied`, async () => {
        const { win, context } = chromePage();
        await context.onLoad();
        expect(win.__beaverOwnerWindowRef.deref()).toBe(a);
    });
    it.each(["owner", "surface"])(
        `${name} does not mount after its %s closes during initialization`,
        async (kind) => {
            let ready!: () => void;
            const { win, context } = chromePage(
                new WeakRef(a),
                a,
                new Promise<void>((resolve) => {
                    ready = resolve;
                }),
            );
            const loading = context.onLoad();
            expect(win.__beaverOwnerWindowRef.deref()).toBe(a);
            if (kind === "owner") a.closed = true;
            else win.close();
            ready();
            await loading;
            expect(a.BeaverReact.renderWindowSidebar).not.toHaveBeenCalled();
            expect(
                a.BeaverReact.renderPreferencesWindow,
            ).not.toHaveBeenCalled();
            expect(win.closed).toBe(true);
        },
    );
    it(`${name} never falls back from a closed explicit owner to a live opener`, async () => {
        a.closed = true;
        const { win, context } = chromePage(new WeakRef(a), b);
        await context.onLoad();
        expect(win.closed).toBe(true);
        expect(b.BeaverReact.renderWindowSidebar).not.toHaveBeenCalled();
        expect(b.BeaverReact.renderPreferencesWindow).not.toHaveBeenCalled();
    });
}

it("opens an independent standalone without borrowing its initiating renderer", () => {
    const standalone = { closed: false, close: vi.fn() } as any;
    const openWindow = vi.fn(() => standalone);
    vi.stubGlobal("Services", { ww: { openWindow } });
    BeaverUIFactory.openBeaverWindow(a);
    expect(openWindow).toHaveBeenCalledWith(
        a,
        "chrome://beaver/content/beaverWindow.xhtml",
        "beaver-separate-window",
        expect.any(String),
        null,
    );
    expect(standalone.__beaverOwnerWindowRef).toBeUndefined();
    vi.mocked(BeaverUIFactory.findBeaverWindow).mockReturnValue(standalone);
    BeaverUIFactory.closeWindowsRenderedBy(a, true);
    expect(standalone.close).not.toHaveBeenCalled();
});

it("boots the standalone through instance hooks without reading its opener", async () => {
    const loaded = vi.fn(),
        unloaded = vi.fn();
    const listeners: Record<string, (...args: any[]) => any> = {};
    const win = {
        closed: false,
        addEventListener: (name: string, fn: (...args: any[]) => any) => {
            listeners[name] = fn;
        },
    };
    const context = {
        window: win,
        document: { getElementById: () => ({ addEventListener: vi.fn() }) },
        Services: { scriptloader: { loadSubScript: vi.fn() } },
        ChromeUtils: {
            importESModule: () => ({
                Zotero: {
                    initializationPromise: Promise.resolve(),
                    UIProperties: { registerRoot: vi.fn() },
                    Beaver: {
                        data: { alive: true },
                        hooks: {
                            onStandaloneWindowLoad: loaded,
                            onStandaloneWindowUnload: unloaded,
                        },
                    },
                },
            }),
        },
    };
    runInNewContext(
        readFileSync("addon/content/beaverWindow.js", "utf8"),
        context,
    );
    await listeners.load();
    expect(loaded).toHaveBeenCalledWith(win);
    listeners.unload();
    expect(unloaded).toHaveBeenCalledWith(win);
});

it("wires the standalone window's menu commands with listeners, not inline handlers", async () => {
    const xhtml = readFileSync("addon/content/beaverWindow.xhtml", "utf8");
    expect(xhtml).not.toMatch(/\son[a-z]+=/);

    const commands: Record<string, () => void> = {};
    const listeners: Record<string, (...args: any[]) => any> = {};
    const handleWindowMenuCommand = vi.fn().mockResolvedValue(undefined);
    const win = {
        closed: false,
        close: vi.fn(),
        minimize: vi.fn(),
        BeaverReact: { handleWindowMenuCommand },
        addEventListener: (name: string, fn: (...args: any[]) => any) => {
            listeners[name] = fn;
        },
    };
    const context = {
        window: win,
        document: {
            getElementById: (id: string) => ({
                addEventListener: (name: string, fn: () => void) => {
                    if (name === "command") commands[id] = fn;
                },
            }),
        },
        Services: { scriptloader: { loadSubScript: vi.fn() } },
        ChromeUtils: {
            importESModule: () => ({
                Zotero: {
                    initializationPromise: Promise.resolve(),
                    UIProperties: { registerRoot: vi.fn() },
                    Beaver: { data: { alive: false }, hooks: {} },
                },
            }),
        },
    };
    runInNewContext(readFileSync("addon/content/beaverWindow.js", "utf8"), context);
    await listeners.load();

    expect(Object.keys(commands).sort()).toEqual(
        ["cmd_beaverNewChat", "cmd_beaverSettings", "cmd_close", "minimizeWindow", "zoomWindow"],
    );
    commands.cmd_beaverNewChat();
    commands.cmd_beaverSettings();
    expect(handleWindowMenuCommand.mock.calls).toEqual([["new-chat"], ["settings"]]);
    commands.cmd_close();
    expect(win.close).toHaveBeenCalled();
    commands.minimizeWindow();
    expect(win.minimize).toHaveBeenCalled();
    // zoomWindow() exists only once macWindowMenu.js has loaded.
    expect(() => commands.zoomWindow()).not.toThrow();
});

it('pins a newly opened window before the window mediator can enumerate it', async () => {
    vi.mocked(BeaverUIFactory.findBeaverWindow).mockRestore();
    const standalone = { closed: false, focus: vi.fn(), __beaverRuntime: { id: 'standalone', status: 'ready' } } as any;
    const dispatchWindowCommand = vi.fn().mockResolvedValue({ ok: true });
    (Zotero as any).Beaver = { runtime: { dispatchWindowCommand } };
    const openWindow = vi.fn(() => standalone);
    vi.stubGlobal('Services', {
        ww: { openWindow },
        wm: { getEnumerator: () => ({ hasMoreElements: () => false }) },
    });
    await Promise.all([
        BeaverUIFactory.commandBeaverWindow('inspect-runtime'),
        BeaverUIFactory.commandBeaverWindow('inspect-runtime'),
    ]);
    expect(openWindow).toHaveBeenCalledOnce();
    expect(dispatchWindowCommand).toHaveBeenCalledWith('inspect-runtime', { windowId: 'standalone' });
});
