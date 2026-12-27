import { afterEach, expect, it, vi } from 'vitest';

const KEY = 'ZOTERO_PLUGIN_KILL_COMMAND';
const saved = process.env[KEY];
afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
});

// The scaffold's default ends every Zotero process on the machine, the user's
// own library included, when the dev server stops.
it('stops only the Zotero that runs on this checkout\'s profile', async () => {
    delete process.env[KEY];
    vi.resetModules();
    await import('../../../zotero-plugin.config');
    expect(process.env[KEY]).toContain('-profile $ZOTERO_PLUGIN_PROFILE_PATH');
    expect(process.env[KEY]).not.toMatch(/kill -9|killall/);
});
