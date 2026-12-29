// From the repo root on macOS, run node tests/scripts/citation-styles/run.mjs styles.zip
// with https://codeload.github.com/citation-style-language/styles/zip/9944257b253caac773421f348751a62c88f87459
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import JSZip from 'jszip';

const archive = await JSZip.loadAsync(readFileSync(process.argv[2]));
const names = `apa ieee chicago-notes-bibliography chicago-author-date chicago-shortened-notes-bibliography
chicago-notes-bibliography-subsequent-ibid modern-language-association american-sociological-association
american-political-science-association american-medical-association nlm-citation-sequence-brackets
nlm-citation-sequence-superscript nature science cell american-chemical-society harvard-cite-them-right
elsevier-harvard springer-basic-author-date turabian-notes-bibliography mhra-notes oscola apa-6th-edition
chicago-notes-bibliography-17th-edition chicago-author-date-17th-edition din-1505-2-alphanumeric
american-sociological-review chicago-notes-bibliography-subsequent-author-title-17th-edition`.split(/\s+/);

const template = join(homedir(), 'Library/Group Containers/UBF8T346G9.Office/User Content.localized/Startup.localized/Word/Zotero.dotm');
const before = existsSync(template) ? readFileSync(template) : Buffer.alloc(0);
const root = mkdtempSync(join(realpathSync(tmpdir()), 'citation-styles-'));
const profile = join(root, 'profile'), data = join(root, 'data'), output = join(root, 'result.json');
const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
socket.close();
if (port === 23119) throw Error('Refusing the default port');
const prefs = {
    'extensions.update.enabled': false, 'extensions.autoDisableScopes': 0, 'extensions.enabledScopes': 15,
    'extensions.zotero.firstRun2': false, 'extensions.zotero.firstRun.skipFirefoxProfileAccessCheck': true,
    'extensions.zotero.httpServer.port': port, 'extensions.zotero.sync.autoSync': false,
    'extensions.zotero.sync.reminder.setUp.enabled': false, 'extensions.zotero.automaticScraperUpdates': false,
    'extensions.zotero.useDataDir': true, 'extensions.zotero.dataDir': data,
    'extensions.zoteroMacWordIntegration.skipInstallation': true,
    'extensions.zotero.integration.upgradeTemplateDelayedOn': Math.floor(Date.now() / 1000),
    'app.update.enabled': false, 'app.update.auto': false,
};
async function setup() {
    mkdirSync(join(profile, 'extensions'), { recursive: true });
    mkdirSync(join(data, 'styles'), { recursive: true });
    writeFileSync(join(profile, 'prefs.js'), Object.entries(prefs).map(([k,v]) =>
        `user_pref("${k}", ${JSON.stringify(v)});\n`).join(''));
    for (const name of names) {
        const file = archive.file(new RegExp(`^[^/]+/(dependent/)?${name}\\.csl$`))[0];
        if (!file) throw Error('Missing style ' + name);
        writeFileSync(join(data, 'styles', name + '.csl'), await file.async('string'));
    }
    const custom = {
        'comparison-local': '<text variable="title" font-weight="bold"/><text variable="URL"/><text variable="DOI"/>',
        'comparison-small-caps': '<text variable="title" font-variant="small-caps"/><text variable="locator" prefix=", "/>',
        'comparison-private': '<text variable="note"/>',
        'comparison-label': '<text variable="citation-label" prefix="[" suffix="]"/>',
    };
    for (const [name, render] of Object.entries(custom)) {
        writeFileSync(join(data, 'styles', name + '.csl'), `<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text">
            <info><title>${name}</title><id>http://www.zotero.org/styles/${name}</id><updated>2020-01-01T00:00:00Z</updated></info>
            <citation><layout delimiter="; ">${render}</layout></citation></style>`);
    }
    const dependent = (name, parent, language) => {
        writeFileSync(join(data, 'styles', name + '.csl'), `<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" default-locale="${language}">
            <info><title>${name}</title><id>http://www.zotero.org/styles/${name}</id>
            <link href="http://www.zotero.org/styles/${parent}" rel="independent-parent"/>
            <updated>2020-01-01T00:00:00Z</updated></info></style>`);
    };
    dependent('comparison-dependent', 'mhra-notes', 'fr-FR');
    dependent('comparison-no-parent', 'comparison-missing', 'de-DE');
    names.push('comparison-local', 'comparison-label', 'comparison-dependent', 'comparison-small-caps');
    const xpi = new JSZip(), id = 'citation-comparison@example.invalid';
    xpi.file('manifest.json', JSON.stringify({ manifest_version: 2, name: 'Citation comparison', version: '1',
        applications: { zotero: { id, update_url: 'https://example.invalid/update.json', strict_min_version: '11.0-beta.1', strict_max_version: '11.0.*' } } }));
    const bundle = await build({
        entryPoints: ['tests/scripts/citation-styles/compare.js'], bundle: true, format: 'iife',
        globalName: 'comparison', write: false, tsconfig: 'tsconfig.json',
        plugins: [{ name: 'offline', setup(b) {
            b.onResolve({ filter: /^(\.\/utils|.*\/utils\/prefs)$/ }, args =>
                /handlePrepareCitationRequest|CitationService/.test(args.importer) ? { path: args.path, namespace: 'offline' } : null);
            b.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({ contents:
                'export const getPref = () => true, getLibraryRevocations = () => 0, isLibrarySearchable = () => false;' }));
        } }],
    });
    xpi.file('bootstrap.js', bundle.outputFiles[0].text + `
        function install() {}
        function uninstall() {}
        function shutdown() {}
        async function startup() {
            await Zotero.initializationPromise;
            let results;
            try {
                results = await comparison.run(${JSON.stringify({ profile, data, port, names })});
            } catch { results = { failed: 'setup' }; }
            await Zotero.File.putContentsAsync(${JSON.stringify(output)}, JSON.stringify(results));
        }`);
    writeFileSync(join(profile, 'extensions', id + '.xpi'), await xpi.generateAsync({ type: 'nodebuffer' }));
}

let child;
try {
    await setup();
    child = spawn('/Applications/Zotero.app/Contents/MacOS/zotero',
        ['-profile', profile, '-no-remote', '-datadir', data], { stdio: 'ignore' });
    for (let i = 0; i < 600 && !existsSync(output) && child.exitCode === null && !child.signalCode; i++) await delay(500);
    if (!existsSync(output)) throw Error('Zotero comparison did not finish');
    const result = JSON.parse(readFileSync(output));
    console.log(JSON.stringify({ port, ...result }));
    if (result.failed || !result.rows?.length) process.exitCode = 1;
} finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
        const exit = once(child, 'exit');
        child.kill('SIGTERM');
        await exit;
    }
    rmSync(root, { recursive: true, force: true });
    const after = existsSync(template) ? readFileSync(template) : Buffer.alloc(0);
    if (!after.equals(before)) {
        console.error('Template changed');
        process.exitCode = 1;
    }
}
