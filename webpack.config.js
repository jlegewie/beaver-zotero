import path from 'path';
import { fileURLToPath } from 'url';
import webpack from 'webpack';
import { buildSync } from 'esbuild';
import { createHash } from 'node:crypto';
import { loadBuildEnvironment } from './build-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// React DOM installs a document listener and a scheduler MessagePort for the
// lifetime of the window. Keep those in a standalone closure, with no path
// back to webpack's Beaver modules. Reuse it only for identical React builds.
const reactModules = ['react', 'react-dom', 'react-dom/client'];
function reactRuntime(mode) {
    const imports = reactModules.map(name => `"${name}": require("${name}")`);
    const { outputFiles } = buildSync({
        stdin: { contents: `window.__beaverReactRuntime = { ${imports.join(',')} };`, resolveDir: __dirname },
        bundle: true,
        write: false,
        format: 'iife',
        define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
        minify: mode === 'production',
        target: 'firefox115',
    });
    const code = outputFiles[0].text;
    const hash = createHash('sha256').update(code).digest('hex');
    return `if (window.__beaverReactRuntime?.hash !== "${hash}") {
        ${code}
        window.__beaverReactRuntime.hash = "${hash}";
    }`;
}

export default (env, argv) => {
    const { mode, buildEnv, definitions } = loadBuildEnvironment({ mode: argv.mode });

    const filename = 'reactBundle.js';
    return {
        mode,
        target: 'web',
        externalsType: 'window',
        externals: Object.fromEntries(reactModules.map(name => [name, ['__beaverReactRuntime', name]])),
        entry: './react/index.tsx',
        devtool: mode === 'development' ? 'inline-source-map' : false,
        output: {
            path: path.resolve(__dirname, 'addon', 'content'),
            filename,
            // The plugin runs the bundle as a compiled script, not from a
            // script tag (`src/ui/rendererBundle.ts`), so webpack cannot work
            // out where its lazily loaded chunks live.
            publicPath: 'chrome://beaver/content/',
            library: 'BeaverReact',
            libraryTarget: 'umd',
            globalObject: 'this',
            umdNamedDefine: true
        },
        module: {
            rules: [
            {
                test: /\.(js|jsx|ts|tsx)$/,
                exclude: /node_modules/,
                use: {
                    loader: 'babel-loader',
                    options: {
                        presets: [
                            // Zotero 7 runs on Firefox 115, as the esbuild bundle targets.
                            ['@babel/preset-env', { targets: { firefox: '115' } }],
                            '@babel/preset-react',
                            '@babel/preset-typescript'
                        ]
                    }
                }
            }
            ]
        },
        resolve: {
            extensions: ['.js', '.jsx', '.ts', '.tsx'],
            alias: {
                '@beaver/agent-core': path.resolve(__dirname, 'packages', 'agent-core', 'src'),
                '@beaver/agent-ui': path.resolve(__dirname, 'packages', 'agent-ui', 'src'),
                '@beaver/agent-export': path.resolve(__dirname, 'packages', 'agent-export', 'src'),
                // The package's `browser` build decodes `&rsquo;` and other
                // named entities by assigning them to `innerHTML`. Zotero's
                // windows are XHTML documents, whose XML parser throws on any
                // entity but the five XML built-ins, so Markdown containing
                // `&nbsp;` would throw during render. The default build looks
                // entities up in a table instead.
                'decode-named-character-reference$': path.resolve(
                    __dirname, 'node_modules', 'decode-named-character-reference', 'index.js'
                )
            },
        },
        plugins: [
            new webpack.DefinePlugin({
                'process.env.NODE_ENV': JSON.stringify(mode),
                'process.env.BUILD_ENV': JSON.stringify(buildEnv),
                ...definitions
            }),
            compiler => {
                const prelude = reactRuntime(mode);
                compiler.hooks.thisCompilation.tap('BeaverReactRuntime', compilation => {
                    compilation.hooks.processAssets.tap({
                        name: 'BeaverReactRuntime',
                        stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONS,
                    }, () => {
                        compilation.updateAsset(filename, source =>
                            new webpack.sources.ConcatSource(prelude, '\n', source));
                    });
                });
            },
        ]
    };
};
