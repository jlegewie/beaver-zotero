import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const agentCoreSrc = fileURLToPath(new URL('./packages/agent-core/src', import.meta.url));
const agentUiSrc = fileURLToPath(new URL('./packages/agent-ui/src', import.meta.url));
const agentExportSrc = fileURLToPath(new URL('./packages/agent-export/src', import.meta.url));

export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        include: ['tests/live/**/*.live.test.ts'],
        // Scope fixtures share a single Zotero instance across files.
        globalSetup: ['tests/helpers/liveGlobalSetup.ts'],
        setupFiles: ['tests/helpers/liveSetupFile.ts'],
        testTimeout: 15000,
        sequence: {
            concurrent: false,
        },
        // Live tests share one Zotero instance and mutate global state
        // (document cache, MuPDF worker). Running files in parallel races
        // those endpoints, so execute every file sequentially.
        fileParallelism: false,
    },
    resolve: {
        alias: {
            '@beaver/agent-core': agentCoreSrc,
            '@beaver/agent-ui': agentUiSrc,
            '@beaver/agent-export': agentExportSrc,
        },
    },
});
