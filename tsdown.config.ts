/**
 * Standalone tsdown build for @dickpy/dsh-imagegen.
 *
 * Replicates the dsh client-bundle contract (packages/client/tsdown.client.ts
 * preset) so the package builds without depending on the dsh monorepo:
 *
 *  - Node half  -> lib/index.js (ESM, externals stay bare)
 *  - Client half -> lib/client.js (CJS browser bundle that registers itself
 *    via `window.__ModuleLoader__.load({ id, factory })`, resolving platform
 *    modules through the injected require and inlining everything else; CSS
 *    Modules are compiled by lightningcss and injected as <style> tags).
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve as resolvePath } from 'node:path'
import type { UserConfig } from 'tsdown'
import { transform } from 'lightningcss'

/** Plugin id (package name) stamped into the __ModuleLoader__.load handoff. */
const ID = '@dickpy/dsh-imagegen'

/**
 * The module specifiers the web shell shares into the frozen module table
 * (mirror of @deepseek-ai/dsh-client-web PLATFORM_MODULES) plus the store
 * store exemption. Anything else is inlined by the bundle.
 */
const CLIENT_EXTERNALS: readonly string[] = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-web-react',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-schema-form',
  '@deepseek-ai/dsh-client-store',
]

/** Virtual-id wrapper keeping module CSS away from tsdown's own css pipeline. */
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/** Node half: plain ESM library, host-shared packages stay bare (module
 *  identity must be the host runtime's own copies — bundling them would
 *  duplicate cordis Services and the settings seam). */
const nodeConfig: UserConfig = {
  name: ID,
  // `locale-tables` is a second entry so the host-side copy resolver can be
  // exercised (and reused) without creating a cycle back through index.
  entry: { index: 'src/index.ts', 'locale-tables': 'src/locale-tables.ts' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: true,
  outputOptions: {
    entryFileNames: '[name].js',
  },
  deps: {
    neverBundle: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-settings',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-attachment',
      '@deepseek-ai/dsh-credentials',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-llm/message',
      '@deepseek-ai/schemastery',
    ],
  },
}

/** Browser half: the __ModuleLoader__ registration bundle. */
const clientConfig: UserConfig = {
  name: `${ID}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  dts: false,
  sourcemap: true,
  loader: { '.webp': 'dataurl' },
  clean: false,
  deps: {
    // Platform modules resolve from the injected require (loader module
    // table); everything else is inlined by the bundle. lucide-react must be
    // forced in: `dependencies` default to external, which a browser bundle
    // cannot resolve at runtime.
    neverBundle: [...CLIENT_EXTERNALS],
    alwaysBundle: ['lucide-react'],
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  },
  plugins: [{
    name: 'dsh-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? sourceAssetPath(source, importer) : source
      return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId,
        code: source,
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const classMap: Record<string, string> = {}
      for (const [local, exp] of Object.entries(cssExports ?? {})) classMap[local] = exp.name
      return [
        `const css = ${JSON.stringify(code.toString())};`,
        `const tagId = ${JSON.stringify(`${ID}/${basename(fileId)}`)};`,
        "if (typeof document !== 'undefined') {",
        '  const existing = document.querySelector(\"style[data-plugin-css=\" + JSON.stringify(tagId) + \"]\");',
        "  const tag = existing ?? document.createElement('style');",
        `  tag.dataset.plugin = ${JSON.stringify(ID)};`,
        '  tag.dataset.pluginCss = tagId;',
        '  if (tag.textContent !== css) tag.textContent = css;',
        '  if (!existing) document.head.appendChild(tag);',
        '}',
        `export default ${JSON.stringify(classMap)};`,
      ].join('\n')
    },
  }],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

/** Resolve an emitted JS asset import against its source-tree counterpart. */
function sourceAssetPath(source: string, importer: string): string {
  const emitted = resolvePath(dirname(importer), source)
  if (existsSync(emitted)) return emitted
  const marker = `${process.platform === 'win32' ? '\\' : '/'}lib${process.platform === 'win32' ? '\\' : '/'}types${process.platform === 'win32' ? '\\' : '/'}`
  const boundary = emitted.indexOf(marker)
  if (boundary < 0) return emitted
  return resolvePath(emitted.slice(0, boundary), 'src', emitted.slice(boundary + marker.length))
}

export default [nodeConfig, clientConfig]
