import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

describe('MuPDF worker bundle', () => {
    let source: string;
    beforeAll(async () => {
        const result = await build({
            entryPoints: ['src/beaver-extract/worker/index.ts'],
            bundle: true,
            format: 'esm',
            target: 'firefox115',
            external: ['chrome://*'],
            define: { 'process.env.NODE_ENV': '"development"', 'process.env.BUILD_ENV': '""' },
            write: false,
        });
        source = result.outputFiles[0].text;
    });

    it('does not pull in the main-thread wrapper, preferences or renderer', () => {
        for (const symbol of ['MuPDFService', 'getPref', 'Zotero.Prefs', 'useHttpEndpoints', 'react/store']) {
            expect(source.includes(symbol), `Worker bundle contains ${symbol}`).toBe(false);
        }
    });

    it('receives Beaver URLs at runtime', () => {
        expect(source).not.toContain('chrome://beaver/');
    });
});
