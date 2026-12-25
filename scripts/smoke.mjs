/**
 * Standalone smoke test for the built @dickpy/dsh-imagegen artifacts:
 *
 *  A. host half loads and exposes the plugin contract
 *  B. generate engine works against a mock OpenAI-compatible upstream
 *     (text mode with b64_json, edit mode with multipart + url result)
 *  C. route handlers (settings bridge + generate) work over real HTTP
 *  D. client bundle registers via window.__ModuleLoader__ and the factory
 *     exposes apply/inject with the right shape
 *
 * Run: node scripts/smoke.mjs   (from the package root)
 */
import { createServer, request as httpRequest } from 'node:http'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { promises as fsPromises, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('../', import.meta.url)
const results = []
const packageJson = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))

/**
 * Redirect the plugin's data root into a throwaway directory BEFORE the host
 * half is imported. The canvas, history and gallery stores resolve their paths
 * from DSH_HOME at module load, so without this the smoke run would create
 * canvases inside the developer's real ~/.dsh/dsh-imagegen.
 */
const smokeHome = mkdtempSync(join(tmpdir(), 'dsh-imagegen-smoke-home-'))
process.env.DSH_HOME = smokeHome
process.on('exit', () => {
  try { rmSync(smokeHome, { recursive: true, force: true }) } catch { /* best effort */ }
})

/** Run one check; async-aware and sequential so nothing races the servers. */
async function check(name, fn) {
  try {
    await fn()
    results.push(`PASS  ${name}`)
  } catch (error) {
    results.push(`FAIL  ${name}: ${error.message}`)
    process.exitCode = 1
  }
}

/** Wait for React/jsdom state to settle without relying on a fixed delay. */
async function waitForSelector(root, selector, timeout = 1200) {
  const deadline = Date.now() + timeout
  while (root.querySelector(selector) === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(root.querySelector(selector) !== null, `selector did not render: ${selector}`)
}

/** Wait for async fixture data to reach the rendered list, not just its host. */
async function waitForSelectorCount(root, selector, count, timeout = 1200) {
  const deadline = Date.now() + timeout
  while (root.querySelectorAll(selector).length < count && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(root.querySelectorAll(selector).length >= count, `expected ${count} matches: ${selector}`)
}

/** Wait until a synchronous predicate becomes true. */
async function waitUntil(predicate, timeout = 1200) {
  const deadline = Date.now() + timeout
  while (!predicate() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return predicate()
}

// ---------------------------------------------------------------- A. host half
const host = await import(new URL('lib/index.js', root).href)
const hostLocale = await import(new URL('lib/locale-tables.js', root).href)
// The host half renders skill copy through the same dictionaries the browser
// bundle ships; wire that resolver here so the copy assertions see real text.
host.setSkillTranslate((key, params, language) => hostLocale.interpolate(key, params, hostLocale.imageGenLanguageOf(language)))
host.setSkillLanguage(() => 'zh')

await check('A1 host exports the plugin contract', () => {
  assert.equal(typeof host.apply, 'function')
  assert.equal(host.name, 'imagegen')
  assert.deepEqual(host.inject, ['webServer', 'systemPrompt', 'commands'])
  assert.equal(typeof host.Config, 'function')
  assert.equal(typeof host.ImageGenSettingsNamespace, 'string') // branded at runtime as string
  assert.equal(typeof host.makeRoutes, 'function')
  assert.equal(typeof host.SubscriptionManager, 'function')
  assert.equal(host.subscriptionOauthRef('codex'), 'DSH_IMAGEGEN_CODEX_OAUTH_1')
  assert.equal(host.subscriptionOauthRef('openrouter'), 'DSH_IMAGEGEN_OPENROUTER_OAUTH_1')
  assert.equal(typeof host.generateImage, 'function')
})
await check('A1b Git dependency prepare hook builds distributable artifacts', () => {
  assert.equal(packageJson.scripts.prepare, 'tsdown')
})
await check('A2 Config schema validates + marks apiKey secret', () => {
  const resolvedRefs = host.Config({ apiUrl: 'https://x/v1', apiKey: 'sk-1' })
  const resolved = Object.fromEntries(Object.entries(resolvedRefs).map(([key, value]) => [
    key,
    value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value,
  ]))
  assert.equal(resolved.apiKey, 'sk-1')
  assert.equal(resolved.enabled, true)
  assert.equal(resolved.allowAgentImageGeneration, true)
  assert.equal(resolved.defaultModel, '')
  assert.deepEqual(resolved.imageModels, [])
  // Config is the schemastery schema itself: the secret role lives on the
  // schema node, which the settings seam's redactor walks.
  assert.equal(host.Config.dict?.apiKey?.meta?.role, 'secret')
  assert.equal(host.Config.dict?.apiKey?.meta?.volatile, true, 'live fields are exposed to dsh-settings 0.1.7')
})
await check('A2b configured default image model is used when Agent omits model', () => {
  const channels = [{
    id: 'default',
    preset: '',
    name: 'Default',
    apiUrl: 'https://example.test/v1',
    apiKey: 'sk-test',
    models: [
      { alias: 'qwen-image-3-pro', id: 'qwen-image-3-pro' },
      { alias: 'qwen-image-2', id: 'qwen-image-2' },
    ],
  }]
  const picked = host.resolveAgentImageModel({
    enabled: true,
    allowAgentImageGeneration: true,
    channels,
    defaultChannelId: 'default',
    defaultModel: 'qwen-image-2',
  }, undefined)
  assert.equal(picked.alias, 'qwen-image-2')
  assert.equal(picked.upstream, 'qwen-image-2')
})
await check('A2c prompt models reuse an API-key channel instead of a leading subscription channel', () => {
  const base = {
    channels: [
      {
        id: 'subscription', preset: '', name: 'Subscription', apiUrl: '', apiUrlFull: false,
        auth: 'subscription', subscription: 'openrouter-sub', apiKey: '', models: [],
      },
      {
        id: 'xlink', preset: '', name: 'xlink', apiUrl: 'https://api.xlinks.site/v1', apiUrlFull: false,
        apiKey: 'sk-xlink', models: [{ alias: 'gpt-image-2', id: 'gpt-image-2' }],
      },
    ],
    defaultChannelId: 'subscription',
    defaultModel: 'gpt-image-2',
    promptApiUrl: '',
    promptApiKey: '',
    promptModel: 'gpt-5.6-luna',
  }
  assert.deepEqual(host.resolvePromptModelConfig(base), {
    apiUrl: 'https://api.xlinks.site/v1',
    apiKey: 'sk-xlink',
    model: 'gpt-5.6-luna',
  })
  assert.deepEqual(host.resolvePromptModelConfig({
    ...base,
    defaultModel: '',
    promptApiUrl: 'https://chat.example.test/v1',
    promptApiKey: 'sk-chat',
  }), {
    apiUrl: 'https://chat.example.test/v1',
    apiKey: 'sk-chat',
    model: 'gpt-5.6-luna',
  })
})
await check('A2d prompt endpoint honors a chosen channel and the settings-card draft', () => {
  const base = {
    channels: [
      {
        id: 'sub', preset: '', name: 'Subscription', apiUrl: '', apiUrlFull: false,
        auth: 'subscription', subscription: 'openrouter-sub', apiKey: '', models: [],
      },
      {
        id: 'first', preset: '', name: 'First', apiUrl: 'https://first.example.test/v1', apiUrlFull: false,
        apiKey: 'key-first', models: [{ alias: 'image-first', id: 'image-first' }],
      },
      {
        id: 'second', preset: '', name: 'Second', apiUrl: 'https://second.example.test/v1', apiUrlFull: false,
        apiKey: 'key-second', models: [{ alias: 'image-second', id: 'image-second' }],
      },
    ],
    defaultChannelId: 'first',
    defaultModel: 'image-first',
    promptApiUrl: '',
    promptApiKey: '',
    promptModel: 'gpt-4.1-mini',
    promptChannelId: '',
  }
  // Blank prompt fields still reuse the default model's channel automatically.
  assert.deepEqual(host.resolvePromptModelConfig(base), {
    apiUrl: 'https://first.example.test/v1',
    apiKey: 'key-first',
    model: 'gpt-4.1-mini',
  })
  // An explicitly chosen channel wins over the automatic order and names its source.
  assert.deepEqual(host.resolvePromptEndpoint({ ...base, promptChannelId: 'second' }), {
    apiUrl: 'https://second.example.test/v1',
    apiKey: 'key-second',
    model: 'gpt-4.1-mini',
    origin: 'channel',
    channelId: 'second',
    channelName: 'Second',
    keySource: 'channel',
  })
  // A subscription channel cannot serve chat calls: the resolver says so instead of guessing.
  assert.deepEqual(host.resolvePromptEndpoint({ ...base, promptChannelId: 'sub' }), {
    apiUrl: '',
    apiKey: '',
    model: 'gpt-4.1-mini',
    origin: 'none',
    channelId: 'sub',
    channelName: 'Subscription',
    issue: 'subscription',
    keySource: 'none',
  })
  // A custom URL from the card takes precedence; a blank draft key falls back
  // to the stored custom key — never to an image channel's key (#84).
  assert.deepEqual(host.resolvePromptEndpoint({ ...base, promptChannelId: 'second' }, {
    apiUrl: 'https://draft.example.test/v1',
  }), {
    apiUrl: 'https://draft.example.test/v1',
    apiKey: '',
    model: 'gpt-4.1-mini',
    origin: 'custom',
    keySource: 'none',
  })
  // Stored custom values with no key echo the same "no credential" state.
  assert.deepEqual(host.resolvePromptEndpoint({ ...base, promptApiUrl: 'https://chat.example.test/v1' }), {
    apiUrl: 'https://chat.example.test/v1',
    apiKey: '',
    model: 'gpt-4.1-mini',
    origin: 'custom',
    keySource: 'none',
  })
})
await check('A3 updater parses stable Releases and caches checks', async () => {
  assert.equal(host.CURRENT_VERSION, packageJson.version)
  assert.equal(host.compareVersions('v1.0.3', '1.0.2') > 0, true)
  assert.equal(host.compareVersions('1.0.2', '1.0.2'), 0)
  assert.equal(host.profileFromProcess(['node', 'dsh', '--profile', 'desktop'], {}), 'desktop')
  host.clearUpdateCache()
  let calls = 0
  const fetchRelease = async () => {
    calls += 1
    return new Response(JSON.stringify({
      tag_name: 'v9.9.9',
      html_url: 'https://github.com/dickpy/dsh-imagegen/releases/tag/v9.9.9',
      published_at: '2026-08-17T00:00:00Z',
      body: '## Changes\n\n- Faster update discovery\n- Show release notes',
      draft: false,
      prerelease: false,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const first = await host.checkForUpdate(fetchRelease, 1000)
  const second = await host.checkForUpdate(fetchRelease, 1001)
  assert.equal(first.latestVersion, '9.9.9')
  assert.equal(first.updateAvailable, true)
  assert.match(first.releaseNotes, /Faster update discovery/)
  assert.equal(second, first)
  assert.equal(calls, 1)
  host.clearUpdateCache()
})

await check('A3b updater recognizes desktop profiles and refuses CLI writes (#41)', async () => {
  const desktopArgv = ['/Applications/DSH.app/Contents/MacOS/DSH', '--expose-internals', '/Applications/DSH.app/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js', '/Applications/DSH.app/app.asar/dsh', '/Users/test/.dsh/profiles/desktop', '/runtime/pnpm/bin/pnpm.mjs']
  assert.equal(host.profileFromProcess(desktopArgv, {}), 'desktop')
  assert.equal(host.profileFromProcess(['node', 'dsh', '--profile=custom_web'], {}), 'custom_web')
  assert.equal(host.profileFromProcess(['node', 'dsh', 'C:\\Users\\test\\.dsh\\profiles\\desktop\\'], {}), 'desktop')
  assert.equal(host.profileFromProcess(desktopArgv, { DSH_PROFILE: 'custom' }), 'custom')
  assert.equal(host.profileFromProcess(desktopArgv, { DSH_PROFILE: 'ignored' }, { profile: 'host-profile' }), 'host-profile')
  assert.equal(host.profileFromProcess(['node', 'dsh', '--profile', '../bad'], {}), 'web')
  assert.equal(host.updateInstallTarget(desktopArgv, {}).installMode, 'host-managed')
  assert.equal(host.updateInstallTarget(['node', 'dsh', 'web'], { DSH_DESKTOP: '1' }).installMode, 'host-managed')
  let spawned = false
  const rejectSpawn = () => { spawned = true; throw new Error('must not spawn') }
  await assert.rejects(host.installUpdate('9.9.9', rejectSpawn, desktopArgv, {}), /桌面宿主.*安装接口/)
  await assert.rejects(host.installUpdate('9.9.9', rejectSpawn, ['node','dsh','web'], {}, { profile: 'desktop' }), /桌面宿主/)
  await assert.rejects(host.installUpdate('9.9.9; touch nope', rejectSpawn, ['node','dsh','web'], {}), /invalid update version/)
  assert.equal(spawned, false, 'desktop and invalid versions cannot start a package operation')
})
await check('A3e desktop updates delegate to the host and verify its actual outcome', async () => {
  const calls = []
  const neverSpawn = () => { throw new Error('desktop must not spawn a CLI') }
  const context = { profile: 'desktop', installBundle: async (spec, options) => {
    calls.push({ spec, options })
    return { application: 'restart-required', bundle: packageJson.name, version: '9.9.9', packageResult: { exitCode: 0 } }
  } }
  assert.equal(host.updateInstallTarget([], {}, context).installMode, 'host')
  await host.installUpdate('9.9.9', neverSpawn, [], {}, context)
  assert.deepEqual(calls, [{ spec: 'https://github.com/dickpy/dsh-imagegen/releases/download/v9.9.9/dickpy-dsh-imagegen-9.9.9.tgz', options: { saveExact: true } }])
  await assert.rejects(host.installUpdate('9.9.9; bad', neverSpawn, [], {}, context), /invalid update version/)
  assert.equal(calls.length, 1, 'invalid versions never reach the host')
  for (const result of [
    null, {},
    { application: 'failed', error: { code: 'already-installed', diagnostic: 'native refusal' } },
    { application: 'cancelled', version: '9.9.9' },
    { application: 'overridden', version: '9.9.9' },
    { application: 'applied', version: '9.9.9', packageResult: { exitCode: 1 } },
    { application: 'applied', version: '9.9.8' },
    { application: 'applied', version: '9.9.9', bundle: '@other/bundle' },
    { application: 'applied' },
  ]) {
    await assert.rejects(host.installUpdate('9.9.9', neverSpawn, [], {}, { ...context, installBundle: async () => result }), undefined, JSON.stringify(result))
  }
  await assert.rejects(host.installUpdate('9.9.9', neverSpawn, [], {}, { ...context, installBundle: async () => ({ application: 'failed', error: { code: 'operation-error' }, packageResult: { exitCode: 1, output: '_authToken=npm-native-secret\nERR_PNPM_UNEXPECTED_STORE', logPath: '/profile/diagnostics.log' } }) }), error => {
    assert.match(error.message, /ERR_PNPM_UNEXPECTED_STORE/)
    assert.match(error.message, /diagnostics.log/)
    assert.doesNotMatch(error.message, /npm-native-secret/)
    return true
  })
  await assert.rejects(host.installUpdate('9.9.9', neverSpawn, [], {}, { ...context, installBundle: async () => { throw new Error('host offline') } }), /host offline/)
  const profileDir = join(smokeHome, 'native-update-profile')
  const packageDir = join(profileDir, 'node_modules', '@dickpy', 'dsh-imagegen')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: packageJson.name, version: '9.9.9' }))
  await host.installUpdate('9.9.9', neverSpawn, [], {}, { ...context, profileDir, installBundle: async () => ({ application: 'applied' }) })
})

await check('A3f desktop update routes expose native capability and propagate installation failures', async () => {
  const savedFetch = globalThis.fetch
  host.clearUpdateCache()
  globalThis.fetch = async () => new Response(JSON.stringify({ tag_name: 'v9.9.9' }), { status: 200, headers: { 'content-type': 'application/json' } })
  let installs = 0, fail = false
  try {
    const routes = host.makeRoutes({ settings: { describe: () => [], mutate: async () => {} }, resolve: () => ({ apiUrl: '', apiKey: '' }), resolveUpdateContext: () => ({ profile: 'desktop', installBundle: async spec => {
      installs += 1
      assert.equal(spec, 'https://github.com/dickpy/dsh-imagegen/releases/download/v9.9.9/dickpy-dsh-imagegen-9.9.9.tgz')
      return fail ? { application: 'failed', error: { code: 'operation-error', diagnostic: 'native install failed' } } : { application: 'restart-required', bundle: packageJson.name, version: '9.9.9' }
    } }) })
    const invoke = async (path, body = {}) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1' } })
      let response
      const promise = routes.find(route => route.path.endsWith(path)).handler(req, { writeHead() {}, end(payload) { response = JSON.parse(payload) } })
      await promise
      return response
    }
    assert.equal((await invoke('/update/check')).update.installMode, 'host')
    assert.equal((await invoke('/update/apply', { version: '1.0.0' })).code, 'update-not-available')
    assert.equal(installs, 0)
    assert.equal((await invoke('/update/apply', { version: '9.9.9' })).updatedVersion, '9.9.9')
    fail = true
    const failure = await invoke('/update/apply', { version: '9.9.9' })
    assert.equal(failure.ok, false)
    assert.match(failure.message, /native install failed/)
  } finally { globalThis.fetch = savedFetch; host.clearUpdateCache() }
})

await check('A3c updater preserves stderr, pnpm store guidance and diagnostics (#41)', async () => {
  const calls=[]
  const fakeSpawn = (code, stderr='', error) => (command,args,options) => {
    calls.push({command,args,options})
    const child = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true
    queueMicrotask(() => {
      if (error) { child.emit('error', error); return }
      // stderr can arrive after exit; the updater must await close.
      child.emit('exit',code,null)
      child.stderr.emit('data', Buffer.from(stderr))
      child.emit('close',code,null)
    })
    return child
  }
  await host.installUpdate('9.9.9',fakeSpawn(0),['node','dsh','web','--profile','team-web'],{})
  assert.deepEqual(calls.at(-1).args, ['plugin','--profile','team-web','add','@dickpy/dsh-imagegen@9.9.9'])
  assert.deepEqual(calls.at(-1).options.stdio,['ignore','pipe','pipe'])
  await assert.rejects(host.installUpdate('9.9.9',fakeSpawn(1,'ERR_PNPM_UNEXPECTED_STORE\nstore/v10 vs store/v11\n_authToken=npm-secret-value\nhttps://test:secret@registry.example/'),['node','dsh','web'],{}), error => {
    assert.match(error.message,/profile: web/)
    assert.match(error.message,/exited with code 1/)
    assert.match(error.message,/ERR_PNPM_UNEXPECTED_STORE/)
    assert.match(error.message,/same pnpm version/)
    assert.doesNotMatch(error.message,/npm-secret-value|test:secret/)
    return true
  })
  assert.ok(host.listDiagnostics().some(entry => entry.mode === 'update' && entry.message.includes('ERR_PNPM_UNEXPECTED_STORE')))
  await assert.rejects(host.installUpdate('9.9.9',fakeSpawn(null,'',new Error('spawn dsh ENOENT')),['node','dsh','web'],{}),/ENOENT/)
  await assert.rejects(host.installUpdate('9.9.9',()=>{throw new Error('spawn refused')},['node','dsh','web'],{}),/spawn refused/)
})

await check('A3d update discovery exposes launcher-owned desktop status (#41)', async () => {
  const savedFetch=globalThis.fetch
  host.clearUpdateCache()
  globalThis.fetch=async()=>new Response(JSON.stringify({tag_name:'v9.9.9',draft:false,prerelease:false}),{status:200,headers:{'content-type':'application/json'}})
  try {
    const routes=host.makeRoutes({settings:{describe:()=>[],mutate:async()=>{}},resolve:()=>({apiUrl:'',apiKey:''}),resolveUpdateContext:()=>({profile:'desktop',profileDir:'/Users/test/.dsh/profiles/desktop'})})
    const route=routes.find(route=>route.path==='/api/dsh-imagegen/update/check')
    let result
    await route.handler({method:'POST',socket:{remoteAddress:'127.0.0.1'},headers:{host:'127.0.0.1'}},{writeHead(){},end(payload){result=JSON.parse(payload)}})
    assert.equal(result.ok,true)
    assert.equal(result.update.profile,'desktop')
    assert.equal(result.update.installMode,'host-managed')
  } finally {globalThis.fetch=savedFetch;host.clearUpdateCache()}
})

// ---------------------------------------------- B. engine vs mock upstream
const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082', 'hex')
let activeGenerationRequests = 0
let maxGenerationRequests = 0
// A second listener = a different origin (port) from the API base. It stands in
// for a malicious relay pointing image URLs at an attacker-controlled host.
const foreignAuthHeaders = []
// Reference-image parts per edit request, so the Agent tool layer is checked end to end.
const editImagePartCounts = []
const resultAuthHeaders = []
const foreignHost = createServer((req, res) => {
  foreignAuthHeaders.push(req.headers.authorization)
  res.writeHead(200, { 'content-type': 'image/png' })
  res.end(pngBytes)
})
await new Promise(resolve => foreignHost.listen(0, '127.0.0.1', resolve))
const upstream = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/models') {
    assert.equal(req.headers.authorization, 'Bearer sk-test')
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Gateway site</title>')
    return
  }
  if (url.pathname === '/v1/models') {
    assert.equal(req.headers.authorization, 'Bearer sk-test')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [
      { id: 'grok-imagine-image' },
      { id: 'gpt-image-2' },
      { id: 'gpt-4o' },
      { id: 'text-embedding-3-small' },
      { id: 'glm-image', capabilities: { image_generation: true } },
      { id: 'chat-only-model', capabilities: { image_generation: false } },
      { id: 'gpt-image-legacy', capabilities: { image_generation: false } },
      { id: 'gpt-image-2' },
    ] }))
    return
  }
  if (url.pathname === '/v1/wand/si-image/generation') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    assert.equal(req.headers.authorization, 'Bearer sk-test')
    assert.equal(body.model, 'si-image')
    assert.equal(body.prompt, 'full endpoint')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }))
    return
  }
  if (url.pathname === '/v1/images/generations') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    assert.equal(req.headers.authorization, 'Bearer sk-test')
    assert.ok(body.model === 'gpt-image-2' || body.model === 'grok-imagine-image')
    assert.ok(body.prompt === 'a cat' || body.prompt === 'a mismatch cat' || body.prompt === 'a background cat' || body.prompt === 'cancel this' || body.prompt === 'signed urls' || body.prompt === 'foreign url' || body.prompt === 'parallel one' || body.prompt === 'parallel two')
    if (body.model === 'gpt-image-2') {
      assert.equal(body.size, '2880x2880')
      assert.equal(body.quality, 'high')
    } else {
      assert.equal(body.aspect_ratio, '1:1')
      assert.equal(body.response_format, 'b64_json')
    }
    // The engine never sends `n`: Responses-API gateways reject the batch
    // parameter, so the requested count is satisfied by parallel requests.
    assert.equal(body.n, undefined)
    assert.equal(body.detail, body.model === 'grok-imagine-image' || body.prompt === 'signed urls' || body.prompt === 'foreign url' ? undefined : 'standard')
    if (body.prompt === 'parallel one' || body.prompt === 'parallel two') {
      activeGenerationRequests += 1
      maxGenerationRequests = Math.max(maxGenerationRequests, activeGenerationRequests)
      await new Promise(resolve => setTimeout(resolve, 50))
      activeGenerationRequests -= 1
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    const data = body.prompt === 'foreign url'
      ? [{ url: `http://127.0.0.1:${foreignHost.address().port}/steal.png` }]
      : body.prompt === 'signed urls'
      ? [
          { b64_json: '', url: `http://127.0.0.1:${upstream.address().port}/image/gcs-signed.png?X-Goog-Credential=test&X-Goog-Signature=test` },
          { b64_json: '   ', url: `http://127.0.0.1:${upstream.address().port}/image/s3-signed.png?X-Amz-Credential=test&X-Amz-Signature=test` },
        ]
      : [
          { b64_json: pngBytes.toString('base64'), revised_prompt: 'a refined cat' },
          { url: `http://127.0.0.1:${upstream.address().port}/image/${body.prompt === 'a mismatch cat' ? 'mismatch' : 'result'}.png` },
        ]
    res.end(JSON.stringify({ created: 1, data }))
    return
  }
  if (url.pathname === '/v1/images/edits') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    assert.ok(req.headers['content-type'].startsWith('multipart/form-data'), 'multipart expected')
    const commandEdit = body.includes('edit via command') || body.includes('edit attached image')
    assert.ok(body.includes('name="prompt"') && (body.includes('edit this') || commandEdit), 'prompt part missing')
    assert.ok(body.includes('name="model"') && body.includes('gpt-image-2'), 'model part missing')
    if (!commandEdit) {
      const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData()
      assert.equal(form.get('size'), form.get('quality') === 'high' ? '3456x2304' : '2592x1728', 'edit resolution must follow the clarity tier')
    }
    assert.ok(!body.includes('name="n"'), 'n must not be sent (batch param rejected)')
    assert.ok(body.includes('name="image"') || body.includes('name="image[]"'), 'image part missing')
    // One reference uploads as `image`; several repeat `image[]` for all of them.
    const bracketed = [...body.matchAll(/name="image\[\]"/g)].length
    editImagePartCounts.push(bracketed > 0 ? bracketed : [...body.matchAll(/name="image"/g)].length)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }))
    return
  }
  if (url.pathname === '/v1/chat/completions') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    assert.equal(req.headers.authorization, 'Bearer sk-test')
    const asked = body.messages.at(-1).content
    const imageUrl = `http://127.0.0.1:${upstream.address().port}/image/result.png`
    const askedText = typeof asked === 'string'
      ? asked
      : Array.isArray(asked)
        ? asked.find(part => part !== null && typeof part === 'object' && part.type === 'text')?.text ?? ''
        : ''
    if (askedText.startsWith('chat image')) {
      assert.equal(body.stream, false, 'chat image requests must disable streaming')
      assert.equal(body.messages[0].role, 'user', 'chat image request must use a user message')
    }
    if (askedText === 'chat image markdown') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: `Generated: ![cat](${imageUrl})` } }] }))
      return
    }
    if (askedText === 'chat image html') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: `<p>Result</p><img src="${imageUrl}" />` } }] }))
      return
    }
    if (askedText === 'chat image plain') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: imageUrl } }] }))
      return
    }
    if (askedText === 'chat image json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ result: { image_url: imageUrl } }) } }] }))
      return
    }
    if (askedText === 'chat image message images') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '', images: [{ image_url: { url: imageUrl } }] } }] }))
      return
    }
    if (askedText === 'chat image error text') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '上游策略拒绝了这次图片生成' } }] }))
      return
    }
    if (askedText === 'chat image edit') {
      assert.ok(Array.isArray(asked), 'chat edit content must be multimodal')
      assert.ok(asked.some(part => part !== null && typeof part === 'object' && part.type === 'image_url'), 'chat edit image_url missing')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: [{ type: 'image_url', image_url: { url: imageUrl } }] } }] }))
      return
    }
    // Vision request (layer decomposition): the canvas route sends a content
    // array; answer with a fenced JSON plan that also exercises normalization
    // (background first, a text layer, and one degenerate box to drop).
    const visionReply = '```json\n'
      + JSON.stringify({
        layers: [
          { kind: 'text', label: '标题', rect: { x: 0.1, y: 0.08, width: 0.6, height: 0.12 }, text: '夏日限定', color: '#FFEE00' },
          { kind: 'background', label: '背景' },
          { kind: 'object', label: '人物', rect: { x: 0.3, y: 0.25, width: 0.3, height: 0.6 } },
          { kind: 'object', label: '退化框', rect: { x: 0.2, y: 0.2, width: 0, height: 0.3 } },
        ],
      })
      + '\n```'
    const reply = Array.isArray(asked)
      ? visionReply
      : asked === 'think leak'
        ? '<think>\u9996\u5148\u5206\u6790\u7528\u6237\u9700\u6c42\u2026\uff08\u5927\u6bb5\u63a8\u7406\uff09</think>\nA lighthouse at dusk over a stormy sea.'
        : asked === 'dangling think'
          ? '<think>reasoning that never closes'
          : 'A calm meadow under morning light.'
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
    return
  }
  if (url.pathname === '/image/result.png') {
    // Same-origin downloads (B1: API base is this server) keep the key; other
    // suites (Qwen / async providers on their own ports) point here from a
    // foreign origin and must arrive without it.
    resultAuthHeaders.push(req.headers.authorization)
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(pngBytes)
    return
  }
  if (url.pathname === '/image/mismatch.png') {
    // Regression fixture: the provider declares JPEG while returning PNG bytes.
    res.writeHead(200, { 'content-type': 'image/jpeg' })
    res.end(pngBytes)
    return
  }
  if (url.pathname === '/image/gcs-signed.png' || url.pathname === '/image/s3-signed.png') {
    assert.equal(req.headers.authorization, undefined, 'presigned URLs must not receive the channel API key')
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(pngBytes)
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port

await check('B1 text generation normalizes b64_json + url items', async () => {
  const result = await host.generateImage(
    { apiUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test' },
    // n=1: one request returns two data items (b64_json + url), both normalized.
    { mode: 'text', model: 'gpt-image-2', prompt: 'a cat', size: '1:1', quality: '4k', n: 1, detail: 'standard' },
  )
  assert.equal(result.images.length, 2)
  assert.equal(result.images[0].b64, pngBytes.toString('base64'))
  assert.equal(result.images[0].mime, 'image/png')
  assert.equal(result.images[0].revisedPrompt, 'a refined cat')
  assert.equal(result.images[1].b64, pngBytes.toString('base64'))
  assert.equal(result.images[1].mime, 'image/png')
  assert.equal(resultAuthHeaders.at(-1), 'Bearer sk-test', 'same-origin result URLs keep the channel API key')
})

await check('B1b exact URL channels use the configured endpoint verbatim (#26)', async () => {
  const result = await host.generateImage(
    { apiUrl: `http://127.0.0.1:${upstreamPort}/v1/wand/si-image/generation`, apiKey: 'sk-test', apiUrlFull: true },
    { mode: 'text', model: 'si-image', prompt: 'full endpoint', size: 'auto', quality: 'auto', n: 1, detail: '' },
  )
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].b64, pngBytes.toString('base64'))
})

await check('B1c chat completions text content extracts markdown, HTML, plain and JSON image URLs', async () => {
  const prompts = ['chat image markdown', 'chat image html', 'chat image plain', 'chat image json']
  for (const prompt of prompts) {
    const result = await host.generateImage(
      { apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`, apiKey: 'sk-test', protocol: 'auto' },
      { mode: 'text', model: 'gpt-image-2', prompt, size: '1:1', quality: '4k', n: 1, detail: '' },
    )
    assert.equal(result.images.length, 1, prompt)
    assert.equal(result.images[0].b64, pngBytes.toString('base64'), prompt)
    assert.equal(result.images[0].mime, 'image/png', prompt)
  }
})

await check('B1d chat completions edit sends image_url and reads structured content images', async () => {
  const dataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`
  const result = await host.generateImage(
    { apiUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test', protocol: 'chat-completions' },
    { mode: 'edit', model: 'gpt-image-2', prompt: 'chat image edit', size: '1:1', quality: '4k', n: 1, detail: '', image: dataUrl },
  )
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].b64, pngBytes.toString('base64'))
})

await check('B1e chat completions message.images and text errors are handled', async () => {
  const image = await host.generateImage(
    { apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`, apiKey: 'sk-test' },
    { mode: 'text', model: 'gpt-image-2', prompt: 'chat image message images', size: '1:1', quality: '4k', n: 1, detail: '' },
  )
  assert.equal(image.images.length, 1)
  await assert.rejects(
    host.generateImage(
      { apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`, apiKey: 'sk-test' },
      { mode: 'text', model: 'gpt-image-2', prompt: 'chat image error text', size: '1:1', quality: '4k', n: 1, detail: '' },
    ),
    /上游策略拒绝了这次图片生成/,
  )
})

await check('B2 signed URLs bypass API-key auth and empty base64 falls back to URL', async () => {
  const result = await host.generateImage(
    { apiUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test' },
    { mode: 'text', model: 'gpt-image-2', prompt: 'signed urls', size: '1:1', quality: '4k', n: 1, detail: '' },
  )
  assert.equal(result.images.length, 2)
  assert.equal(result.images[0].b64, pngBytes.toString('base64'))
  assert.equal(result.images[1].b64, pngBytes.toString('base64'))
})

await check('B2b result URLs on a foreign origin never receive the channel API key', async () => {
  const result = await host.generateImage(
    { apiUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test' },
    { mode: 'text', model: 'gpt-image-2', prompt: 'foreign url', size: '1:1', quality: '4k', n: 1, detail: '' },
  )
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].b64, pngBytes.toString('base64'))
  assert.equal(foreignAuthHeaders.length, 1)
  assert.equal(foreignAuthHeaders[0], undefined, 'a foreign-origin image URL must not carry the Bearer key')
})

await check('B3 edit mode sends multipart and normalizes', async () => {
  const result = await host.generateImage(
    { apiUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test' },
    { mode: 'edit', model: 'gpt-image-2', prompt: 'edit this', size: '3:2', quality: '2k', n: 1, detail: '', image: `data:image/png;base64,${pngBytes.toString('base64')}` },
  )
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].b64, pngBytes.toString('base64'))
})

await check('B3b edit mode forwards every reference image', async () => {
  const seen = { fields: [] }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('latin1')
    seen.fields = [...body.matchAll(/name="([^"]+)"/g)].map(match => match[1])
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const dataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`
    await host.generateImage(
      { apiUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' },
      { mode: 'edit', model: 'gpt-image-2', prompt: 'combine both references', size: '1:1', quality: 'auto', n: 1, detail: '', image: dataUrl, images: [dataUrl, dataUrl] },
    )
    assert.deepEqual(seen.fields.filter(name => name.startsWith('image')), ['image[]', 'image[]', 'image[]'])
  } finally {
    server.close()
  }
})

await check('B4 config missing errors are user-presentable', async () => {
  await assert.rejects(
    host.generateImage({ apiUrl: '', apiKey: 'k' }, { mode: 'text', model: 'gpt-image-2', prompt: 'x', size: 'auto', quality: 'auto', n: 1, detail: '' }),
    /api_url 未配置/,
  )
  await assert.rejects(
    host.generateImage({ apiUrl: 'http://x', apiKey: '' }, { mode: 'text', model: 'gpt-image-2', prompt: 'x', size: 'auto', quality: 'auto', n: 1, detail: '' }),
    /api_key 未配置/,
  )
})

await check('B4b a failed call is explainable afterwards (#38)', async () => {
  // The reporter of #38 reverse-engineered an image API, verified it against
  // new-api, and then watched every plugin call fail while NEITHER side had a
  // log entry — because the request never reached their gateway. The plugin
  // toasted one sentence and kept no record, so the URL it actually called, the
  // HTTP status and the network error code were all unrecoverable.
  host.clearDiagnostics()

  // 1. A refused connection: no response at all, so the URL and the socket code
  //    are the only evidence that the request left the process.
  const closedPort = await (async () => {
    const probe = createServer(() => {})
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    return port
  })()
  await assert.rejects(
    host.generateImage(
      { apiUrl: `http://127.0.0.1:${closedPort}/v1`, apiKey: 'sk-secret-key-abcdefghijklmnop', channelName: 'MyChannel' },
      { mode: 'text', model: 'gpt-image-2', prompt: 'a cat', size: 'auto', quality: 'auto', n: 1, detail: '' },
    ),
  )
  const refused = host.listDiagnostics().find(entry => entry.phase === 'generate')
  assert.ok(refused !== undefined, 'a refused connection leaves a diagnostic entry')
  assert.equal(refused.url, `http://127.0.0.1:${closedPort}/v1/images/generations`, 'the diagnostic records the FINAL request URL, including the appended path')
  assert.equal(refused.channel, 'MyChannel', 'the entry names the channel so it maps to a settings row')
  assert.equal(refused.model, 'gpt-image-2')
  assert.equal(refused.method, 'POST')
  assert.equal(refused.failureCode, 'upstream-unreachable')
  assert.equal(refused.hadAuth, true, 'the entry records THAT a key was sent, never its value')
  assert.ok(refused.durationMs >= 0, 'the entry records elapsed time')
  assert.ok(refused.requestBytes > 0, 'the entry records the request body size (a huge edit can be rejected before the app sees it)')
  assert.equal(refused.status, undefined, 'a request that never got a response carries no status')

  // 2. A non-2xx upstream: the status and the body have to survive, because
  //    that is where the gateway says WHY it refused.
  const bad = createServer((_req, res) => {
    res.writeHead(413, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'payload too large' }, request_id: 'req_123' }))
  })
  await new Promise(resolve => bad.listen(0, '127.0.0.1', resolve))
  const badPort = bad.address().port
  try {
    await assert.rejects(
      host.generateImage(
        { apiUrl: `http://127.0.0.1:${badPort}/v1`, apiKey: 'k', channelName: 'Bad' },
        { mode: 'text', model: 'gpt-image-2', prompt: 'a dog', size: 'auto', quality: 'auto', n: 1, detail: '' },
      ),
    )
  } finally {
    await new Promise(resolve => bad.close(resolve))
  }
  const rejected = host.listDiagnostics().find(entry => entry.channel === 'Bad')
  assert.ok(rejected !== undefined, 'a rejected request leaves a diagnostic entry')
  assert.equal(rejected.status, 413, 'the upstream status is recorded')
  assert.equal(rejected.failureCode, 'upstream-rejected')
  assert.match(rejected.message, /payload too large/, 'the upstream message reaches the record')
  assert.match(rejected.bodyExcerpt ?? '', /req_123/, 'the raw upstream body (with its request id) is kept for support')

  // 3. Redaction: these entries are meant to be pasted into a public issue.
  const secret = 'sk-live-abcdefghijklmnopqrstuvwxyz0123456789'
  const redacted = host.redactDiagnosticText(`Authorization: Bearer ${secret}\n{"apiKey":"${secret}"}\nhttps://x.test/v1?api_key=${secret}`)
  assert.equal(redacted.includes(secret), false, 'the recorded text never carries the key')
  assert.match(redacted, /<redacted>|<redacted-key>/, 'the redaction is visible in the text')
  assert.equal(
    host.redactDiagnosticText('data:image/png;base64,' + 'A'.repeat(5000)).length < 200,
    true,
    'inline base64 image payloads are summarised, not stored',
  )

  // 4. The buffer is bounded and clearable.
  assert.ok(host.listDiagnostics().length >= 2, 'entries accumulate newest-first')
  host.clearDiagnostics()
  assert.equal(host.listDiagnostics().length, 0, 'the panel can clear the record')
})

await check('B5 upstream error surfaces its message', async () => {
  const bad = createServer(async (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Unknown parameter: detail' } }))
  })
  await new Promise(resolve => bad.listen(0, '127.0.0.1', resolve))
  const port = bad.address().port
  try {
    await assert.rejects(
      host.generateImage({ apiUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k' }, { mode: 'text', model: 'gpt-image-2', prompt: 'x', size: 'auto', quality: 'auto', n: 1, detail: '' }),
      /Unknown parameter: detail/,
    )
  } finally {
    await new Promise(resolve => bad.close(resolve))
  }
})

await check('B6 dall-e-3 clamps params', async () => {
  const seen = []
  const dalle = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }))
  })
  await new Promise(resolve => dalle.listen(0, '127.0.0.1', resolve))
  const port = dalle.address().port
  try {
    await host.generateImage(
      { apiUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k' },
      { mode: 'text', model: 'dall-e-3', prompt: 'x', size: '512x512', quality: 'high', n: 4, detail: 'high' },
    )
    // dall-e-3: params clamp to { model, size } and no `n` is ever sent.
    assert.deepEqual(seen[0], { model: 'dall-e-3', size: '1024x1024', prompt: 'x' })
  } finally {
    await new Promise(resolve => dalle.close(resolve))
  }
})

await check('B7 Volcengine Seedream uses Ark size and URL response fields', async () => {
  const seen = []
  const seedream = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/v1/images/generations') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seen.push(body)
      assert.equal(body.model, 'doubao-seedream-5-0-pro-260628')
      assert.equal(body.size, '2K')
      assert.equal(body.response_format, 'url')
      assert.equal(body.resolution, undefined)
      assert.equal(body.prompt, 'a volcano')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${seedream.address().port}/seedream.png` }] }))
      return
    }
    if (url.pathname === '/seedream.png') {
      assert.equal(req.headers.authorization, 'Bearer sk-seedream')
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(pngBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => seedream.listen(0, '127.0.0.1', resolve))
  try {
    const result = await host.generateImage(
      { apiUrl: `http://127.0.0.1:${seedream.address().port}/v1`, apiKey: 'sk-seedream' },
      { mode: 'text', model: 'doubao-seedream-5-0-pro-260628', prompt: 'a volcano', size: '16:9', quality: '4k', n: 1, detail: '' },
    )
    assert.equal(result.images.length, 1)
    assert.equal(result.images[0].b64, pngBytes.toString('base64'))
    assert.equal(seen.length, 1)
  } finally {
    await new Promise(resolve => seedream.close(resolve))
  }
})

await check('B7b Seedream watermark opt-out follows model capability, including relays (#56, #73)', async () => {
  const seen = []
  const seedream = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/v1/images/generations') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${seedream.address().port}/seedream.png` }] }))
      return
    }
    if (url.pathname === '/seedream.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(pngBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => seedream.listen(0, '127.0.0.1', resolve))
  const base = { apiUrl: `http://127.0.0.1:${seedream.address().port}/v1`, apiKey: 'sk-seedream' }
  const reference = `data:image/png;base64,${pngBytes.toString('base64')}`
  const generation = { mode: 'text', model: 'doubao-seedream-5-0-pro-260628', prompt: 'x', size: '16:9', quality: '2k', n: 1, detail: '' }
  try {
    // Default on: the field is never sent, so upstream keeps its own default.
    await host.generateImage(base, generation)
    assert.equal(seen.at(-1).watermark, undefined, 'watermark stays absent unless the channel opts out')
    // An explicit opt-out travels on the official model id.
    await host.generateImage({ ...base, watermark: false }, generation)
    assert.equal(seen.at(-1).watermark, false, 'generation sends watermark=false')
    // Editing shares /images/generations, so the hand-built body must repeat it.
    await host.generateImage({ ...base, watermark: false }, { ...generation, mode: 'edit', image: reference })
    assert.equal(seen.at(-1).watermark, false, 'edit body repeats watermark=false')
    assert.deepEqual(seen.at(-1).image, [reference], 'edit keeps its reference array intact')
    // Model capability applies to compatible relays as well as official hosts.
    await host.generateImage({ ...base, watermark: false }, { ...generation, model: 'seedream-5.0-pro' })
    assert.equal(seen.at(-1).watermark, false, 'compatible Seedream relays receive the explicit preference')
  } finally {
    await new Promise(resolve => seedream.close(resolve))
  }
})

await check('B8 Zhipu GLM-Image uses the official generation contract', async () => {
  const seen = []
  const zhipu = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (url.pathname === '/api/paas/v4/images/generations') {
      seen.push({ path: url.pathname, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => zhipu.listen(0, '127.0.0.1', resolve))
  const port = zhipu.address().port
  try {
    const result = await host.generateImage(
      { apiUrl: `http://127.0.0.1:${port}/api/paas/v4`, apiKey: 'zhipu-key' },
      { mode: 'text', model: 'glm-image', prompt: 'x', size: '1:1', quality: '4k', n: 1, detail: 'high' },
    )
    assert.equal(result.images.length, 1)
    assert.deepEqual(seen[0], {
      path: '/api/paas/v4/images/generations',
      body: { model: 'glm-image', prompt: 'x', size: '1024x1024', quality: 'hd' },
    })
  } finally {
    await new Promise(resolve => zhipu.close(resolve))
  }
})

await check('B9 Qwen-Image speaks the DashScope native contract', async () => {
  const seen = []
  const qwen = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (url.pathname === '/api/v1/services/aigc/multimodal-generation/generation') {
      seen.push({
        auth: req.headers.authorization,
        path: url.pathname,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        output: { choices: [{ message: { content: [{ image: `http://127.0.0.1:${upstreamPort}/image/result.png` }] } }] },
        usage: { image_count: 1 },
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => qwen.listen(0, '127.0.0.1', resolve))
  const port = qwen.address().port
  const base = `http://127.0.0.1:${port}/api/v1`
  try {
    // Versioned series: wide ratio maps to the HD size set and n batches natively.
    const result = await host.generateImage(
      { apiUrl: base, apiKey: 'qwen-key' },
      { mode: 'text', model: 'qwen-image-3.0', prompt: 'a cat', size: '16:9', quality: 'auto', n: 2, detail: '' },
    )
    assert.equal(result.images.length, 1)
    assert.equal(result.images[0].b64, pngBytes.toString('base64'))
    assert.deepEqual(seen[0], {
      auth: 'Bearer qwen-key',
      path: '/api/v1/services/aigc/multimodal-generation/generation',
      body: {
        model: 'qwen-image-3.0',
        input: { messages: [{ role: 'user', content: [{ text: 'a cat' }] }] },
        parameters: { size: '2688*1536', n: 2 },
      },
    })
    // Classic series: single image per call, fixed size list, no n parameter.
    seen.length = 0
    await host.generateImage(
      { apiUrl: base, apiKey: 'qwen-key' },
      { mode: 'text', model: 'qwen-image-plus', prompt: 'x', size: '9:16', quality: '2k', n: 4, detail: '' },
    )
    assert.deepEqual(seen[0].body.parameters, { size: '928*1664' })
    // Edit mode rides the reference image as a message content item.
    seen.length = 0
    await host.generateImage(
      { apiUrl: base, apiKey: 'qwen-key' },
      { mode: 'edit', model: 'qwen-image-3.0', prompt: 'edit this', size: '1:1', quality: 'auto', n: 1, detail: '', image: `data:image/png;base64,${pngBytes.toString('base64')}` },
    )
    assert.deepEqual(seen[0].body.input.messages[0].content, [
      { image: `data:image/png;base64,${pngBytes.toString('base64')}` },
      { text: 'edit this' },
    ])
    assert.deepEqual(seen[0].body.parameters, { size: '2048*2048' })
  } finally {
    await new Promise(resolve => qwen.close(resolve))
  }
})


await check('B9b MiniMax image-01 speaks the native /image_generation contract', async () => {
  const seen = []
  let reply = () => ({ id: 'req-1', data: { image_base64: [pngBytes.toString('base64')] }, metadata: { failed_count: '0', success_count: '1' }, base_resp: { status_code: 0, status_msg: 'success' } })
  const minimax = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (url.pathname === '/v1/image_generation') {
      seen.push({ auth: req.headers.authorization, path: url.pathname, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      // MiniMax answers HTTP 200 for failures too; base_resp carries the verdict.
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply()))
      return
    }
    res.writeHead(404)
    res.end('404 page not found')
  })
  await new Promise(resolve => minimax.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${minimax.address().port}/v1`
  try {
    // Text mode: aspect_ratio passthrough, native n batching, base64 results.
    const result = await host.generateImage(
      { apiUrl: base, apiKey: 'mm-key' },
      { mode: 'text', model: 'image-01', prompt: 'a boat', size: '16:9', quality: 'auto', n: 2, detail: '' },
    )
    assert.equal(result.images.length, 1)
    assert.equal(result.images[0].b64, pngBytes.toString('base64'))
    assert.equal(result.images[0].mime, 'image/png')
    assert.deepEqual(seen[0], {
      auth: 'Bearer mm-key',
      path: '/v1/image_generation',
      body: { model: 'image-01', prompt: 'a boat', response_format: 'base64', aspect_ratio: '16:9', n: 2 },
    })
    // auto size omits aspect_ratio; n=1 omits n; n is capped at 9.
    seen.length = 0
    await host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x', size: 'auto', quality: '4k', n: 1, detail: '' })
    assert.deepEqual(seen[0].body, { model: 'image-01', prompt: 'x', response_format: 'base64' })
    seen.length = 0
    await host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x', size: '1:1', quality: 'auto', n: 50, detail: '' })
    assert.ok(seen[0].body.n <= 9, `n must be capped at 9, got ${seen[0].body.n}`)
    // Edit mode: one character subject_reference with the data URL.
    seen.length = 0
    const ref = `data:image/png;base64,${pngBytes.toString('base64')}`
    await host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'edit', model: 'image-01', prompt: 'same person, beach', size: '3:4', quality: 'auto', n: 1, detail: '', image: ref })
    assert.deepEqual(seen[0].body.subject_reference, [{ type: 'character', image_file: ref }])
    assert.equal(seen[0].body.aspect_ratio, '3:4')
    // Prompts at MiniMax's 1500-char limit fail fast, before any upstream call.
    seen.length = 0
    await assert.rejects(
      host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x'.repeat(1600), size: '1:1', quality: 'auto', n: 1, detail: '' }),
      error => error.code === 'prompt-too-long' && /1500/.test(error.message),
    )
    assert.equal(seen.length, 0)
    // Unsupported panel ratio is rejected locally before any upstream call.
    seen.length = 0
    await assert.rejects(
      host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x', size: '5:7', quality: 'auto', n: 1, detail: '' }),
      error => error.code === 'size-unsupported',
    )
    assert.equal(seen.length, 0)
    // HTTP 200 + non-zero base_resp.status_code surfaces as an upstream rejection.
    reply = () => ({ id: 'req-2', data: null, base_resp: { status_code: 2013, status_msg: 'invalid params, unsupported model: image-99' } })
    await assert.rejects(
      host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x', size: '1:1', quality: 'auto', n: 1, detail: '' }),
      error => error.code === 'upstream-rejected' && /2013/.test(error.message) && /image-99/.test(error.message),
    )
    reply = () => ({ id: 'req-3', data: null, base_resp: { status_code: 2049, status_msg: 'invalid api key' } })
    await assert.rejects(
      host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x', size: '1:1', quality: 'auto', n: 1, detail: '' }),
      error => error.code === 'upstream-unauthorized',
    )
    // The catalog classifies the family so the UI shows the right badge, and a
    // wrong-family model on the same base must NOT hit /image_generation.
    seen.length = 0
    await assert.rejects(
      host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'gpt-image-2', prompt: 'x', size: '1:1', quality: 'auto', n: 1, detail: '' }),
    )
    assert.equal(seen.length, 0, 'non-MiniMax models keep the OpenAI route')
  } finally {
    await new Promise(resolve => minimax.close(resolve))
  }
})

await check('B9c prompt character limits share one source between engine and panel counter', async () => {
  // Only MiniMax documents a limit today; everything else — including
  // unrecognized ids — must report null so the panel hides the counter.
  assert.equal(host.promptCharLimit('image-01'), 1500)
  assert.equal(host.promptCharLimit('minimax-image-01'), 1500)
  assert.equal(host.promptCharLimit('gpt-image-2'), null)
  assert.equal(host.promptCharLimit('doubao-seedream-4.0'), null)
  assert.equal(host.promptCharLimit('totally-unknown'), null)
  // The engine enforces exactly that shared number: 1499 chars pass through
  // to the fake upstream, 1500 fail fast before any network call.
  const seen = []
  const minimax = createServer(async (req, res) => {
    seen.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'r', data: { image_base64: [pngBytes.toString('base64')] }, base_resp: { status_code: 0, status_msg: 'ok' } }))
  })
  await new Promise(resolve => minimax.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${minimax.address().port}/v1`
  try {
    await host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x'.repeat(1499), size: '1:1', quality: 'auto', n: 1, detail: '' })
    assert.equal(seen.length, 1, '1499 chars must reach the upstream')
    await assert.rejects(
      host.generateImage({ apiUrl: base, apiKey: 'mm-key' }, { mode: 'text', model: 'image-01', prompt: 'x'.repeat(1500), size: '1:1', quality: 'auto', n: 1, detail: '' }),
      error => error.code === 'prompt-too-long' && /1500/.test(error.message),
    )
    assert.equal(seen.length, 1, '1500 chars must fail fast without an upstream call')
  } finally {
    await new Promise(resolve => minimax.close(resolve))
  }
})

await check('B10 async two-step providers submit, poll, and flatten URL arrays', async () => {
  const submissions = []
  const polls = new Map()
  const asyncProvider = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (url.pathname === '/v1/images/generations') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const taskId = `task-${submissions.length + 1}`
      submissions.push({
        taskId,
        body,
        authorization: req.headers.authorization,
        modelScopeHeader: req.headers['x-modelscope-async-mode'],
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ status: 'submitted', task_id: taskId }] }))
      return
    }
    if (url.pathname.startsWith('/v1/tasks/')) {
      const taskId = url.pathname.slice('/v1/tasks/'.length)
      const count = (polls.get(taskId) ?? 0) + 1
      polls.set(taskId, count)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (count === 1) {
        res.end(JSON.stringify({ data: { status: 'processing', task_id: taskId } }))
      } else {
        res.end(JSON.stringify({ data: { status: 'completed', task_id: taskId, result: { images: [{ url: [`http://127.0.0.1:${upstreamPort}/image/result.png`, `data:image/png;base64,${pngBytes.toString('base64')}`] }] } } }))
      }
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => asyncProvider.listen(0, '127.0.0.1', resolve))
  const port = asyncProvider.address().port
  try {
    const result = await host.generateImage(
      { apiUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'async-key' },
      { mode: 'text', model: 'gpt-image-2', prompt: 'async image', size: '1:1', quality: 'auto', n: 2, detail: '' },
    )
    assert.equal(submissions.length, 2, 'one upstream task is submitted for each requested image')
    assert.equal(result.images.length, 4, 'each completed task URL array is flattened')
    assert.ok(submissions.every(item => item.authorization === 'Bearer async-key'))
    assert.ok(submissions.every(item => item.modelScopeHeader === undefined), 'ordinary gateways do not receive ModelScope headers')
    assert.ok([...polls.values()].every(count => count >= 2), 'submitted tasks are polled until completed')
  } finally {
    await new Promise(resolve => asyncProvider.close(resolve))
  }
})

for (const [site, path, model] of [
  ['cn', '/', 'Qwen/Qwen-Image-2.1'],
  ['ai', '/', 'qwen-image-2.1'],
  ['ai', '/', 'MiniMax/MiniMax-H3-Image'],
  ['ai', '/v1/', 'krea-community/Krea-2-Turbo'],
]) {
  const origin = `https://api-inference.modelscope.${site}`
  await check(`B10b ModelScope ${site} submits and polls ${model}`, async () => {
    const originalFetch = globalThis.fetch
    const calls = []
    const imageDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input)
      const method = String(init.method ?? 'GET').toUpperCase()
      const headers = new Headers(init.headers)
      calls.push({ url, method, headers, body: typeof init.body === 'string' ? init.body : undefined })
      if (method === 'POST' && url === `${origin}/v1/images/generations`) {
        return new Response(JSON.stringify({ task_id: 'modelscope-task-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'GET' && url === `${origin}/v1/tasks/modelscope-task-1`) {
        return new Response(JSON.stringify({ task_status: 'SUCCEED', output_images: [imageDataUrl] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected ModelScope request: ${method} ${url}`)
    }
    try {
      const result = await host.generateImage(
        { apiUrl: origin + path, apiKey: 'modelscope-key' },
        { mode: 'text', model: 'qwen-image-2.1', upstream: model, prompt: 'a calm lake', size: '1:1', quality: 'auto', n: 1, detail: '' },
      )
      assert.equal(calls.length, 2, 'submission is followed by one successful task poll')
      assert.equal(calls[0].url, `${origin}/v1/images/generations`)
      assert.equal(calls[0].headers.get('x-modelscope-async-mode'), 'true')
      assert.equal(calls[0].headers.get('authorization'), 'Bearer modelscope-key')
      const submitted = JSON.parse(calls[0].body)
      assert.equal(submitted.model, model)
      assert.equal(submitted.prompt, 'a calm lake')
      assert.equal(calls[1].url, `${origin}/v1/tasks/modelscope-task-1`)
      assert.equal(calls[1].headers.get('x-modelscope-task-type'), 'image_generation')
      assert.equal(calls[1].headers.get('authorization'), 'Bearer modelscope-key')
      assert.equal(result.images.length, 1)
      assert.equal(result.images[0].b64, pngBytes.toString('base64'))
      assert.equal(result.images[0].mime, 'image/png')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
}

await check('B11 async provider failures surface the remote error', async () => {
  const asyncProvider = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/v1/images/generations') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { status: 'submitted', task_id: 'failed-task' } }))
      return
    }
    if (url.pathname === '/v1/tasks/failed-task') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { status: 'failed', error: { message: 'content rejected' } } }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => asyncProvider.listen(0, '127.0.0.1', resolve))
  const port = asyncProvider.address().port
  try {
    await assert.rejects(
      host.generateImage(
        { apiUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'async-key' },
        { mode: 'text', model: 'gpt-image-2', prompt: 'bad', size: '1:1', quality: 'auto', n: 1, detail: '' },
      ),
      /content rejected/,
    )
  } finally {
    await new Promise(resolve => asyncProvider.close(resolve))
  }
})

await check('B12 async provider cancellation aborts polling', async () => {
  let pollCount = 0
  const asyncProvider = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/v1/images/generations') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ status: 'submitted', task_id: 'cancel-task' }] }))
      return
    }
    if (url.pathname === '/v1/tasks/cancel-task') {
      pollCount += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { status: 'processing', task_id: 'cancel-task' } }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => asyncProvider.listen(0, '127.0.0.1', resolve))
  const port = asyncProvider.address().port
  const controller = new AbortController()
  try {
    const pending = host.generateImage(
      { apiUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'async-key' },
      { mode: 'text', model: 'gpt-image-2', prompt: 'cancel', size: '1:1', quality: 'auto', n: 1, detail: '' },
      { signal: controller.signal },
    )
    await new Promise(resolve => setTimeout(resolve, 80))
    controller.abort()
    await assert.rejects(pending)
    assert.ok(pollCount >= 1)
  } finally {
    await new Promise(resolve => asyncProvider.close(resolve))
  }
})
// ------------------------------------------------- C. routes over real HTTP
const stored = new Map() // namespace -> user section
const seam = {
  writable: true,
  describe({ redactSecrets } = {}) {
    const value = { enabled: true, announceToAgent: true, apiUrl: 'http://upstream/v1', apiKey: 'sk-secret' }
    const user = stored.get('imagegen')
    const merged = { ...value, ...user }
    const view = {
      ns: 'imagegen',
      value: redactSecrets ? { ...merged, apiKey: undefined } : merged,
      revision: stored.get('rev') ?? 0,
      ...user !== undefined ? { user: redactSecrets ? { ...user, apiKey: undefined } : user } : {},
      applies: 'live',
      ...redactSecrets ? { secrets: [{ path: ['apiKey'], set: (user?.apiKey ?? '') !== '' }] } : {},
    }
    return [view]
  },
  async mutate(ns, ops, expectedRevision) {
    assert.equal(String(ns), 'imagegen')
    const current = { ...(stored.get('imagegen') ?? {}) }
    for (const op of ops) {
      if (op.op === 'set') current[op.path[0]] = op.value
      else if (op.op === 'unset') delete current[op.path[0]]
    }
    stored.set('imagegen', current)
    stored.set('rev', (stored.get('rev') ?? 0) + 1)
  },
}
const subscriptionStatuses = {
  'chatgpt-sub': { state: 'logged-out' },
  'grok-sub': { state: 'logged-in', email: 'grok@example.test' },
  'google-sub': { state: 'logged-out' },
  'openrouter-sub': { state: 'logged-out' },
}
let subscriptionGenerateCalls = 0
const subscriptionFake = {
  async loginStatus(vendor) {
    const provider = vendor === 'codex' ? 'chatgpt-sub' : vendor === 'antigravity' ? 'google-sub' : vendor === 'openrouter' ? 'openrouter-sub' : 'grok-sub'
    return subscriptionStatuses[provider]
  },
  async beginLogin(vendor) { return { url: `https://auth.example.test/${vendor}`, ...vendor === 'grok' ? { code: 'ABCD-EFGH' } : {} } },
  lastLoginError() { return undefined },
  async completeLogin(vendor, input) {
    assert.equal(vendor, 'openrouter')
    assert.equal(input, 'http://127.0.0.1:56231/oauth/callback?code=manual&state=manual-state')
    subscriptionStatuses['openrouter-sub'] = { state: 'logged-in', email: 'openrouter@example.test' }
  },
  async logout(vendor) {
    const provider = vendor === 'codex' ? 'chatgpt-sub' : vendor === 'antigravity' ? 'google-sub' : vendor === 'openrouter' ? 'openrouter-sub' : 'grok-sub'
    subscriptionStatuses[provider] = { state: 'logged-out' }
  },
  async generate(options) {
    subscriptionGenerateCalls += 1
    assert.equal(options.vendor, 'grok')
    assert.equal(options.prompt, 'subscription cat')
    return [{ b64_json: pngBytes.toString('base64') }]
  },
}
const persistedHistory = []
let persistedFavorites = []
const history = {
  async list() { return persistedHistory },
  async append(entry) {
    const wire = {
      ...entry,
      images: entry.images.map((image, index) => ({
        url: `/api/dsh-imagegen/history/image/${entry.id}-${index}.png`,
        mime: image.mime,
        ...(image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt }),
        ...(image.durationMs === undefined ? {} : { durationMs: image.durationMs }),
      })),
    }
    persistedHistory.unshift(wire)
    return persistedHistory
  },
  async remove(id) {
    const index = persistedHistory.findIndex(entry => entry.id === id)
    if (index >= 0) persistedHistory.splice(index, 1)
    return persistedHistory
  },
  async removeMany(ids) {
    const targets = new Set(ids)
    for (let index = persistedHistory.length - 1; index >= 0; index -= 1) {
      if (targets.has(persistedHistory[index].id)) persistedHistory.splice(index, 1)
    }
    return persistedHistory
  },
  async clear() {
    persistedHistory.splice(0)
    return persistedHistory
  },
  async readImage() { return undefined },
}
const templateImage = Buffer.from('template-image')
let templateRefreshes = 0
const templateSamples = []
const templates = {
  async list(sourceId) {
    return {
      sourceId,
      cases: [{
        id: 1,
        title: 'Poster template',
        prompt: 'Create a bright product poster',
        category: 'Posters & Typography',
        categoryZh: '海报与排版',
        styles: [],
        scenes: [],
        sourceLabel: '@author',
        sourceUrl: 'https://example.test/author',
        githubUrl: 'https://example.test/repo#1',
        image: 'case1.png',
        featured: true,
      }],
      total: 1,
      origin: 'bundled',
      repository: 'example/templates',
      fetchedAt: '2026-08-19T00:00:00.000Z',
    }
  },
  async refresh(sourceId) {
    templateRefreshes += 1
    return { sourceId, total: 1, fetchedAt: '2026-08-19T00:00:01.000Z' }
  },
  async sample(count) {
    templateSamples.push(count)
    return [{ sourceId: 'vibeui', case: { id: 1, title: 'Poster template', prompt: 'Create a bright product poster', category: 'Posters & Typography', categoryZh: '海报与排版', styles: [], scenes: [], sourceLabel: '@author', sourceUrl: '', githubUrl: '', image: '', featured: false } }]
  },
  async readImage(sourceId, file) {
    return sourceId === 'vibeui' && file === 'case1.png' ? { data: templateImage, mime: 'image/png' } : undefined
  },
}
const favorites = {
  async list() { return [...persistedFavorites] },
  async add(sourceId, item) {
    const key = `${sourceId}:${item.id}`
    const entry = { key, sourceId, savedAt: '2026-08-19T00:00:02.000Z', case: item }
    persistedFavorites = [entry, ...persistedFavorites.filter(favorite => favorite.key !== key)]
    return [...persistedFavorites]
  },
  async remove(key) {
    persistedFavorites = persistedFavorites.filter(favorite => favorite.key !== key)
    return [...persistedFavorites]
  },
}
const agentPreviewImage = Buffer.from('agent-preview-image')
const agentPreviewRef = {
  attachmentId: `sha256:${'a'.repeat(64)}`,
  mediaType: 'image/png',
  bytes: agentPreviewImage.length,
  width: 1,
  height: 1,
}
const attachments = {
  async readImage(ref) {
    assert.equal(ref.attachmentId, agentPreviewRef.attachmentId)
    assert.equal(ref.mediaType, agentPreviewRef.mediaType)
    assert.equal(ref.bytes, agentPreviewRef.bytes)
    return { ref: agentPreviewRef, data: agentPreviewImage }
  },
  async saveImage(input) {
    return {
      attachmentId: `sha256:${'b'.repeat(64)}`,
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      name: input.name,
    }
  },
}
const pendingConversationImages = new Map()
let storageProbeEndpoint = ''
let heavySkillAllowed = true
const skillRunRoot = join(tmpdir(), `dsh-imagegen-smoke-${process.pid}`)
mkdirSync(skillRunRoot, { recursive: true })
/** ---------------------------------------------------------------- canvas ---
 * In-memory canvas + file store standing in for CanvasStore, plus a scripted
 * chat model and skill registry so the skill runner can run end to end. */
const canvasDocuments = new Map()
const canvasFiles = new Map()
const canvasBlobs = new Map()
let canvasFileSeq = 0
let chatCalls = 0
let chatReply = 'polished text by model'
const skillRegistrySkills = []
const recordCanvasFile = (data, mime, name) => {
  canvasFileSeq += 1
  const assetId = `file${canvasFileSeq.toString().padStart(4, '0')}`
  const extension = name.includes('.') ? name.split('.').pop() : 'bin'
  const fileName = `${assetId}.${extension}`
  canvasFiles.set(assetId, { name, mime })
  canvasBlobs.set(fileName, { data: Buffer.from(data), mime })
  return {
    assetId,
    url: `/api/dsh-imagegen/canvas/asset/${fileName}`,
    mime,
    bytes: data.length,
    width: 0,
    height: 0,
    origin: 'upload',
    kind: 'file',
    name,
  }
}
const canvasBackend = {
  async read(id) { return canvasDocuments.get(id) },
  async readAsset(file) { return canvasBlobs.get(file) },
  async readAssets(refs) {
    const found = new Map()
    for (const ref of refs) {
      const extension = (ref.name ?? '').includes('.') ? ref.name.split('.').pop() : 'bin'
      const blob = canvasBlobs.get(`${ref.assetId}.${extension}`)
      if (blob !== undefined) found.set(ref.assetId, blob)
    }
    return found
  },
  async materialize(ref, targetPath) {
    const found = await canvasBackend.readAssets([ref])
    const blob = found.get(ref.assetId)
    if (blob === undefined) throw new Error(`missing asset ${ref.assetId}`)
    writeFileSync(targetPath, blob.data)
  },
  async putFile(input) { return recordCanvasFile(input.data, input.mime, input.name) },
}
let heavyRunsStarted = 0
/** Isolated skill library root for the install/remove cases. */
const skillLibraryRoot = mkdtempSync(join(tmpdir(), 'dsh-imagegen-smoke-skills-'))
/** Isolated local skill root the canvas registry adapter falls back to. */
const skillRegistryRoot = mkdtempSync(join(tmpdir(), 'dsh-imagegen-smoke-registry-'))
const canvasSkillRunner = new host.SkillRunner({
  backend: {
    canvas: canvasBackend,
    chat: {
      async complete() {
        chatCalls += 1
        return chatReply
      },
    },
  },
  enabled: () => true,
  heavyEnabled: () => heavySkillAllowed,
  allowlist: () => [],
  runRoot: () => skillRunRoot,
  heavyTimeoutMs: () => 30_000,
  dataRoot: () => skillRunRoot,
})
// The canvas reads the local library beside the host registry: on the Web
// surface a preset owns local discovery, so an unscoped `ctx.skills.list()` sees
// no installed skill at all. The fake above stands in for that empty answer.
canvasSkillRunner.attach({
  registry: host.createSkillRegistryBackend({
    async list() { return skillRegistrySkills },
    async get(name) {
      const found = skillRegistrySkills.find(skill => skill.name === name)
      return found === undefined ? undefined : { name, content: `# ${name}\nDo the thing.` }
    },
  }, { root: () => skillRegistryRoot }),
  agents: {
    available: () => true,
    async create(options) {
      heavyRunsStarted += 1
      return {
        session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: 'heavy done' }] }] },
        followup() {},
        async whenIdle() {
          // Publish the artifact the way a real skill would: into the run's
          // output directory the runner handed the agent.
          const outputDir = join(options.cwd, 'output')
          mkdirSync(outputDir, { recursive: true })
          writeFileSync(join(outputDir, 'deck.pptx'), Buffer.from('pptx-bytes'))
        },
        cancel() {},
        async dispose() {},
      }
    },
  },
})
/** The skill-library backend the route family sees (kept by name so the config
 *  routes can be exercised with a scripted backend). */
const skillLibraryFake = {
  async list() {
    return await host.listLibrary({ root: skillLibraryRoot, networkAvailable: false })
  },
  async install(request) {
    const installed = []
    const failed = []
    let message
    for (const source of request.sources ?? []) {
      try { installed.push(host.classifySource(source).kind) }
      catch (error) { failed.push({ source, message: String(error.message) }) }
    }
    if (request.asset !== undefined) {
      // The upload route stores into the real canvas store, so read it back
      // the same way the plugin does.
      const found = await host.canvasStore.readAssets([request.asset])
      const blob = found.get(request.asset.assetId)
      if (blob === undefined) message = 'missing upload'
      else {
        try {
          installed.push(await host.installFromArchive(blob.data, skillLibraryRoot, request.name ?? 'skill', request.force === true))
        } catch (error) { message = String(error.message) }
      }
    }
    return {
      ok: installed.length > 0,
      installed,
      failed,
      library: await host.listLibrary({ root: skillLibraryRoot, networkAvailable: false }),
      ...message === undefined ? {} : { message },
    }
  },
  async remove(name) {
    try {
      await host.removeSkill(name, skillLibraryRoot)
      return { ok: true, library: await host.listLibrary({ root: skillLibraryRoot, networkAvailable: false }) }
    } catch (error) {
      return { ok: false, library: await host.listLibrary({ root: skillLibraryRoot, networkAvailable: false }), message: String(error.message) }
    }
  },
}
const presenceStore = new host.CanvasPresence()
const canvasPresenceDocument = {
  version: 2,
  id: 'agent-canvas',
  title: 'Agent canvas',
  revision: 1,
  viewport: { x: 0, y: 0, k: 1 },
  background: 'blank',
  nodes: [{
    id: 'selected-image',
    type: 'image',
    title: 'Selected image',
    x: 10,
    y: 20,
    width: 240,
    height: 180,
    metadata: {
      status: 'success',
      asset: { assetId: 'selected.png', url: '/api/dsh-imagegen/canvas/asset/selected.png', mime: 'image/png', bytes: pngBytes.length, width: 1, height: 1, origin: 'upload', name: 'selected.png' },
    },
  }],
  connections: [],
  createdAt: 1,
  updatedAt: 1,
}
const routes = host.makeRoutes({
  settings: seam,
  settingsNamespace: 'imagegen',
  subscriptions: subscriptionFake,
  presence: presenceStore,
  resolve: () => ({ apiUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test' }),
  // The card sends an unsaved draft; the route must resolve through it.
  resolvePrompt: (override) => ({
    apiUrl: override?.apiUrl ?? `http://127.0.0.1:${upstreamPort}/v1`,
    apiKey: override?.apiKey ?? 'sk-test',
    model: 'chat-test',
    origin: 'custom',
  }),
  history,
  templates,
  favorites,
  resolveStorage: () => ({ endpoint: storageProbeEndpoint, region: 'ap-guangzhou', accessKey: 'AKID-test', secretKey: 'secret-test', prefix: 'dsh-imagegen' }),
  attachments,
  pendingConversationImages,
  skills: canvasSkillRunner,
  skillLibrary: skillLibraryFake,
})
const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? '/', 'http://x').pathname
  const route = routes.find(r => r.kind === 'exact'
    ? r.path === pathname
    : pathname === r.path || pathname.startsWith(`${r.path}/`))
  if (route === undefined) {
    res.writeHead(404)
    res.end()
    return
  }
  route.handler(req, res).catch(error => {
    res.writeHead(500)
    res.end(String(error))
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const post = async (path, body, headers = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    throw new Error(`HTTP ${response.status} returned non-JSON body: ${text || '<empty>'}`)
  }
}

await check('C0b prompt enhance strips reasoning-model <think> blocks', async () => {
  // Closed think block: only the visible answer may reach the prompt box.
  const leak = await post('/api/dsh-imagegen/prompt-enhance', { prompt: 'think leak' })
  assert.equal(leak.status, 200)
  assert.equal(leak.body.ok, true)
  assert.equal(leak.body.prompt, 'A lighthouse at dusk over a stormy sea.')
  // Dangling unclosed <think>: everything after it is reasoning, so the
  // enhancer must fail loudly instead of returning the raw reasoning text.
  const dangling = await post('/api/dsh-imagegen/prompt-enhance', { prompt: 'dangling think' })
  assert.equal(dangling.body.ok, false)
  assert.match(dangling.body.message, /only reasoning content/)
  // Clean content passes through untouched.
  const clean = await post('/api/dsh-imagegen/prompt-enhance', { prompt: 'clean please' })
  assert.equal(clean.body.prompt, 'A calm meadow under morning light.')
  const polished = await post('/api/dsh-imagegen/prompt-enhance', { prompt: 'clean please', mode: 'polish' })
  assert.equal(polished.body.ok, true)
  assert.equal(polished.body.prompt, 'A calm meadow under morning light.')
})

await check('C0c canvas layer decomposition parses a fenced vision plan and clamps it', async () => {
  // Unit: the normalizer accepts the documented shape, drops degenerate boxes,
  // clamps rectangles into the frame, orders background first and de-dupes it.
  assert.equal(host.normalizeLayerPlan({ layers: [] }), undefined)
  assert.equal(host.normalizeLayerPlan({ nope: 1 }), undefined)
  assert.equal(host.normalizeLayerPlan({ layers: [{ kind: 'object' }] }), undefined, 'an object layer without a rect is dropped')
  const clamped = host.normalizeLayerPlan({
    layers: [
      { kind: 'text', label: '  title  ', rect: { x: 0.9, y: 0.9, width: 0.5, height: 0.5 }, text: ' hi ' },
      { kind: 'text', label: 'no text', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
    ],
  })
  assert.deepEqual(clamped.layers, [{ kind: 'text', label: 'title', rect: { x: 0.9, y: 0.9, width: 0.1, height: 0.1 }, text: 'hi' }])
  const ordered = host.normalizeLayerPlan([
    { kind: 'object', label: 'b', rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } },
    { kind: 'background', label: 'bg' },
    { kind: 'background', label: 'bg2' },
  ])
  assert.deepEqual(ordered.layers.map(layer => layer.kind), ['background', 'object'])
  assert.equal(ordered.layers[0].rect, undefined, 'the background layer carries no rect')

  // Route: the browser sends one data URL, the host answers with the plan.
  const plan = await post('/api/dsh-imagegen/canvas/layers', { image: `data:image/png;base64,${pngBytes.toString('base64')}` })
  assert.equal(plan.body.ok, true, JSON.stringify(plan.body))
  assert.deepEqual(plan.body.plan.layers.map(layer => layer.kind), ['background', 'object', 'text'])
  assert.equal(plan.body.plan.layers[2].text, '夏日限定')
  assert.equal(plan.body.plan.layers[2].color, '#ffee00', 'hex colors are normalized to lower case')
  assert.deepEqual(plan.body.plan.layers[1].rect, { x: 0.3, y: 0.25, width: 0.3, height: 0.6 })

  const missing = await post('/api/dsh-imagegen/canvas/layers', {})
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, 'bad-request')
  // A channel without a vision chat model fails with an actionable message.
  await assert.rejects(
    host.analyzeLayers({ apiUrl: '', apiKey: '', model: '' }, `data:image/png;base64,${pngBytes.toString('base64')}`),
    /提示词增强/,
  )
})

await check('C1 settings describe serves the redacted namespace', async () => {
  const { status, body } = await post('/api/dsh-imagegen/settings/describe', {})
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.value.writable, true)
  assert.equal(body.value.namespaces.length, 1)
  const view = body.value.namespaces[0]
  assert.equal(view.ns, 'dsh-imagegen')
  assert.equal(view.value.apiUrl, 'http://upstream/v1')
  assert.equal(view.value.apiKey, undefined)
  assert.deepEqual(view.secrets, [{ path: ['apiKey'], set: false }])
})

await check('C1b prompt model detection names its source and honors the settings-card draft', async () => {
  const listed = await post('/api/dsh-imagegen/prompt-enhance/models', {})
  assert.equal(listed.body.ok, true, JSON.stringify(listed.body))
  assert.ok(Array.isArray(listed.body.models))
  assert.equal(listed.body.source.origin, 'custom')
  assert.equal(listed.body.source.apiUrl, `http://127.0.0.1:${upstreamPort}/v1`)
  // The card's unsaved draft is what the request uses, so detection works
  // before a save (the regression this check exists for).
  const draft = await post('/api/dsh-imagegen/prompt-enhance/models', {
    apiUrl: `http://127.0.0.1:${upstreamPort}/v1/`,
  })
  assert.equal(draft.body.ok, true, JSON.stringify(draft.body))
  assert.deepEqual(draft.body.models, listed.body.models)
  assert.equal(draft.body.source.apiUrl, `http://127.0.0.1:${upstreamPort}/v1/`)
})

await check('C2 settings mutate writes + redacts the key', async () => {
  const { body } = await post('/api/dsh-imagegen/settings/mutate', {
    ns: 'dsh-imagegen',
    ops: [{ op: 'set', path: ['apiKey'], value: 'sk-new' }],
    expectedRevision: 0,
  })
  assert.equal(body.ok, true)
  assert.equal(body.value.secrets.find(s => s.path[0] === 'apiKey').set, true)
  assert.equal(body.value.value.apiKey, undefined)
  assert.equal(stored.get('imagegen').apiKey, 'sk-new')
})

await check('C2b subscription status/login routes keep tokens host-side', async () => {
  const status = await post('/api/dsh-imagegen/subscription/status', {})
  assert.equal(status.body.ok, true)
  assert.equal(status.body.statuses['grok-sub'].state, 'logged-in')
  assert.equal(status.body.statuses['grok-sub'].email, 'grok@example.test')
  assert.equal(status.body.statuses['chatgpt-sub'].state, 'logged-out')
  assert.equal(status.body.statuses['openrouter-sub'].state, 'logged-out')
  const login = await post('/api/dsh-imagegen/subscription/login', { provider: 'chatgpt-sub' })
  assert.equal(login.body.ok, true)
  assert.equal(login.body.url, 'https://auth.example.test/codex')
  const logout = await post('/api/dsh-imagegen/subscription/login', { provider: 'grok-sub', action: 'logout' })
  assert.equal(logout.body.ok, true)
  assert.equal(subscriptionStatuses['grok-sub'].state, 'logged-out')
  const complete = await post('/api/dsh-imagegen/subscription/login', { provider: 'openrouter-sub', action: 'complete', input: 'http://127.0.0.1:56231/oauth/callback?code=manual&state=manual-state' })
  assert.equal(complete.body.ok, true)
  assert.equal(subscriptionStatuses['openrouter-sub'].state, 'logged-in')
})

await check('C2c subscription runtime generates without an API key', async () => {
  const runtime = new host.ImageGenerationRuntime(
    () => ({
      channels: [{
        id: 'grok-sub',
        preset: 'grok-subscription',
        name: 'Grok 订阅',
        apiUrl: '',
        apiKey: '',
        apiUrlFull: false,
        auth: 'subscription',
        subscription: 'grok-sub',
        models: [{ alias: 'grok-imagine-image-2.0', id: 'grok-imagine-image-2.0' }],
      }],
      defaultChannelId: 'grok-sub',
    }),
    { append: async () => [] },
    subscriptionFake,
  )
  const result = await runtime.run({ mode: 'text', model: 'grok-imagine-image-2.0', prompt: 'subscription cat', size: '1024x1024', quality: 'auto', n: 1, detail: '', channelId: 'grok-sub' })
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].mime, 'image/png')
  assert.equal(subscriptionGenerateCalls, 1)
})

await check('C2d OpenRouter OAuth image request uses the hosted credential', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${pngBytes.toString('base64')}` } }] } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const manager = new host.SubscriptionManager({
      get(name) {
        assert.equal(name, 'credentials')
        return {
          async resolve(ref) {
            assert.equal(ref, 'DSH_IMAGEGEN_OPENROUTER_OAUTH_1')
            return { value: JSON.stringify({ accessToken: 'openrouter-key', refreshToken: '', expiresAt: Number.MAX_SAFE_INTEGER, label: 'OpenRouter', email: '', accountId: '' }) }
          },
        }
      },
    })
    const images = await manager.generate({ vendor: 'openrouter', prompt: 'openrouter cat' })
    assert.equal(images.length, 1)
    assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions')
    assert.equal(calls[0].init.headers.authorization, 'Bearer openrouter-key')
    const body = JSON.parse(String(calls[0].init.body))
    assert.equal(body.model, 'google/gemini-3-pro-image')
    assert.deepEqual(body.modalities, ['image'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

await check('C2e Grok device polling continues through authorization_pending', async () => {
  const originalFetch = globalThis.fetch
  const credentialStore = new Map()
  let tokenPolls = 0
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url === 'https://auth.x.ai/oauth2/device/code') {
        return new Response(JSON.stringify({
          device_code: 'device-code',
          user_code: 'ABCD-EFGH',
          verification_uri_complete: 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH',
          interval: 1,
          expires_in: 10,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://auth.x.ai/oauth2/token') {
        tokenPolls += 1
        if (tokenPolls === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending', error_description: 'User has not yet authorized' }), { status: 400, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ access_token: 'grok-access', refresh_token: 'grok-refresh', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected Grok test URL: ${url}`)
    }
    const manager = new host.SubscriptionManager({
      get(name) {
        assert.equal(name, 'credentials')
        return {
          async resolve(ref) {
            const value = credentialStore.get(ref)
            return value === undefined ? undefined : { value }
          },
          async set(ref, value) { credentialStore.set(ref, value) },
          async unset(ref) { credentialStore.delete(ref) },
        }
      },
    })
    const login = await manager.beginLogin('grok')
    assert.equal(login.code, 'ABCD-EFGH')
    const ref = host.subscriptionOauthRef('grok')
    assert.ok(await waitUntil(() => credentialStore.has(ref), 4000), 'Grok polling did not finish after authorization')
    assert.equal(tokenPolls, 2)
    assert.equal(manager.lastLoginError('grok'), undefined)
    assert.equal((await manager.loginStatus('grok')).state, 'logged-in')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await check('C3 generate route persists history server-side and enforces loopback fence', async () => {
  const { status, body } = await post('/api/dsh-imagegen/generate', {
    mode: 'text', model: 'gpt-image-2', prompt: 'a cat', size: '1:1', quality: '4k', n: 1, detail: 'standard',
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.images.length, 2)
  assert.ok(body.images.every(image => Number.isFinite(image.durationMs) && image.durationMs >= 0), '#66: generated images carry a completed duration')
  assert.equal(persistedHistory.length, 1, 'history is written before the response reaches the browser')
  assert.equal(persistedHistory[0].prompt, 'a cat')
  assert.equal(persistedHistory[0].images.length, 2)
  assert.equal(body.history.length, 1)
  assert.equal(body.history[0].images[0].durationMs, body.images[0].durationMs, '#66: history preserves the generation clock')
  const removedMany = await post('/api/dsh-imagegen/history/remove', { ids: [body.history[0].id, 'missing-id'] })
  assert.equal(removedMany.body.ok, true)
  assert.equal(removedMany.body.entries.length, 0, 'batch removal accepts ids and ignores missing entries')
  const missing = await post('/api/dsh-imagegen/generate', { mode: 'text', model: 'gpt-image-2', prompt: '  ', size: 'auto', quality: 'auto', n: 1, detail: '' })
  assert.equal(missing.body.ok, false)
  assert.match(missing.body.message, /prompt is required/)
  // Non-loopback fence: a raw request carrying a foreign Host header must be
  // refused (undici forbids overriding Host on fetch, so go raw).
  const foreignStatus = await new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/api/dsh-imagegen/generate',
      method: 'POST',
      headers: { host: 'evil.example.com', 'content-type': 'application/json' },
    }, res => { resolve(res.statusCode) }, reject)
    request.end('{}')
  })
  assert.equal(foreignStatus, 403)
})

await check('C3b diagnostics routes read back and clear the retained attempts (#38)', async () => {
  // The panel reads this route after a failure; the record has to survive the
  // HTTP hop unchanged and stay redacted.
  host.clearDiagnostics()
  const clearedOnce = await post('/api/dsh-imagegen/diagnostics/list', {})
  assert.equal(clearedOnce.body.ok, true)
  assert.equal(clearedOnce.body.entries.length, 0, 'a fresh buffer is empty')

  // Produce a real failed attempt through the engine, then read it back.
  host.recordDiagnostic({
    phase: 'generate',
    channel: 'SmokeChannel',
    model: 'gpt-image-2',
    mode: 'text',
    url: 'https://api.example.test/v1/images/generations',
    method: 'POST',
    status: 404,
    errorCode: 'ENOTFOUND',
    failureCode: 'upstream-rejected',
    message: 'model not found',
    bodyExcerpt: '{"error":"no such route"}',
    durationMs: 42,
    hadAuth: true,
  })
  const listed = await post('/api/dsh-imagegen/diagnostics/list', {})
  assert.equal(listed.body.ok, true)
  assert.equal(listed.body.entries.length, 1)
  const entry = listed.body.entries[0]
  assert.equal(entry.channel, 'SmokeChannel')
  assert.equal(entry.url, 'https://api.example.test/v1/images/generations', 'the URL the engine called reaches the panel')
  assert.equal(entry.status, 404)
  assert.equal(entry.errorCode, 'ENOTFOUND')
  assert.equal(entry.durationMs, 42)
  assert.equal(entry.hadAuth, true, 'the panel learns THAT a key was sent, never the key')

  // A secret must not survive the round trip: the store redacts on record.
  host.recordDiagnostic({
    phase: 'generate',
    channel: 'SmokeChannel',
    model: 'gpt-image-2',
    mode: 'text',
    url: 'https://api.example.test/v1/images/generations',
    method: 'POST',
    failureCode: 'upstream-unreachable',
    message: 'failed with Authorization: Bearer {{API_KEY_2iip3dvh}}',
    bodyExcerpt: '{"apiKey":"{{API_KEY_2iip3dvh}}"}',
    durationMs: 1,
    hadAuth: true,
  })
  const withSecret = await post('/api/dsh-imagegen/diagnostics/list', {})
  const serialized = JSON.stringify(withSecret.body)
  assert.equal(serialized.includes('{{API_KEY_2iip3dvh}}'), false, 'no credential survives to the client')
  assert.match(serialized, /<redacted/, 'the redaction marker is present instead')

  const cleared = await post('/api/dsh-imagegen/diagnostics/clear', {})
  assert.equal(cleared.body.ok, true)
  const afterClear = await post('/api/dsh-imagegen/diagnostics/list', {})
  assert.equal(afterClear.body.entries.length, 0, 'the Clear action empties the record')
})

await check('C4 comparison tasks run in parallel and share comparison history metadata', async () => {
  const comparisonId = 'smoke-comparison'
  const request = { mode: 'text', model: 'gpt-image-2', prompt: 'parallel one', size: '1:1', quality: '4k', n: 1, detail: 'standard', comparisonId, comparisonModels: ['gpt-image-2', 'grok-imagine-image'] }
  const first = await post('/api/dsh-imagegen/tasks/submit', request)
  const second = await post('/api/dsh-imagegen/tasks/submit', { ...request, model: 'grok-imagine-image', prompt: 'parallel two' })
  assert.equal(first.body.ok, true)
  assert.equal(second.body.ok, true)
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const listed = await post('/api/dsh-imagegen/tasks/list', {})
    const ids = [first.body.task.id, second.body.task.id]
    if (ids.every(id => listed.body.tasks.find(task => task.id === id)?.status === 'completed')) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(maxGenerationRequests >= 2, 'comparison requests must overlap at the upstream')
  const comparisonEntries = persistedHistory.filter(entry => entry.comparisonId === comparisonId)
  assert.equal(comparisonEntries.length, 2)
  assert.deepEqual(comparisonEntries[0].comparisonModels, ['gpt-image-2', 'grok-imagine-image'])
})

await check('C4b task polling stays lightweight and hydrates completed results on demand', async () => {
  const image = `data:image/png;base64,${pngBytes.toString('base64')}`
  const submitted = await post('/api/dsh-imagegen/tasks/submit', {
    mode: 'edit', model: 'gpt-image-2', prompt: 'edit this lightweight task payload', size: '3:2', quality: '4k', n: 1, detail: '',
    image, refName: 'reference.png',
  })
  assert.equal(submitted.body.ok, true, JSON.stringify(submitted.body))
  let summary
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const listed = await post('/api/dsh-imagegen/tasks/list', {})
    summary = listed.body.tasks.find(task => task.id === submitted.body.task.id)
    if (summary?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(summary?.status, 'completed')
  assert.equal(summary.result, undefined)
  assert.equal(summary.resultAvailable, true)
  assert.equal(summary.request.image, undefined)
  assert.equal(summary.request.images, undefined)

  const hydrated = await post('/api/dsh-imagegen/tasks/get', { id: submitted.body.task.id })
  assert.equal(hydrated.body.ok, true)
  assert.equal(hydrated.body.task.request.image, image)
  assert.ok(hydrated.body.task.result.images.length > 0)
  const missing = await post('/api/dsh-imagegen/tasks/get', { id: 'missing-task' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, 'not-found')
})
await check('C5 image model discovery and configured-model allow-list work', async () => {
  const discovered = await post('/api/dsh-imagegen/image-models', {})
  assert.equal(discovered.body.ok, true)
  assert.deepEqual(discovered.body.models, ['glm-image', 'gpt-image-2', 'grok-imagine-image'])
  const chatDiscovered = await post('/api/dsh-imagegen/image-models', {
    apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
    apiKey: 'sk-test',
    apiUrlFull: true,
    protocol: 'auto',
  })
  assert.equal(chatDiscovered.body.ok, true)
  assert.deepEqual(chatDiscovered.body.models, ['glm-image', 'gpt-image-2', 'grok-imagine-image'])
  const fallbackDiscovered = await post('/api/dsh-imagegen/image-models', {
    apiUrl: `http://127.0.0.1:${upstreamPort}`,
    apiKey: 'sk-test',
    protocol: 'auto',
  })
  assert.equal(fallbackDiscovered.body.ok, true, JSON.stringify(fallbackDiscovered.body))
  assert.deepEqual(fallbackDiscovered.body.models, ['glm-image', 'gpt-image-2', 'grok-imagine-image'])
  const presets = await post('/api/dsh-imagegen/presets', {})
  assert.equal(presets.body.ok, true)
  assert.deepEqual(presets.body.presets.find(preset => preset.id === 'openai-official').models, [{ alias: 'gpt-image-2.5', id: 'gpt-image-2.5' }, { alias: 'gpt-image-2', id: 'gpt-image-2' }])
  assert.deepEqual(presets.body.presets.find(preset => preset.id === 'zhipu-official').models, [{ alias: 'glm-image', id: 'glm-image' }])
  const rejected = await post('/api/dsh-imagegen/tasks/submit', {
    mode: 'text', model: 'not-configured', prompt: 'a cat', size: 'auto', quality: 'auto', n: 1, detail: '',
  })
  assert.equal(rejected.body.ok, false)
  assert.equal(rejected.body.code, 'image-model-not-configured')
})

await check('C6 template routes are source-scoped, refresh per source, and proxy only known images', async () => {
  const { body: list } = await post('/api/dsh-imagegen/templates/list', { source: 'vibeui' })
  assert.equal(list.ok, true)
  assert.equal(list.sourceId, 'vibeui')
  assert.equal(list.total, 1)
  assert.equal(list.cases[0].prompt, 'Create a bright product poster')

  const { body: refreshed } = await post('/api/dsh-imagegen/templates/refresh', { source: 'vibeui' })
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.sourceId, 'vibeui')
  assert.equal(refreshed.total, 1)
  assert.equal(templateRefreshes, 1)

  // Unknown sources are rejected before the backend is touched.
  const badSource = await post('/api/dsh-imagegen/templates/list', { source: 'nope' })
  assert.equal(badSource.body.ok, false)
  assert.equal(badSource.body.code, 'templates-source-unknown')
  assert.equal(templateRefreshes, 1)

  const image = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/templates/image/vibeui/case1.png`)
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), templateImage)
  const unknown = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/templates/image/vibeui/not-allowed.png`)
  assert.equal(unknown.status, 404)
  // Legacy single-segment image paths are gone: the source id is required.
  const legacy = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/templates/image/case1.png`)
  assert.equal(legacy.status, 404)
  const badPool = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/templates/image/canghe/case1.png`)
  assert.equal(badPool.status, 404)
})

await check('C6b template favorites persist host-side and round-trip', async () => {
  const empty = await post('/api/dsh-imagegen/templates/favorites/list', {})
  assert.equal(empty.body.ok, true)
  assert.deepEqual(empty.body.favorites, [])

  const item = {
    id: 1,
    title: 'Poster template',
    prompt: 'Create a bright product poster',
    category: 'Posters & Typography',
    categoryZh: '海报与排版',
    styles: [],
    scenes: [],
    sourceLabel: '@author',
    sourceUrl: 'https://example.test/author',
    githubUrl: 'https://example.test/repo#1',
    image: 'case1.png',
    featured: true,
  }
  const added = await post('/api/dsh-imagegen/templates/favorites/add', { source: 'vibeui', case: item })
  assert.equal(added.body.ok, true)
  assert.equal(added.body.favorites.length, 1)
  assert.equal(added.body.favorites[0].key, 'vibeui:1')
  assert.equal(added.body.favorites[0].case.prompt, item.prompt)

  const invalid = await post('/api/dsh-imagegen/templates/favorites/add', { source: 'nope', case: item })
  assert.equal(invalid.body.ok, false)

  const relisted = await post('/api/dsh-imagegen/templates/favorites/list', {})
  assert.equal(relisted.body.favorites.length, 1)

  const removed = await post('/api/dsh-imagegen/templates/favorites/remove', { key: 'vibeui:1' })
  assert.equal(removed.body.ok, true)
  assert.deepEqual(removed.body.favorites, [])

  const stringItem = { ...item, id: 's-001', title: 'Hand-drawn template' }
  const stringAdded = await post('/api/dsh-imagegen/templates/favorites/add', { source: 'handraw', case: stringItem })
  assert.equal(stringAdded.body.ok, true)
  assert.equal(stringAdded.body.favorites[0].key, 'handraw:s-001')
  await post('/api/dsh-imagegen/templates/favorites/remove', { key: 'handraw:s-001' })
})

await check('C6c template sample route draws random inspiration picks', async () => {
  const { body } = await post('/api/dsh-imagegen/templates/sample', { count: 9 })
  assert.equal(body.ok, true)
  assert.equal(body.samples.length, 1)
  assert.equal(body.samples[0].sourceId, 'vibeui')
  assert.equal(body.samples[0].case.prompt, 'Create a bright product poster')
  assert.deepEqual(templateSamples, [9])
})

await check('C6c2 bundled community template snapshots expose stable ids and images', async () => {
  const expected = {
    handraw: { total: 441, first: 's-001' },
    'prompt-signal': { total: 577, first: 'raw-subway' },
    evolink: { total: 462, first: 'case-1' },
  }
  for (const [sourceId, meta] of Object.entries(expected)) {
    const list = await host.listTemplates(sourceId)
    assert.equal(list.sourceId, sourceId)
    assert.equal(list.total, meta.total)
    assert.equal(list.cases[0].id, meta.first)
    assert.match(list.cases[0].image, /^https:\/\//)
  }
})


await check('C6d data-folder route resolves the host directory (no spawn in tests)', async () => {
  const { body } = await post('/api/dsh-imagegen/data-folder/open', { open: false, folder: 'history' })
  assert.equal(body.ok, true)
  assert.ok(String(body.path).endsWith(join('dsh-imagegen', 'images')), 'history reveal opens the images folder')
  const gallery = await post('/api/dsh-imagegen/data-folder/open', { open: false, folder: 'gallery' })
  assert.equal(gallery.body.ok, true)
  assert.ok(String(gallery.body.path).endsWith(join('dsh-imagegen', 'gallery')), 'gallery reveal keeps its own folder')
})

await check('C6f canvas presence mirrors the browser selection for Agent tools', async () => {
  const updated = await post('/api/dsh-imagegen/canvas/presence', { document: canvasPresenceDocument, selectedIds: ['selected-image'] })
  assert.equal(updated.body.ok, true)
  assert.equal(presenceStore.read()?.document.id, 'agent-canvas')
  assert.deepEqual(presenceStore.read()?.selectedIds, ['selected-image'])
  await post('/api/dsh-imagegen/canvas/presence', { clear: true })
  assert.equal(presenceStore.read(), null)
})

await check('C6e storage test route signs and uploads a probe object', async () => {
  const uploads = []
  const probe = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'PUT' && url.pathname === '/dsh-imagegen/ping.txt') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      uploads.push({
        body: Buffer.concat(chunks).toString('utf8'),
        authorization: req.headers.authorization,
        amzDate: req.headers['x-amz-date'],
        payloadHash: req.headers['x-amz-content-sha256'],
      })
      res.writeHead(200)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  storageProbeEndpoint = `http://127.0.0.1:${probe.address().port}`
  try {
    const { body } = await post('/api/dsh-imagegen/storage/test', {})
    assert.equal(body.ok, true, `probe upload must succeed: ${JSON.stringify(body)}`)
    assert.equal(typeof body.ms, 'number')
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].body, 'dsh-imagegen storage ok')
    assert.ok(String(uploads[0].authorization).startsWith('AWS4-HMAC-SHA256 Credential=AKID-test/'), 'SigV4 credential scope is present')
    assert.ok(uploads[0].amzDate !== undefined && uploads[0].payloadHash !== undefined)
  } finally {
    storageProbeEndpoint = ''
    await new Promise(resolve => probe.close(resolve))
  }
})

await check('C7 Agent tool-result image route serves durable attachments without a session-log image reference', async () => {
  const query = new URLSearchParams({
    attachment_id: agentPreviewRef.attachmentId,
    media_type: agentPreviewRef.mediaType,
    bytes: String(agentPreviewRef.bytes),
    width: String(agentPreviewRef.width),
    height: String(agentPreviewRef.height),
  })
  const image = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/agent-image?${query}`)
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), agentPreviewImage)
  const invalid = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/agent-image?attachment_id=bad`)
  assert.equal(invalid.status, 400)
})

await check('C8 composer images can be staged for the direct edit_image command', async () => {
  const staged = await post('/api/dsh-imagegen/conversation-image', {
    sessionId: 'session-staged',
    dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
    name: 'staged.png',
  })
  assert.equal(staged.body.ok, true)
  assert.equal(pendingConversationImages.has('session-staged'), true)
  assert.equal(pendingConversationImages.get('session-staged').mediaType, 'image/png')
})

await check('C9 Agent tools wait for results, keep images in the UI view, edit, and enforce the allow setting', async () => {
  const tools = new Map()
  const saved = new Map()
  let serial = 0
  const attachmentStore = {
    async saveImages(images) {
      return images.map((image) => {
        assert.equal(image.mediaType, 'image/png', 'attachment media type must match the encoded image bytes')
        const attachmentId = `attachment-${++serial}`
        const ref = { attachmentId, mediaType: image.mediaType, bytes: image.data.byteLength, width: 1, height: 1, name: image.name }
        saved.set(attachmentId, { ref, data: image.data })
        return ref
      })
    },
    async saveImage(image) {
      assert.equal(image.mediaType, 'image/png', 'canvas attachments keep their image media type')
      const attachmentId = `attachment-${++serial}`
      const ref = { attachmentId, mediaType: image.mediaType, bytes: image.data.byteLength, width: 1, height: 1, name: image.name }
      saved.set(attachmentId, { ref, data: image.data })
      return ref
    },
    async readImage(ref) {
      lastReadImageAttachmentId = ref.attachmentId
      const storedImage = saved.get(ref.attachmentId)
      assert.ok(storedImage, 'the returned source_image must resolve through the attachment store')
      return storedImage
    },
    imageHostPath(ref) {
      return saved.has(ref.attachmentId) ? join(tmpdir(), 'dsh-agent-images', `${ref.attachmentId}.png`) : undefined
    },
  }
  let enabled = true
  let lastReadImageAttachmentId
  const sent = []
  const agent = { send: (...args) => { sent.push(args) } }
  const runtime = new host.ImageGenerationRuntime(
    () => ({
      channels: [{
        id: 'default',
        preset: '',
        name: 'Default',
        apiUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: 'sk-test',
        models: [{ alias: 'gpt-image-2', id: 'gpt-image-2' }],
      }],
      defaultChannelId: 'default',
    }),
    { append: async () => [] },
  )
  presenceStore.update({ document: canvasPresenceDocument, selectedIds: ['selected-image'] })
  const dispose = host.registerAgentImageTools({
    tools: { register: definition => { tools.set(definition.name, definition); return () => { tools.delete(definition.name) } } },
    attachments: attachmentStore,
  }, runtime, () => ({
    enabled: true,
    allowAgentImageGeneration: enabled,
    defaultChannelId: 'default',
    channels: [{
      id: 'default',
      preset: '',
      name: 'Default',
      apiUrl: 'configured',
      apiKey: 'configured',
      models: [{ alias: 'gpt-image-2', id: 'gpt-image-2' }],
    }],
  }), {
    presence: presenceStore,
    canvas: { readAsset: async file => file === 'selected.png' ? { data: pngBytes, mime: 'image/png' } : undefined },
  })
  try {
    const generated = await tools.get('generate_image').execute({ prompt: 'a mismatch cat', size: '1:1', quality: '4k', detail: 'standard' }, { agent })
    assert.equal(generated.status, 'completed', 'the Agent tool waits for the task to finish')
    assert.equal(generated.images.length, 2)
    assert.ok(generated.images.every(image => typeof image.path === 'string' && image.path.endsWith('.png')), 'Agent results carry absolute attachment paths (#119)')
    const generatedRendered = tools.get('generate_image').output.render({ prompt: 'a cat' }, generated)
    assert.equal(generatedRendered.filter(block => block.type === 'image').length, 0, 'generated images stay out of model-facing tool content')
    const generatedArgs = { prompt: 'a cat' }
    const generatedMeta = tools.get('generate_image').output.presentationMeta(generatedArgs, generated)
    const generatedView = tools.get('generate_image').presentResult(generatedArgs, {
      content: generatedRendered,
      isError: false,
      meta: generatedMeta,
    })
    assert.equal(generatedView?.card, 'generic')
    assert.equal(generatedView?.content?.filter(block => block.type === 'image').length, 2, 'completed tool results keep image attachments in the UI view')
    assert.equal(saved.size, 2, 'completed generation stores attachments once')
    assert.equal(sent.length, 0, 'completion does not inject a conversation message')
    const complete = await tools.get('get_image_generation_task').execute({ task_id: generated.task_id }, {})
    assert.equal(complete.status, 'completed')
    assert.equal(complete.images.length, 2)
    assert.equal(saved.size, 2, 'status lookup reuses the completion attachments instead of saving duplicate files')

    const background = await tools.get('generate_image').execute({ prompt: 'a background cat', size: '1:1', quality: '4k', detail: 'standard', wait_for_completion: false }, { agent })
    assert.ok(background.status === 'queued' || background.status === 'running', 'background mode returns before completion')
    assert.equal(sent.length, 0, 'background mode also does not inject a conversation message')
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (runtime.queue.list().find(task => task.id === background.task_id)?.status === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(runtime.queue.list().find(task => task.id === background.task_id)?.status, 'completed')
    const backgroundComplete = await tools.get('get_image_generation_task').execute({ task_id: background.task_id }, {})
    assert.equal(backgroundComplete.status, 'completed')
    assert.equal(saved.size, 4)

    await assert.rejects(
      tools.get('generate_image').execute({ prompt: 'a cat', model: 'grok-imagine-image' }, {}),
      /not configured/,
    )

    const edited = await tools.get('edit_image').execute({ prompt: 'edit this', source_image: complete.images[0], size: '3:2', quality: '2k' }, { signal: new AbortController().signal })
    assert.equal(edited.status, 'completed', 'image edits also wait for completion')
    assert.equal(edited.images.length, 1)
    const editedRendered = tools.get('edit_image').output.render({ prompt: 'edit this' }, edited)
    assert.equal(editedRendered.filter(block => block.type === 'image').length, 0, 'edit_image output stays out of model-visible image context')
    assert.equal(saved.size, 5)
    assert.equal(editImagePartCounts.at(-1), 1, 'a single-reference edit sends one image part')

    // #99: reference_images forwards up to four extra references to providers
    // that accept several; the source stays in `image`.
    const referenced = await tools.get('edit_image').execute({
      prompt: 'edit this',
      source_image: complete.images[0],
      reference_images: [complete.images[1], complete.images[1]],
      size: '3:2',
      quality: '2k',
    }, { signal: new AbortController().signal })
    assert.equal(referenced.status, 'completed', 'multi-reference edits complete')
    assert.equal(saved.size, 6)
    assert.equal(editImagePartCounts.at(-1), 3, 'the tool forwards source plus both extra references')

    // #114: the canvas presence mirror turns the browser selection into Agent
    // context, a real image preview, and an edit source.
    const canvasState = await tools.get('canvas_state').execute({}, {})
    assert.equal(canvasState.canvas_id, 'agent-canvas')
    assert.equal(canvasState.selected.length, 1)
    assert.equal(canvasState.selected[0].id, 'selected-image')
    assert.equal(canvasState.nodes.length, 1)
    const canvasView = await tools.get('view_canvas').execute({}, {})
    assert.equal(canvasView.images.length, 1, 'the selected canvas image becomes a vision attachment')
    const canvasViewMeta = tools.get('view_canvas').output.presentationMeta({}, canvasView)
    assert.equal(canvasViewMeta.images.length, 1)
    const canvasEdited = await tools.get('edit_image').execute({ prompt: 'edit this', source: 'canvas_selection', size: '3:2', quality: '2k' }, {})
    assert.equal(canvasEdited.status, 'completed', 'edit_image accepts canvas_selection as its source')
    assert.equal(canvasEdited.images.length, 1)
    presenceStore.clear()

    const commands = new Map()
    const pending = new Map()
    const commandDispose = host.registerEditImageCommand({
      commands: { register: definition => { commands.set(definition.name, definition); return () => { commands.delete(definition.name) } } },
      attachments: attachmentStore,
    }, runtime, () => ({
      enabled: true,
      allowAgentImageGeneration: true,
      defaultChannelId: 'default',
      channels: [{
        id: 'default',
        preset: '',
        name: 'Default',
        apiUrl: 'configured',
        apiKey: 'configured',
        models: [{ alias: 'gpt-image-2', id: 'gpt-image-2' }],
      }],
    }), {
      get: sessionId => pending.get(sessionId),
      consume: (sessionId, ref) => { if (pending.get(sessionId)?.attachmentId === ref.attachmentId) pending.delete(sessionId) },
    })
    try {
      assert.ok(commands.has('edit_image'), 'the /edit_image command is registered')
      const command = commands.get('edit_image')
      assert.deepEqual(command.input, { hint: 'Describe how to modify the latest image', images: true }, 'the command accepts composer images')
      const committedResults = []
      const noImageAgent = { session: { deriveMessages: () => [], append: (_type, message) => committedResults.push(message) } }
      assert.deepEqual(await command.handler({ agent: noImageAgent, rawInput: '   ', signal: new AbortController().signal }), {
        kind: 'error',
        text: '请提供图片修改描述，例如：/edit_image 把背景改成夜景',
      })
      assert.deepEqual(await command.handler({ agent: noImageAgent, rawInput: 'edit this', signal: new AbortController().signal }), {
        kind: 'error',
        text: '当前对话没有可用图片，请先上传图片或把画廊图片加入对话。',
      })
      const commandSource = complete.images[0]
      const commandReference = {
        attachmentId: commandSource.attachment_id,
        mediaType: commandSource.media_type,
        bytes: commandSource.bytes,
        width: commandSource.width,
        height: commandSource.height,
        name: commandSource.name,
      }
      const commandMessages = [{ content: [{ type: 'image', attachment: commandReference }] }]
      const commandAgent = { session: { deriveMessages: () => commandMessages, append: (_type, message) => commandMessages.push(message) } }
      const commandResult = await command.handler({ agent: commandAgent, rawInput: 'edit via command', signal: new AbortController().signal })
      assert.equal(commandResult.kind, 'success')
      assert.match(commandResult.text, /图片编辑已完成/)
      assert.match(commandResult.text, /- .*\.png/)
      assert.equal(commandMessages.length, 2, 'command result is committed as a durable message')
      assert.ok(host.latestSessionImage(commandMessages), 'the next command can discover the committed result')
      assert.equal(sent.length, 0, 'slash command does not send a chat-model message')
      const invocationReference = { ...commandReference, attachmentId: `sha256:${'d'.repeat(64)}` }
      saved.set(invocationReference.attachmentId, { ref: invocationReference, data: pngBytes })
      const invocationResult = await command.handler({
        agent: noImageAgent,
        attachments: [{ type: 'image', attachment: invocationReference }],
        rawInput: 'edit attached image',
        signal: new AbortController().signal,
      })
      assert.equal(invocationResult.kind, 'success', 'an image carried by the command reaches the plugin edit path')
      assert.equal(lastReadImageAttachmentId, invocationReference.attachmentId, 'the invocation image is used as the edit source')
      const pendingRef = { ...commandReference, attachmentId: `sha256:${'c'.repeat(64)}` }
      saved.set(pendingRef.attachmentId, { ref: pendingRef, data: pngBytes })
      pending.set('pending-session', pendingRef)
      const pendingResult = await command.handler({
        agent: { id: 'pending-session', session: { deriveMessages: () => [{ content: [{ type: 'image', attachment: commandReference }] }], append: (_type, message) => committedResults.push(message) } },
        rawInput: 'edit via command',
        signal: new AbortController().signal,
      })
      assert.equal(pendingResult.kind, 'success', 'staged composer image is accepted without a chat message')
      assert.equal(lastReadImageAttachmentId, pendingRef.attachmentId, 'the staged image takes precedence over older session history')
      assert.equal(pending.has('pending-session'), false, 'staged image is consumed after a successful edit')
    } finally {
      commandDispose()
    }

    const aborted = new AbortController()
    aborted.abort(new Error('test cancellation'))
    await assert.rejects(
      tools.get('generate_image').execute({ prompt: 'cancel this' }, { signal: aborted.signal }),
      /test cancellation/,
    )
    assert.equal(runtime.queue.list().find(task => task.request.prompt === 'cancel this')?.status, 'cancelled')

    enabled = false
    await assert.rejects(
      tools.get('generate_image').execute({ prompt: 'a cat' }, {}),
      /disabled in Settings → Image settings/,
    )
  } finally {
    dispose()
  }
})

await check('C9b Agent tools and /edit_image support subscription-only channels (#57)', async () => {
  const tools = new Map()
  const commands = new Map()
  const saved = new Map()
  const calls = []
  let serial = 0
  const attachments = {
    async saveImages(images) {
      return images.map(image => {
        const attachmentId = `subscription-${++serial}`
        const ref = { attachmentId, mediaType: image.mediaType, bytes: image.data.byteLength, width: 1, height: 1, name: image.name }
        saved.set(attachmentId, { ref, data: image.data })
        return ref
      })
    },
    async readImage(ref) {
      const image = saved.get(ref.attachmentId)
      assert.ok(image, 'source image must be in the attachment store')
      return image
    },
  }
  const providers = [
    ['chatgpt-sub', 'codex'],
    ['grok-sub', 'grok'],
    ['google-sub', 'antigravity'],
    ['openrouter-sub', 'openrouter'],
  ]
  const channelFor = provider => ({
    id: provider, preset: '', name: provider, apiUrl: '', apiUrlFull: false, apiKey: '',
    auth: 'subscription', subscription: provider,
    models: [{ alias: `${provider}-model`, id: `${provider}-model` }],
  })
  let channel = channelFor('chatgpt-sub')
  let config = { enabled: true, allowAgentImageGeneration: true, channels: [channel], defaultChannelId: channel.id }
  let manager = {
    async generate(options) {
      calls.push(options)
      if (options.prompt === 'hold generation') {
        return await new Promise((resolve, reject) => {
          if (options.signal.aborted) reject(new Error('cancelled'))
          else options.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
        })
      }
      return [{ b64_json: pngBytes.toString('base64') }]
    },
  }
  const runtime = new host.ImageGenerationRuntime(
    () => ({ channels: config.channels, defaultChannelId: config.defaultChannelId }),
    { append: async () => [] },
    { generate: options => manager.generate(options) },
  )
  const disposeTools = host.registerAgentImageTools({
    tools: { register: definition => { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
    attachments,
  }, runtime, () => config)
  const disposeCommand = host.registerEditImageCommand({
    commands: { register: definition => { commands.set(definition.name, definition); return () => commands.delete(definition.name) } },
    attachments,
  }, runtime, () => config)
  try {
    let generated
    for (const [provider, vendor] of providers) {
      channel = channelFor(provider)
      config = { ...config, channels: [channel], defaultChannelId: channel.id }
      generated = await tools.get('generate_image').execute({ prompt: `generate ${provider}` }, {})
      assert.equal(generated.status, 'completed', `${provider} must generate without an API key`)
      assert.equal(calls.at(-1).vendor, vendor)
    }

    channel = channelFor('chatgpt-sub')
    config = { ...config, channels: [channel], defaultChannelId: channel.id }
    generated = await tools.get('generate_image').execute({ prompt: 'subscription generation' }, {})
    assert.equal((await tools.get('get_image_generation_task').execute({ task_id: generated.task_id }, {})).status, 'completed')
    const edited = await tools.get('edit_image').execute({ prompt: 'subscription edit', source_image: generated.images[0] }, {})
    assert.equal(edited.status, 'completed')
    assert.equal(calls.at(-1).vendor, 'codex')
    assert.deepEqual(calls.at(-1).referenceImages[0].data, pngBytes)

    const image = generated.images[0]
    const attachment = { attachmentId: image.attachment_id, mediaType: image.media_type, bytes: image.bytes, width: image.width, height: image.height, name: image.name }
    const commandResult = await commands.get('edit_image').handler({
      agent: { id: 'subscription-session', session: { deriveMessages: () => [{ content: [{ type: 'image', attachment }] }], append() {} } },
      rawInput: 'subscription command edit',
    })
    assert.equal(commandResult.kind, 'success')
    assert.equal(calls.at(-1).vendor, 'codex')
    assert.deepEqual(calls.at(-1).referenceImages[0].data, pngBytes)

    const background = await tools.get('generate_image').execute({ prompt: 'hold generation', wait_for_completion: false }, {})
    assert.equal((await tools.get('cancel_image_generation_task').execute({ task_id: background.task_id }, {})).status, 'cancelled')

    const emptyApi = { id: 'empty-api', preset: '', name: 'Empty API', apiUrl: 'https://example.test/v1', apiKey: '', models: [{ alias: 'empty-model', id: 'empty-model' }] }
    config = { ...config, channels: [channel, emptyApi] }
    await assert.rejects(
      tools.get('generate_image').execute({ prompt: 'wrong channel', model: 'empty-model' }, {}),
      error => error.code === 'image-api-not-configured',
      'an unrelated subscription must not make an unconfigured API channel usable',
    )
    await assert.rejects(
      tools.get('edit_image').execute({ prompt: 'wrong channel', model: 'empty-model', source_image: generated.images[0] }, {}),
      error => error.code === 'image-api-not-configured',
    )
    config = { ...config, defaultChannelId: emptyApi.id }
    const badCommand = await commands.get('edit_image').handler({
      agent: { id: 'subscription-session', session: { deriveMessages: () => [{ content: [{ type: 'image', attachment }] }], append() {} } },
      rawInput: 'edit through unconfigured API',
    })
    assert.equal(badCommand.kind, 'error')
    assert.match(badCommand.text, /credentials are not configured/)
    config = { ...config, channels: [emptyApi], defaultChannelId: emptyApi.id }
    await assert.rejects(tools.get('generate_image').execute({ prompt: 'missing key' }, {}), error => error.code === 'image-api-not-configured')
    config = { ...config, channels: [{ ...emptyApi, apiUrl: ' ', apiKey: 'sk-test' }] }
    await assert.rejects(tools.get('generate_image').execute({ prompt: 'missing URL' }, {}), error => error.code === 'image-api-not-configured')
    config = { ...config, channels: [{ ...channel, subscription: undefined }], defaultChannelId: channel.id }
    await assert.rejects(tools.get('generate_image').execute({ prompt: 'missing provider' }, {}), error => error.code === 'image-api-not-configured')
    config = { ...config, channels: [{ ...channel, models: [] }] }
    await assert.rejects(tools.get('generate_image').execute({ prompt: 'missing model' }, {}), error => error.code === 'no-models-configured')

    config = { ...config, channels: [channel], enabled: false }
    await assert.rejects(tools.get('generate_image').execute({ prompt: 'disabled' }, {}), error => error.code === 'plugin-disabled')
    config = { ...config, enabled: true, allowAgentImageGeneration: false }
    await assert.rejects(tools.get('generate_image').execute({ prompt: 'agent disabled' }, {}), error => error.code === 'agent-generation-disabled')
    config = { ...config, allowAgentImageGeneration: true }
    manager = new host.SubscriptionManager({ get: () => ({ resolve: async () => undefined }) })
    const loggedOut = await tools.get('generate_image').execute({ prompt: 'logged out' }, {})
    assert.equal(loggedOut.status, 'failed')
    assert.match(loggedOut.error, /未登录/, 'the subscription manager reports the actual login failure')
  } finally {
    disposeCommand()
    disposeTools()
  }
})

await check('C10 canvas file upload accepts arbitrary bytes and serves them as an attachment', async () => {
  const bytes = Buffer.from('name,role\nalice,admin\n', 'utf8')
  const response = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/canvas/file/upload?name=people.csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv' },
    body: bytes,
  })
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.equal(body.ok, true)
  assert.equal(body.asset.kind, 'file')
  assert.equal(body.asset.name, 'people.csv')
  assert.equal(body.asset.bytes, bytes.length)
  assert.equal(body.asset.mime, 'text/csv')
  assert.match(body.asset.url, /^\/api\/dsh-imagegen\/canvas\/asset\/[a-f0-9]{64}\.csv$/)

  // Non-image assets download rather than render inline.
  const served = await fetch(`http://127.0.0.1:${port}${body.asset.url}`)
  assert.equal(served.status, 200)
  assert.equal(served.headers.get('content-type'), 'application/octet-stream')
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff')
  assert.match(served.headers.get('content-disposition') ?? '', /^attachment/)
  assert.equal(await served.text(), bytes.toString('utf8'))
})

await check('C10b canvas file upload refuses executable extensions with an actionable message', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/canvas/file/upload?name=payload.exe`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.from('MZ'),
  })
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.match(String(body.message), /不支持|not supported|\.exe/i)

  // Uploads carry no byte limit inside the raw-body reader other than the cap:
  // a name that sanitizes to nothing still lands under a safe fallback.
  const odd = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/canvas/file/upload?name=${encodeURIComponent('../..\\evil.txt')}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from('ok'),
  })
  const oddBody = await odd.json()
  assert.equal(oddBody.ok, true, JSON.stringify(oddBody))
  assert.equal(oddBody.asset.name.includes('/'), false)
  assert.equal(oddBody.asset.name.includes('\\'), false)
})

await check('C10c a file node round-trips through canvas save with its asset intact', async () => {
  const asset = recordCanvasFile(Buffer.from('报告正文\n', 'utf8'), 'text/plain', 'report.txt')
  const created = await post('/api/dsh-imagegen/canvas/create', { title: 'files' })
  const document = created.body.document
  assert.equal(document.background, 'lines', 'new canvases default to the lightweight grid background')
  const fileNode = {
    id: 'node-file-1',
    type: 'file',
    title: 'report.txt',
    x: 40,
    y: 60,
    width: 300,
    height: 170,
    metadata: { asset, fileKind: 'text' },
  }
  const saved = await post('/api/dsh-imagegen/canvas/save', {
    document: { ...document, nodes: [...document.nodes, fileNode] },
    expectedRevision: document.revision,
  })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  const storedNode = saved.body.document.nodes.find(node => node.id === 'node-file-1')
  assert.equal(storedNode.type, 'file')
  assert.equal(storedNode.metadata.asset.assetId, asset.assetId)
  assert.equal(storedNode.metadata.fileKind, 'text')
})

await check('C10c2 canvas favorites persist across saves and project lists', async () => {
  const created = await post('/api/dsh-imagegen/canvas/create', { title: 'favorite canvas' })
  const document = created.body.document
  const before = await post('/api/dsh-imagegen/canvas/list', {})
  assert.equal(before.body.projects.find(project => project.id === document.id)?.favorite, undefined)

  const favorited = await post('/api/dsh-imagegen/canvas/favorite', { id: document.id, favorite: true })
  assert.equal(favorited.body.ok, true, JSON.stringify(favorited.body))
  assert.equal(favorited.body.projects.find(project => project.id === document.id)?.favorite, true)

  const saved = await post('/api/dsh-imagegen/canvas/save', {
    document: { ...document, title: 'favorite canvas saved' },
    expectedRevision: document.revision,
  })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  const after = await post('/api/dsh-imagegen/canvas/list', {})
  assert.equal(after.body.projects.find(project => project.id === document.id)?.favorite, true, 'saving must preserve the favorite marker')

  const unfavorited = await post('/api/dsh-imagegen/canvas/favorite', { id: document.id, favorite: false })
  assert.equal(unfavorited.body.ok, true, JSON.stringify(unfavorited.body))
  assert.equal(unfavorited.body.projects.find(project => project.id === document.id)?.favorite, undefined)
  await post('/api/dsh-imagegen/canvas/remove', { id: document.id })
})

/** Upload one file through the real route, exactly like the browser does. */
const uploadCanvasFile = async (name, mime, body) => {
  const response = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/canvas/file/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': mime },
    body,
  })
  const parsed = await response.json()
  assert.equal(parsed.ok, true, JSON.stringify(parsed))
  return parsed.asset
}

/** Ask the host for one asset's structured preview (node metadata as hints). */
const canvasFilePreview = async asset => {
  const response = await post('/api/dsh-imagegen/canvas/file/preview', { assetId: asset.assetId, name: asset.name, mime: asset.mime })
  assert.equal(response.body.ok, true, JSON.stringify(response.body))
  return response.body.preview
}

await check('C10d a canvas file preview decodes text, tables and office documents', async () => {
  const textPreview = await canvasFilePreview(await uploadCanvasFile('notes.txt', 'text/plain', Buffer.from('line one\nline two\n', 'utf8')))
  assert.equal(textPreview.kind, 'text')
  assert.match(textPreview.text, /line two/)
  assert.ok(textPreview.lines >= 2, 'line count reported')

  const tablePreview = await canvasFilePreview(await uploadCanvasFile('people.csv', 'text/csv', Buffer.from('name,role\nalice,admin\nbob,viewer\n', 'utf8')))
  assert.equal(tablePreview.kind, 'table')
  assert.deepEqual(tablePreview.rows[0], ['name', 'role'])
  assert.deepEqual(tablePreview.rows[2], ['bob', 'viewer'])
  assert.equal(tablePreview.totalRows, 3)
  assert.equal(tablePreview.truncated, false)

  // RFC4180 quoting: separators and newlines inside quotes stay in one cell.
  const quotedPreview = await canvasFilePreview(await uploadCanvasFile('quoted.csv', 'text/csv', Buffer.from('a,b\n"x,1","y\n2"\n', 'utf8')))
  assert.deepEqual(quotedPreview.rows[1], ['x,1', 'y\n2'])

  // DOCX: the OOXML body is inflated and its paragraphs keep their order.
  const docx = buildZip([
    { name: '[Content_Types].xml', body: '<Types/>' },
    { name: 'word/document.xml', body: '<w:document><w:body><w:p><w:r><w:t>季度报告</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>' },
  ])
  const docxPreview = await canvasFilePreview(await uploadCanvasFile('report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docx))
  assert.equal(docxPreview.kind, 'document')
  assert.equal(docxPreview.format, 'docx')
  assert.equal(docxPreview.blocks.length, 2, 'both paragraphs survive as blocks')
  assert.equal(docxPreview.blocks[0].type, 'paragraph')
  assert.match(docxPreview.blocks[0].runs.map(run => run.text).join(''), /季度报告/)
  assert.match(docxPreview.blocks[1].runs.map(run => run.text).join(''), /Second paragraph/)

  // XLSX: shared strings resolve into a grid instead of a wall of XML.
  const xlsx = buildZip([
    { name: 'xl/sharedStrings.xml', body: '<sst><si><t>Name</t></si><si><t>Score</t></si><si><t>Ada</t></si></sst>' },
    { name: 'xl/worksheets/sheet1.xml', body: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>97</v></c></row></sheetData></worksheet>' },
  ])
  const sheetPreview = await canvasFilePreview(await uploadCanvasFile('scores.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx))
  assert.equal(sheetPreview.kind, 'table')
  assert.deepEqual(sheetPreview.rows[0], ['Name', 'Score'])
  assert.deepEqual(sheetPreview.rows[1], ['Ada', '97'])

  // Markdown decodes whole so the client can render it as rich text.
  const mdPreview = await canvasFilePreview(await uploadCanvasFile('readme.md', 'text/markdown', Buffer.from('# 计划\n\n**加粗** and `code`\n', 'utf8')))
  assert.equal(mdPreview.kind, 'markdown')
  assert.match(mdPreview.markdown, /# 计划/)
  assert.equal(mdPreview.truncated, false)

  const missing = await post('/api/dsh-imagegen/canvas/file/preview', { assetId: 'nope.csv' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, 'not-found')
})

await check('C10d2 rich previews reconstruct html / svg / docx layouts and pptx slides', () => {
  // The upload gate keeps HTML/SVG out of the store, so these go straight to
  // the preview builder — the same function the route calls with store bytes.
  const preview = (name, mime, data) => host.buildFilePreview({ data, mime, name, url: 'asset-url' })

  // HTML is handed over untouched: the client renders it in a sandboxed iframe.
  const html = preview('page.html', 'text/html', Buffer.from('<!doctype html><html><body><h1>你好</h1><script>alert(1)</script></body></html>', 'utf8'))
  assert.equal(html.kind, 'html')
  assert.match(html.html, /<h1>你好<\/h1>/)
  assert.match(html.html, /<script>/)

  // SVG likewise; the browser renders it through an `<img>` (no script runs).
  const svg = preview('logo.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>', 'utf8'))
  assert.equal(svg.kind, 'svg')
  assert.match(svg.svg, /<rect/)

  // DOCX layout: heading level, bold/italic runs, numbered list, table grid.
  const richDocx = preview('plan.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buildZip([
    { name: '[Content_Types].xml', body: '<Types/>' },
    { name: 'word/numbering.xml', body: '<w:numbering><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="3"><w:abstractNumId w:val="0"/></w:num></w:numbering>' },
    { name: 'word/document.xml', body: '<w:document><w:body>'
      + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>项目计划</w:t></w:r></w:p>'
      + '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>加粗</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>斜体</w:t></w:r></w:p>'
      + '<w:p><w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>第一项</w:t></w:r></w:p>'
      + '<w:p><w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>第二项</w:t></w:r></w:p>'
      + '<w:p/>' // Word-style empty spacer paragraph between blocks
      + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
      + '</w:body></w:document>' },
  ]))
  assert.equal(richDocx.kind, 'document')
  const [heading, paragraph, list, table] = richDocx.blocks
  assert.deepEqual(heading, { type: 'heading', level: 1, runs: [{ text: '项目计划' }] })
  assert.equal(paragraph.type, 'paragraph')
  assert.deepEqual(paragraph.runs, [{ text: '加粗', bold: true }, { text: '斜体', italic: true }])
  assert.deepEqual(list, { type: 'list', ordered: true, items: [[{ text: '第一项' }], [{ text: '第二项' }]] })
  assert.deepEqual(table, { type: 'table', rows: [['A1', 'B1']] })

  // PPTX: one card per slide, title placeholder split from body lines, and
  // embedded raster pictures ride along as data URLs.
  const deck = preview('deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', buildZip([
    { name: '[Content_Types].xml', body: '<Types/>' },
    { name: 'ppt/slides/slide1.xml', body: '<p:sld><p:cSld><p:spTree>'
      + '<p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>季度回顾</a:t></a:r></a:p></p:txBody></p:sp>'
      + '<p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody>'
      + '<a:p><a:r><a:t>营收增长</a:t></a:r></a:p><a:p><a:r><a:t>成本下降</a:t></a:r></a:p>'
      + '</p:txBody></p:sp>'
      + '<p:pic><p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>'
      + '</p:spTree></p:cSld></p:sld>' },
    { name: 'ppt/slides/_rels/slide1.xml.rels', body: '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>' },
    { name: 'ppt/media/image1.png', body: pngBytes },
    { name: 'ppt/slides/slide2.xml', body: '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>结尾页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>' },
  ]))
  assert.equal(deck.kind, 'slides')
  assert.equal(deck.format, 'pptx')
  assert.equal(deck.slides.length, 2)
  assert.equal(deck.slides[0].title, '季度回顾')
  assert.deepEqual(deck.slides[0].lines, ['营收增长', '成本下降'])
  assert.equal(deck.slides[0].images.length, 1)
  assert.equal(deck.slides[0].images[0].mime, 'image/png')
  assert.equal(deck.slides[0].images[0].data, `data:image/png;base64,${pngBytes.toString('base64')}`)
  assert.deepEqual(deck.slides[1], { lines: ['结尾页'], images: [] })

  // Vector metafiles (EMF) cannot render in an <img>, so they are dropped.
  const emfDeck = preview('legacy.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', buildZip([
    { name: '[Content_Types].xml', body: '<Types/>' },
    { name: 'ppt/slides/slide1.xml', body: '<p:sld><p:cSld><p:spTree><p:pic><p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>' },
    { name: 'ppt/slides/_rels/slide1.xml.rels', body: '<Relationships><Relationship Id="rId2" Target="../media/image1.emf"/></Relationships>' },
    { name: 'ppt/media/image1.emf', body: '\u0001\u0002emf' },
  ]))
  assert.equal(emfDeck.kind, 'slides')
  assert.equal(emfDeck.slides[0].images.length, 0)
})

await check('C10e a canvas file preview lists archives and reports opaque binaries', async () => {
  const archive = buildZip([
    { name: 'docs/', body: '' },
    { name: 'docs/a.txt', body: 'hello' },
    { name: 'b.bin', body: 'xxxxx' },
  ])
  const archivePreview = await canvasFilePreview(await uploadCanvasFile('bundle.zip', 'application/zip', archive))
  assert.equal(archivePreview.kind, 'archive')
  assert.equal(archivePreview.totalEntries, 3)
  assert.deepEqual(archivePreview.entries.map(entry => entry.name), ['docs/', 'docs/a.txt', 'b.bin'])
  assert.equal(archivePreview.entries[0].dir, true)
  assert.equal(archivePreview.entries[1].size, 5)
  assert.equal(archivePreview.truncated, false)

  // A PDF and media ask the browser to render the asset itself.
  const pdfPreview = await canvasFilePreview(await uploadCanvasFile('paper.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8')))
  assert.equal(pdfPreview.kind, 'media')
  assert.equal(pdfPreview.media, 'pdf')
  assert.match(pdfPreview.url, /\?inline=1$/)

  const audioPreview = await canvasFilePreview(await uploadCanvasFile('track.mp3', 'audio/mpeg', Buffer.from('ID3fakeaudio')))
  assert.equal(audioPreview.kind, 'media')
  assert.equal(audioPreview.media, 'audio')

  // An opaque binary says so, with a machine-readable reason for the browser.
  const blob = await canvasFilePreview(await uploadCanvasFile('blob.bin', 'application/octet-stream', Buffer.from([0, 1, 2, 3])))
  assert.equal(blob.kind, 'none')
  assert.equal(blob.reason, 'unsupported')
  assert.equal(typeof blob.format, 'string')
})

await check('C10f previewable assets serve inline with byte ranges, markup never does', async () => {
  const base = `http://127.0.0.1:${port}`
  const bytes = Buffer.from('%PDF-1.4\nsecond page\n%%EOF\n', 'utf8')
  const pdf = await uploadCanvasFile('inline.pdf', 'application/pdf', bytes)
  const png = await uploadCanvasFile('inline.png', 'image/png', pngBytes)
  assert.match(png.url, /\.png$/)
  const inlinePng = await fetch(`${base}${png.url}`)
  assert.equal(inlinePng.headers.get('content-type'), 'image/png')
  assert.match(inlinePng.headers.get('content-disposition') ?? '', /^inline/)
  assert.deepEqual(Buffer.from(await inlinePng.arrayBuffer()), pngBytes)

  // Plain requests keep the attachment contract the upload path promises.
  const download = await fetch(`${base}${pdf.url}`)
  assert.equal(download.headers.get('content-type'), 'application/octet-stream')
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment/)

  // ?inline=1 unlocks the browser's own renderer for the documented types.
  const inline = await fetch(`${base}${pdf.url}?inline=1`)
  assert.equal(inline.headers.get('content-type'), 'application/pdf')
  assert.match(inline.headers.get('content-disposition') ?? '', /^inline/)
  assert.equal(inline.headers.get('accept-ranges'), 'bytes')
  assert.equal(await inline.text(), bytes.toString('utf8'))

  // Media seeking needs real range answers.
  const ranged = await fetch(`${base}${pdf.url}?inline=1`, { headers: { range: 'bytes=0-7' } })
  assert.equal(ranged.status, 206)
  assert.equal(ranged.headers.get('content-range'), `bytes 0-7/${bytes.length}`)
  assert.equal(await ranged.text(), '%PDF-1.4')

  // Text-shaped assets travel as JSON previews, never as an inline response.
  const csv = await uploadCanvasFile('inline.csv', 'text/csv', Buffer.from('a,b\n', 'utf8'))
  const csvInline = await fetch(`${base}${csv.url}?inline=1`)
  assert.equal(csvInline.headers.get('content-type'), 'application/octet-stream')
  assert.match(csvInline.headers.get('content-disposition') ?? '', /^attachment/)

  // An HTML-shaped payload may sit in the store (a declared type can slip past
  // the name check) but can never render in the app's origin.
  const markup = await uploadCanvasFile('evil.txt', 'text/html', Buffer.from('<html><script>alert(1)</script></html>', 'utf8'))
  const markupInline = await fetch(`${base}${markup.url}?inline=1`)
  assert.equal(markupInline.headers.get('content-type'), 'application/octet-stream')
  assert.match(markupInline.headers.get('content-disposition') ?? '', /^attachment/)
  assert.equal(markupInline.headers.get('x-content-type-options'), 'nosniff')
})

await check('C11 the skill catalog merges built-ins with local skills and tiers external ones', async () => {
  skillRegistrySkills.length = 0
  skillRegistrySkills.push(
    { name: 'image-to-editable-ppt', description: 'Rebuild slides as an editable deck', path: 'C:/skills/ppt/SKILL.md' },
    { name: 'summarize-notes', description: 'Turn notes into a short brief', metadata: { tier: 'light' } },
  )
  const listed = await post('/api/dsh-imagegen/canvas/skills/list', {})
  assert.equal(listed.body.ok, true, JSON.stringify(listed.body))
  const ids = listed.body.skills.map(skill => skill.id)
  assert.ok(ids.includes('polish.text'), `missing polish.text in ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('ppt.fromImages'), `missing ppt.fromImages in ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('skill:image-to-editable-ppt'), `missing ppt skill in ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('skill:summarize-notes'), `missing summarize-notes in ${JSON.stringify(ids)}`)
  const ppt = listed.body.skills.find(skill => skill.id === 'skill:image-to-editable-ppt')
  assert.equal(ppt.tier, 'heavy', JSON.stringify(ppt))
  assert.equal(ppt.origin, 'external', JSON.stringify(ppt))
  const notes = listed.body.skills.find(skill => skill.id === 'skill:summarize-notes')
  assert.equal(notes.tier, 'light', JSON.stringify(notes))
  assert.equal(listed.body.agentAvailable, true, JSON.stringify(listed.body))
  assert.equal(listed.body.registryAvailable, true, JSON.stringify(listed.body))
})

await check('C11a the host registry adapter hides user-only skills and narrows summaries', async () => {
  const adapter = host.createSkillRegistryBackend({
    async list() {
      return [
        { name: 'visible', description: 'a model-invocable skill', invocation: { modelInvocable: true, userInvocable: true }, metadata: { tier: 'heavy' }, path: 'C:/s/visible/SKILL.md' },
        { name: 'user-only', description: 'slash command only', invocation: { modelInvocable: false, userInvocable: true } },
        { name: 'undeclared', description: 'provider omitted the policy', extra: 'dropped' },
      ]
    },
    async get(name) {
      return name === 'visible' ? { name, content: '# visible', metadata: { canvasTier: 'light' } } : undefined
    },
  })
  const listed = await adapter.list()
  assert.deepEqual(listed.map(skill => skill.name), ['visible', 'undeclared'])
  assert.equal(listed[0].path, 'C:/s/visible/SKILL.md')
  assert.deepEqual(listed[0].metadata, { tier: 'heavy' })
  assert.equal('extra' in listed[1], false)
  const body = await adapter.get('visible')
  assert.equal(body.content, '# visible')
  assert.deepEqual(body.metadata, { canvasTier: 'light' })
  assert.equal(await adapter.get('user-only'), undefined)
})

await check('C11b a lightweight skill run answers through the chat model and drafts a text node', async () => {
  const created = await post('/api/dsh-imagegen/canvas/create', { title: 'polish' })
  const document = created.body.document
  const textNode = {
    id: 'node-text-1', type: 'text', title: 'draft', x: 0, y: 0, width: 280, height: 150,
    metadata: { text: 'hello world', fontSize: 14 },
  }
  canvasDocuments.set(document.id, { ...document, nodes: [textNode] })
  const before = chatCalls
  chatReply = 'Hello, world.'
  const run = await post('/api/dsh-imagegen/canvas/skills/run', {
    canvasId: document.id,
    skillId: 'polish.text',
    nodeIds: ['node-text-1'],
    params: { style: 'formal' },
  })
  assert.equal(run.body.ok, true, JSON.stringify(run.body))
  const taskId = run.body.task.id
  // The run-card rebuild path: tasks carry their input ids and a machine phase.
  assert.deepEqual(run.body.task.nodeIds, ['node-text-1'])
  assert.equal(['queued', 'running'].includes(run.body.task.phase), true, JSON.stringify(run.body.task))
  let snapshot = run.body.task
  for (let attempt = 0; attempt < 80 && snapshot.status !== 'completed'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
    snapshot = (await post('/api/dsh-imagegen/canvas/skills/task', { taskId })).body.task
  }
  assert.equal(snapshot.status, 'completed', JSON.stringify(snapshot))
  // The finished snapshot keeps nodeIds so a reload can still rebuild context.
  assert.deepEqual(snapshot.nodeIds, ['node-text-1'])
  // A canvas-scoped listing only reports unfinished runs.
  const drained = await post('/api/dsh-imagegen/canvas/skills/task', { canvasId: document.id })
  assert.equal(drained.body.ok, true)
  assert.deepEqual(drained.body.tasks, [], 'finished runs are not listed as live')
  const unknown = await post('/api/dsh-imagegen/canvas/skills/task', { canvasId: 'canvas-none' })
  assert.deepEqual(unknown.body.tasks, [])
  assert.equal(chatCalls, before + 1)
  const produced = snapshot.output.nodes[0]
  assert.equal(produced.type, 'text')
  assert.equal(produced.metadata.text, 'Hello, world.')
  assert.deepEqual(produced.metadata.skill.sourceNodeIds, ['node-text-1'])
  assert.equal(snapshot.output.connections[0].fromNodeId, 'node-text-1')
  assert.equal(snapshot.output.connections[0].toNodeId, produced.id)
})

await check('C11c extract.content reads an uploaded text file without spending a chat call', async () => {
  const created = await post('/api/dsh-imagegen/canvas/create', { title: 'extract' })
  const document = created.body.document
  const asset = recordCanvasFile(Buffer.from('第一行\n第二行\n', 'utf8'), 'text/plain', 'notes.txt')
  const fileNode = {
    id: 'node-file-2', type: 'file', title: 'notes.txt', x: 0, y: 0, width: 300, height: 170,
    metadata: { asset, fileKind: 'text' },
  }
  canvasDocuments.set(document.id, { ...document, nodes: [fileNode] })
  const before = chatCalls
  const run = await post('/api/dsh-imagegen/canvas/skills/run', {
    canvasId: document.id,
    skillId: 'extract.content',
    nodeIds: ['node-file-2'],
  })
  assert.equal(run.body.ok, true, JSON.stringify(run.body))
  const taskId = run.body.task.id
  let snapshot = run.body.task
  for (let attempt = 0; attempt < 80 && snapshot.status !== 'completed'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
    snapshot = (await post('/api/dsh-imagegen/canvas/skills/task', { taskId })).body.task
  }
  assert.equal(snapshot.status, 'completed', JSON.stringify(snapshot))
  assert.equal(chatCalls, before)
  assert.equal(snapshot.output.nodes[0].type, 'text')
  assert.match(snapshot.output.nodes[0].metadata.text, /第一行/)
})

await check('C11d heavy skills refuse to start without the agent runtime, then produce a file node', async () => {  const created = await post('/api/dsh-imagegen/canvas/create', { title: 'deck' })
  const document = created.body.document
  const imageNode = {
    id: 'node-image-1', type: 'image', title: 'slide-1', x: 0, y: 0, width: 240, height: 240,
    metadata: {
      asset: { assetId: 'img-1', url: '/api/dsh-imagegen/canvas/asset/' + 'a'.repeat(64) + '.png', mime: 'image/png', bytes: pngBytes.length, width: 1, height: 1, origin: 'upload', kind: 'image', name: 'img-1.png' },
      status: 'success',
    },
  }
  canvasDocuments.set(document.id, { ...document, nodes: [imageNode] })

  // The built-in deck conversion disappears from the catalog when the agent
  // runtime is not available, so the run fails instead of silently no-oping.
  heavySkillAllowed = false
  const disabled = await post('/api/dsh-imagegen/canvas/skills/list', {})
  assert.equal(disabled.body.agentAvailable, false)
  heavySkillAllowed = true

  const before = heavyRunsStarted
  // The run materializes its input images on disk, so the stub store needs the
  // bytes the node's asset points at.
  // The run materializes its input images on disk, so the stub store needs the
  // bytes the node's asset points at (`<assetId>.<extension>`).
  canvasBlobs.set('img-1.png', { data: pngBytes, mime: 'image/png' })
  const run = await post('/api/dsh-imagegen/canvas/skills/run', {
    canvasId: document.id,
    skillId: 'ppt.fromImages',
    nodeIds: ['node-image-1'],
  })
  assert.equal(run.body.ok, true, JSON.stringify(run.body))
  const taskId = run.body.task.id
  let snapshot = run.body.task
  for (let attempt = 0; attempt < 200 && snapshot.status !== 'completed' && snapshot.status !== 'failed'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
    snapshot = (await post('/api/dsh-imagegen/canvas/skills/task', { taskId })).body.task
  }
  assert.equal(snapshot.status, 'completed', JSON.stringify(snapshot))
  assert.equal(heavyRunsStarted, before + 1)
  const produced = snapshot.output.nodes.find(node => node.type === 'file')
  assert.ok(produced !== undefined, 'the deck artifact became a file node')
  assert.match(String(produced.metadata.asset.name), /\.pptx$/)
})

await check('C11ppt-progress exposes real host activity and validated page records without model reasoning or tool output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ppt-progress-'))
  const events = []
  const session = { get seq() { return events.length }, eventAt(index) { return events[index] }, deriveMessages: () => [] }
  const task = { id: 'skillrun-progress', canvasId: 'ppt', startedAt: Date.now(), pptImages: [{}, {}] }
  const monitor = new host.PptProgressMonitor(task, session, root, host.canvasSkillCopy('zh'))
  try {
    events.push({ type: 'step/start', data: { turn: 1, step: 1 } }, { type: 'tool/call', data: { callId: 'shell-1', name: 'shell', arguments: JSON.stringify({ command: 'editppt page hints --token sk-secret-do-not-show' }) } })
    await monitor.refresh()
    assert.match(task.progress.currentOperation, /shell/)
    assert.match(task.progress.currentOperation, /文字提示/)
    events.push({ type: 'tool/result', data: { message: { callId: 'shell-1', isError: true, content: [{ type: 'text', text: 'tool-secret-output' }] } } }, { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'private-model-reasoning' }] } } })
    await monitor.refresh()
    assert.ok(task.progress.events.some(event => event.state === 'warning'))
    const jobs = { pages: [{ status: 'recorded', result: { validation_passed: true } }, { status: 'dispatched', result: { validation_passed: false } }] }
    writeFileSync(join(root, 'page_jobs.json'), JSON.stringify(jobs))
    writeFileSync(join(root, 'run_state.json'), JSON.stringify({ status: 'pages_dispatched' }))
    await monitor.refresh()
    assert.deepEqual(task.progress.pages.map(page => page.state), ['validated', 'running'])
    assert.equal(task.progress.upstreamStage, 'pages_dispatched')
    const count = task.progress.events.length, activity = task.progress.lastActivityAt
    await monitor.refresh()
    assert.equal(task.progress.events.length, count, 'polling unchanged files does not invent progress')
    assert.equal(task.progress.lastActivityAt, activity, 'polling does not reset the last actual activity time')
    jobs.pages[1] = { status: 'accepted', result: { validation_passed: true } }
    writeFileSync(join(root, 'page_jobs.json'), JSON.stringify(jobs))
    writeFileSync(join(root, 'run_state.json'), JSON.stringify({ status: 'deck_validated' }))
    await monitor.refresh()
    assert.equal(task.progress.pages.filter(page => page.state === 'validated').length, 2)
    assert.equal(task.status, undefined, 'upstream page records cannot mark the overall task completed')
    const serialized = JSON.stringify(task.progress)
    for (const secret of ['sk-secret', 'tool-secret-output', 'private-model-reasoning']) assert.ok(!serialized.includes(secret))
    assert.ok(!serialized.includes('%'), 'there is no fabricated percentage')
    await monitor.stop()
    const stoppedCount = task.progress.events.length
    events.push({ type: 'step/start', data: {} })
    await monitor.refresh()
    assert.equal(task.progress.events.length, stoppedCount, 'cancelled or settled monitors cannot emit late progress')
  } finally { await monitor.stop(); rmSync(root, { recursive: true, force: true }) }
})

await check('C11ppt-deck gate picks the driver and names the missing prerequisite', async () => {
  const canvas = {
    async read() { return undefined },
    async readAsset() { return undefined },
    async readAssets() { return new Map() },
    async materialize() {},
    async putFile(input) { return { assetId: 'x', url: '/x', mime: input.mime, bytes: 1, width: 0, height: 0, origin: 'generated', kind: 'file', name: input.name } },
  }
  const registry = { async list() { return [{ name: 'image-to-editable-ppt', description: 'deck', path: '/up/SKILL.md' }] }, async get() { return { name: 'image-to-editable-ppt', content: '# body' } } }
  const backend = { canvas, registry, chat: { async complete() { return '{}' } } }
  const base = {
    backend,
    enabled: () => true,
    heavyEnabled: () => true,
    allowlist: () => [],
    runRoot: () => tmpdir(),
    dataRoot: () => tmpdir(),
    heavyTimeoutMs: () => 0,
    pptCommand: async () => 'editppt',
    pptTasks: { async write(task) { return task }, async list() { return [] } },
  }
  const image = { assetId: 'a.png', url: '/a', mime: 'image/png', bytes: 1, width: 0, height: 0, origin: 'upload', kind: 'image', name: 'a.png' }

  // Local mode is ready on its own prerequisites and never asks for an agent.
  const local = new host.SkillRunner({ ...base, deckMode: () => 'local', deckChatReady: () => true, deckLimits: () => ({ concurrency: 1, pageBudgetMs: 60_000 }) })
  assert.deepEqual((await local.list('en')).deckExecution, { mode: 'local', visualMode: 'hybrid', ready: true })
  await assert.rejects(local.runPpt({ images: [image], offlineOcr: true, language: 'en' }), error => !/agent/i.test(error.message))

  // A chat model that cannot look at images is the local pipeline's one hard
  // dependency; refusing up front beats a paid run that stalls at a timeout.
  const blind = new host.SkillRunner({ ...base, deckMode: () => 'local', deckChatReady: () => false })
  const blindCatalog = await blind.list('en')
  assert.equal(blindCatalog.deckExecution.ready, false)
  assert.match(blindCatalog.deckExecution.reason, /read images|读图/)
  await assert.rejects(blind.runPpt({ images: [image], offlineOcr: true, language: 'en' }), /read images|读图/)

  // The legacy driver still demands the agent runtime, and a missing bundle
  // blocks both modes with the install affordance.
  const agentless = new host.SkillRunner({ ...base, deckMode: () => 'agent' })
  const agentCatalog = await agentless.list('en')
  assert.equal(agentCatalog.deckExecution.mode, 'agent')
  assert.equal(agentCatalog.deckExecution.ready, false)
  assert.match(agentCatalog.deckExecution.reason, /agent/i)
  const blindRegistry = { async list() { return [] }, async get() { return undefined } }
  const noBundle = new host.SkillRunner({ ...base, backend: { ...backend, registry: blindRegistry }, deckMode: () => 'local', deckChatReady: () => true })
  const noBundleCatalog = await noBundle.list('en')
  assert.equal(noBundleCatalog.deckExecution.ready, false)
  assert.match(noBundleCatalog.deckExecution.reason, /image-to-editable-ppt/)
})

await check('C11ppt-store immutable checkpoints survive Windows replacement locks, overlapping writes and partial files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ppt-checkpoint-'))
  let activeWrites = 0, maximumWrites = 0, renames = 0
  const io = { ...fsPromises,
    async rename() { renames++; throw Object.assign(new Error('Windows destination sharing violation'), { code: 'EPERM' }) },
    async writeFile(...args) { activeWrites++; maximumWrites = Math.max(maximumWrites, activeWrites); try { await new Promise(r => setTimeout(r, 10)); return await fsPromises.writeFile(...args) } finally { activeWrites-- } },
  }
  const store = new host.PptTaskStore(() => root, io)
  const task = { id: 'skillrun-lock-test', canvasId: 'ppt', skillId: 'ppt.fromImages', label: 'PPT', tier: 'heavy', status: 'queued', startedAt: 1 }
  try {
    mkdirSync(join(root, 'ppt-tasks'))
    writeFileSync(join(root, 'ppt-tasks', task.id + '.json'), JSON.stringify(task))
    const first = store.write(task)
    task.status = 'running'
    const second = store.write(task)
    task.status = 'completed'; task.finishedAt = 3
    const third = store.write(task)
    await Promise.all([first, second, third])
    assert.equal(renames, 0, 'PPT persistence must not replace a locked Windows destination')
    assert.equal(maximumWrites, 1, 'writes for the same task are serialized')
    const names = await fsPromises.readdir(join(root, 'ppt-tasks'))
    const snapshots = await Promise.all(names.filter(n => n !== task.id + '.json').sort().map(n => fsPromises.readFile(join(root, 'ppt-tasks', n), 'utf8').then(JSON.parse)))
    assert.deepEqual(snapshots.map(t => t.status), ['queued', 'running', 'completed'], 'each queued write captures its own immutable state')
    writeFileSync(join(root, 'ppt-tasks', `${task.id}.${Date.now()+60000}.dead-beef.json`), '{"status":')
    writeFileSync(join(root, 'ppt-tasks', `${task.id}.json.dead-beef.tmp`), '{"status":')
    const restored = await new host.PptTaskStore(() => root).list()
    assert.equal(restored.length, 1)
    assert.equal(restored[0].status, 'completed', 'partial checkpoints cannot hide the preceding complete snapshot')
    assert.equal(JSON.parse(readFileSync(join(root, 'ppt-tasks', task.id+'.json'), 'utf8')).status, 'queued', 'the legacy record was never overwritten')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// Standalone conversion exercises real task persistence and the shared runner,
// substituting only the agent/API calls (no paid models in regression tests).
await check('C11ppt standalone PPT validates input, preserves order, persists results and rejects incomplete outputs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ppt-conversion-'))
  const assets = ['first.png', 'second.png'].map(assetId => ({ assetId, url: `/api/dsh-imagegen/canvas/asset/${assetId}`, mime: 'image/png', bytes: pngBytes.length, width: 1, height: 1, origin: 'upload', name: assetId }))
  let mode = 'ok', stopped = 0, recordedPrompt = '', recordedInputs = [], failPersistence = false, failHistoryRead = false
  let release
  const backend = {
    ...canvasBackend,
    async readAsset(id) { return assets.some(asset => asset.assetId === id) ? { data: pngBytes, mime: 'image/png' } : undefined },
    async materialize(asset, target) { recordedInputs.push([asset.assetId, target]); writeFileSync(target, pngBytes) },
  }
  const options = { backend: { canvas: backend }, enabled: () => true, heavyEnabled: () => true, allowlist: () => [], runRoot: () => root, dataRoot: () => root, heavyTimeoutMs: () => 30_000, pptCommand: async () => '/test/python/bin/editppt' }
  const taskStore = new host.PptTaskStore(() => root)
  options.pptTasks = {
    async write(task) { if (failPersistence && task.status !== 'queued') throw Object.assign(new Error('EPERM: checkpoint could not be saved sk-private123456789'), { code: 'EPERM' }); return taskStore.write(task) },
    async list() { if (failHistoryRead) throw new Error('EPERM: task directory cannot be read'); return taskStore.list() },
  }
  const runner = new host.SkillRunner(options)
  const registry = { async list() { return [{ name: 'image-to-editable-ppt', description: 'PPT skill', path: '/upstream/image-to-editable-ppt/SKILL.md' }] }, async get() { return { name: 'image-to-editable-ppt', content: '# upstream body\nFollow upstream commands.' } } }
  runner.attach({ registry, agents: {
    available: () => true,
    async create(options) {
      recordedPrompt = options.systemPrompt
      return {
        session: { get seq() { return mode === 'agent-error' ? 1 : 0 }, eventAt() { return { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'NO_ADAPTER', message: 'Provider unavailable sk-private123456789' } } } } }, deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: 'agent result' }] }] }, followup() {},
        async whenIdle() {
          if (mode === 'hold') await new Promise(resolve => { release = resolve })
          if (mode === 'no-deck' || mode === 'agent-error') return
          const slides = mode === 'wrong-count' ? 1 : 2
          // A deck of full-page screenshots is the exact shape that used to be
          // published as `completed`: valid package, right page count, zero
          // editable objects.
          const raster = mode === 'raster-deck'
          const deck = mode === 'bad-zip' ? Buffer.from('not-a-pptx') : buildZip([
            // A real package needs the content map: the acceptance inspector
            // rejects a zip without it, exactly like PowerPoint would.
            { name: '[Content_Types].xml', body: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>' },
            { name: 'ppt/presentation.xml', body: '<p:presentation><p:sldSz cx="12192000" cy="6858000"/></p:presentation>' },
            ...Array.from({ length: slides }, (_, index) => ({ name: `ppt/slides/slide${index + 1}.xml`, body: raster
              ? '<p:sld><p:pic><p:blipFill><a:blip r:embed="rId1"/></p:blipFill><p:spPr><a:xfrm><a:ext cx="12192000" cy="6858000"/></a:xfrm></p:spPr></p:pic></p:sld>'
              : '<p:sld><p:sp><a:t>Editable text</a:t></p:sp></p:sld>' })),
          ])
          if (mode === 'upstream-final' || mode === 'unvalidated-final') {
            const final = join(options.cwd, 'output', 'upstream-run', 'final')
            mkdirSync(final, { recursive: true })
            writeFileSync(join(final, 'deck_edited.pptx'), deck)
            writeFileSync(join(final, 'validation.json'), JSON.stringify({ passed: mode === 'upstream-final' }))
            writeFileSync(join(final, 'run_summary.json'), JSON.stringify({ status: 'complete', page_count: 2, output: join(final, 'deck_edited.pptx'), validation: join(final, 'validation.json') }))
          } else {
            writeFileSync(join(options.cwd, 'output', 'final.pptx'), deck)
            // Upstream `run finalize` always leaves the report beside the deck.
            // A directly delivered deck without one is not an accepted run.
            if (mode !== 'no-report') writeFileSync(join(options.cwd, 'output', 'validation.json'), JSON.stringify({ passed: true }))
          }
        }, cancel() { stopped += 1; release?.() }, async dispose() {},
      }
    },
  } })
  const wait = async task => {
    for (let index = 0; index < 200 && ['running', 'queued'].includes(task.status); index++) await new Promise(resolve => setTimeout(resolve, 10))
    return task
  }
  try {
    await assert.rejects(runner.runPpt({ images: [], offlineOcr: true }), /1.?12|图片|images/)
    await assert.rejects(runner.runPpt({ images: [{ ...assets[0], assetId: 'missing' }], offlineOcr: true }), /图片|image/i)
    const task = await wait(await runner.runPpt({ images: assets, offlineOcr: true, language: 'zh' }))
    assert.equal(task.status, 'completed', JSON.stringify(task))
    assert.deepEqual(recordedInputs.slice(0, 2).map(([id]) => id), ['first.png', 'second.png'])
    assert.match(recordedPrompt, /upstream body/)
    assert.match(recordedPrompt, /\/upstream\/image-to-editable-ppt\/SKILL.md/)
    assert.match(recordedPrompt, /\/test\/python\/bin\/editppt/)
    assert.match(recordedPrompt, /prepare --no-text-hints/)
    assert.ok(task.output.nodes.some(node => node.metadata.asset?.name === 'final.pptx'))
    // Final persistence finishes just after the terminal status becomes visible.
    await new Promise(resolve => setTimeout(resolve, 30))
    const restarted = new host.SkillRunner(options)
    const restored = await restarted.pptTasks()
    assert.equal(restored[0].id, task.id)
    assert.equal(restored[0].status, 'completed')
    assert.ok(restored[0].agentSessionId?.startsWith('skillagent-'))
    assert.ok(restored[0].runDirectory?.includes(task.id))
    assert.equal(restored[0].output.nodes[0].metadata.asset.name, 'final.pptx')
    for (const bad of ['bad-zip', 'wrong-count', 'no-deck', 'no-report', 'raster-deck']) {
      mode = bad
      const failed = await wait(await runner.runPpt({ images: assets, offlineOcr: false, language: 'en' }))
      assert.equal(failed.status, 'failed', bad)
      assert.ok(failed.error)
      // The raster case is the regression this gate exists for: a valid package
      // with the right page count and zero editable objects must not pass.
      if (bad === 'raster-deck') assert.match(failed.error, /raster|位图/)
      if (bad === 'no-report') assert.match(failed.error, /report|校验报告/)
    }
    mode = 'upstream-final'
    const recovered = await wait(await runner.runPpt({ images: assets, offlineOcr: true, language: 'zh' }))
    assert.equal(recovered.status, 'completed', JSON.stringify(recovered))
    assert.ok(recovered.output.nodes.some(node => node.metadata.asset?.name === 'deck_edited.pptx'))
    mode = 'unvalidated-final'
    const unvalidated = await wait(await runner.runPpt({ images: assets, offlineOcr: true }))
    assert.equal(unvalidated.status, 'failed', 'unvalidated upstream final must not become successful')
    mode = 'agent-error'
    const providerError = await wait(await runner.runPpt({ images: assets, offlineOcr: true, language: 'zh' }))
    assert.equal(providerError.status, 'failed')
    assert.match(providerError.error, /NO_ADAPTER/)
    assert.ok(!providerError.error.includes('sk-private123456789'), 'provider error secrets are redacted')
    mode = 'hold'
    const live = await runner.runPpt({ images: assets, offlineOcr: true })
    for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const queued = await runner.runPpt({ images: assets, offlineOcr: true })
    assert.equal(await runner.cancel(queued.id), true)
    assert.equal(queued.status, 'cancelled')
    assert.equal(await runner.cancel(live.id), true)
    assert.equal(live.status, 'cancelled')
    assert.equal(stopped, 1)
    await new Promise(resolve => setTimeout(resolve, 30))
    const interrupted = { ...task, id: 'skillrun-interrupted', status: 'running' }
    writeFileSync(join(root, 'ppt-tasks', 'skillrun-interrupted.json'), JSON.stringify(interrupted))
    const afterRestart = await restarted.pptTasks()
    assert.equal(afterRestart.find(item => item.id === interrupted.id).status, 'failed')
    assert.ok(afterRestart.find(item => item.id === interrupted.id).error)
    failPersistence = true; mode = 'ok'
    const saveFailed = await wait(await runner.runPpt({ images: assets, offlineOcr: true }))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(saveFailed.status, 'completed', 'terminal checkpoint errors must not mark a generated PPT as failed')
    assert.equal(saveFailed.error, undefined)
    assert.ok(saveFailed.output.nodes.some(node => node.metadata.asset?.name === 'final.pptx'))
    assert.match(saveFailed.persistenceError, /EPERM/)
    assert.ok(!saveFailed.persistenceError.includes('sk-private123456789'))
    mode = 'no-deck'
    const realFailure = await wait(await runner.runPpt({ images: assets, offlineOcr: true }))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(realFailure.status, 'failed')
    assert.ok(!realFailure.error.includes('EPERM'), 'a history write failure must not overwrite the actual conversion error')
    assert.match(realFailure.persistenceError, /EPERM/)
    failHistoryRead = true
    assert.equal((await runner.pptTasks()).find(t => t.id === saveFailed.id).status, 'completed', 'live results remain accessible if history becomes unreadable')
    failHistoryRead = false; failPersistence = false
    const noAgent = new host.SkillRunner(options)
    await assert.rejects(noAgent.runPpt({ images: assets, offlineOcr: true }))
  } finally { release?.(); rmSync(root, { recursive: true, force: true }) }
})

await check('C11ppt routes refuse bad sources and expose durable conversion history', async () => {
  for (const body of [{ images: [], offlineOcr: true }, { images: [{ assetId: '../escape' }], offlineOcr: true }, { images: [{ assetId: 'x.png' }] }]) {
    const result = await post('/api/dsh-imagegen/ppt/run', body)
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'bad-request')
  }
  const list = await post('/api/dsh-imagegen/ppt/tasks', {})
  assert.equal(list.body.ok, true)
  assert.ok(Array.isArray(list.body.tasks))
})

await check('C11e an unknown skill id and a missing canvas fail with copy, not a crash', async () => {
  const unknown = await post('/api/dsh-imagegen/canvas/skills/run', {
    canvasId: 'nope', skillId: 'skill:does-not-exist', nodeIds: [],
  })
  assert.equal(unknown.body.ok, false)
  const created = await post('/api/dsh-imagegen/canvas/create', { title: 'gone' })
  const missing = await post('/api/dsh-imagegen/canvas/skills/run', {
    canvasId: `missing-${created.body.document.id}`, skillId: 'polish.text', nodeIds: ['x'],
  })
  assert.equal(missing.body.ok, false)
  assert.ok(typeof missing.body.message === 'string' && missing.body.message.length > 0)
})

await check('C11f skill routes answer in the caller language and reject unknown hints', async () => {
  const zh = await post('/api/dsh-imagegen/canvas/skills/list', { language: 'zh' })
  const en = await post('/api/dsh-imagegen/canvas/skills/list', { language: 'en' })
  const bogus = await post('/api/dsh-imagegen/canvas/skills/list', { language: 'not-a-locale' })
  const nameOf = (body, id) => body.skills.find(skill => skill.id === id).name
  assert.equal(nameOf(zh.body, 'polish.text'), '文本润色')
  assert.equal(nameOf(en.body, 'polish.text'), 'Polish text')
  // An unknown/absent hint falls back to the host resolver, never a raw key.
  assert.equal(nameOf(bogus.body, 'polish.text'), '文本润色')
  assert.ok(zh.body.reason === undefined || !String(zh.body.reason).includes('canvas.skills.'))
})

await check('C11g a scope-blind host registry still offers the local skill library', async () => {
  // The user's exact situation: the skill is installed under the local root,
  // while the registry the host-plane plugin can query answers nothing (on the
  // Web surface a preset owns local discovery, so the global layer is empty).
  const previous = [...skillRegistrySkills]
  skillRegistrySkills.length = 0
  const bundle = (name, body) => {
    mkdirSync(join(skillRegistryRoot, name), { recursive: true })
    writeFileSync(join(skillRegistryRoot, name, 'SKILL.md'), body)
  }
  const names = ['image-to-editable-ppt', 'local-worker', 'Bad_Name', 'user-only-thing']
  try {
    bundle('image-to-editable-ppt', '---\nname: image-to-editable-ppt\ndescription: Rebuild slides\n---\n\n# Deck\n')
    bundle('local-worker', '---\nname: local-worker\ndescription: Local notes worker\n---\n\n# Local\n\nlocal body marker\n')
    // Entries the host registry would drop: never offered to a node.
    bundle('Bad_Name', '---\nname: Bad_Name\ndescription: Wrong name shape\n---\n\n# Bad\n')
    bundle('user-only-thing', '---\nname: user-only-thing\ndescription: Slash command only\ndisable-model-invocation: true\n---\n\n# Human\n')

    const listed = await post('/api/dsh-imagegen/canvas/skills/list', {})
    const ids = listed.body.skills.map(skill => skill.id)
    assert.ok(ids.includes('skill:image-to-editable-ppt'), `missing the installed deck skill in ${JSON.stringify(ids)}`)
    assert.ok(ids.includes('skill:local-worker'), `missing the local skill in ${JSON.stringify(ids)}`)
    assert.equal(ids.includes('skill:Bad_Name'), false, `a non-kebab name must not be offered: ${JSON.stringify(ids)}`)
    assert.equal(ids.includes('skill:user-only-thing'), false, `a user-only skill must not be offered: ${JSON.stringify(ids)}`)
    // The built-in deck action keys its install hint off this list: the skill IS
    // installed, so the picker must stop telling the user to install it.
    assert.deepEqual([...listed.body.installed].sort(), ['image-to-editable-ppt', 'local-worker'])

    // The body loads from disk too, so a run is not silently instruction-less.
    const adapter = host.createSkillRegistryBackend({ async list() { return [] }, async get() { return undefined } }, { root: () => skillRegistryRoot })
    const definition = await adapter.get('local-worker')
    assert.equal(definition.name, 'local-worker')
    assert.match(definition.content, /local body marker/)
    assert.equal(await adapter.get('Bad_Name'), undefined)
    // A registry entry still wins a name collision (deployment outranks a user install).
    const merged = host.createSkillRegistryBackend({
      async list() { return [{ name: 'local-worker', description: 'registry wins', path: 'C:/repo/local-worker/SKILL.md' }] },
      async get() { return { name: 'local-worker', content: 'registry body' } },
    }, { root: () => skillRegistryRoot })
    assert.equal((await merged.list()).find(skill => skill.name === 'local-worker').description, 'registry wins')
    assert.equal((await merged.get('local-worker')).content, 'registry body')
  } finally {
    for (const name of names) rmSync(join(skillRegistryRoot, name), { recursive: true, force: true })
    skillRegistrySkills.push(...previous)
    // Leave the catalog a later check sees as the registry-only one again.
    const restored = await post('/api/dsh-imagegen/canvas/skills/list', {})
    assert.equal(restored.body.skills.some(skill => skill.id === 'skill:local-worker'), false)
  }
})

await check('C11h a heavy run composes its agent with the preset roster and a model route', async () => {
  // Creating an agent is not enough: on the Web surface every model-facing row
  // lives behind a preset, and the model route is not implied by the request.
  const seen = { sections: [] }
  const created = await host.createCanvasSkillAgent({
    agents: {
      async create(options) {
        seen.options = options
        // The real factory runs setup before it publishes the agent.
        await options.setup({
          systemPrompt: { section: input => seen.sections.push(input) },
        })
        return {
          agent: {
            session: { deriveMessages: () => [] },
            followup(message) {
              // Match native V4 admission: the old wrapper must fail before any model call.
              if (!message.source?.kind || message.source.kind === 'plugin') throw new Error('format v4 message requires a producer-owned source kind')
              seen.message = message
              seen.delivered = true
            },
            async whenIdle() {},
            cancel(cause) { seen.cancelled = cause },
          },
          async dispose() {},
        }
      },
    },
    presets: {
      async resolve(id) { seen.resolvedWith = id; return { id: 'standard' } },
      async mount(_ctx, id) { seen.mounted = id; return { id } },
    },
    defaultModel: { currentSelection: () => ({ provider: 'packyapi', model: 'deepseek-flash' }) },
    agentPreset: '',
    sessionId: 'skillagent-smoke',
    cwd: 'C:/runs/smoke',
    systemPrompt: 'SKILL BODY',
    fail: key => `copy:${key}`,
  })
  assert.equal(seen.resolvedWith, undefined, 'an empty setting must ask for the deployment default')
  assert.deepEqual(seen.options.agentOptions, { provider: 'packyapi', model: 'deepseek-flash' })
  assert.equal(seen.options.meta.agentPreset, 'standard')
  assert.equal(seen.options.meta.origin, 'subagent')
  assert.equal(seen.options.meta.cwd, 'C:/runs/smoke')
  assert.equal(seen.mounted, 'standard', 'the agent must join the preset, or it runs tool-less')
  assert.equal(seen.sections.length, 1)
  assert.equal(seen.sections[0].text, 'SKILL BODY')
  assert.equal(seen.sections[0].name, 'plugin:dsh-imagegen:canvas-skill')
  // Driving the handle narrows the DSH agent to what a run needs.
  created.followup('go')
  assert.equal(seen.delivered, true)
  assert.equal(seen.message.source.kind, 'plugin:dsh-imagegen')
  assert.equal('plugin' in seen.message.source, false)
  assert.equal(seen.message.content[0].text, 'go')
  created.cancel()
  assert.deepEqual(seen.cancelled, { kind: 'user' })
  await created.dispose()

  // A configured preset name wins over the deployment default.
  const named = {}
  await host.createCanvasSkillAgent({
    agents: {
      async create(options) {
        await options.setup({ systemPrompt: { section() {} } })
        return { agent: { session: { deriveMessages: () => [] }, followup() {}, async whenIdle() {}, cancel() {} }, async dispose() {} }
      },
    },
    presets: {
      async resolve(id) { named.resolvedWith = id; return { id: id ?? 'standard' } },
      async mount(_ctx, id) { named.mounted = id; return { id } },
    },
    defaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    agentPreset: 'deck-runner',
    sessionId: 'x',
    cwd: 'c',
    systemPrompt: 's',
    fail: key => key,
  })
  assert.equal(named.resolvedWith, 'deck-runner')
  assert.equal(named.mounted, 'deck-runner')

  // Without a default model the run fails with copy instead of starting a
  // model-less agent that dies on its first step.
  await assert.rejects(
    () => host.createCanvasSkillAgent({
      agents: { async create() { throw new Error('must not be reached') } },
      defaultModel: { currentSelection: () => ({}) },
      agentPreset: '',
      sessionId: 'x',
      cwd: 'c',
      systemPrompt: 's',
      fail: key => `copy:${key}`,
    }),
    /copy:canvas\.skills\.needModel/,
  )
})

await check('C11i a contained host Agent failure is surfaced instead of a missing-file error', async () => {
  let listener
  const created = await host.createCanvasSkillAgent({
    agents: { async create(options) {
      await options.setup({ on(name, callback) { if (name === 'agent/error') listener = callback }, systemPrompt: { section() {} } })
      return { agent: { session: { deriveMessages: () => [] }, followup() {}, async whenIdle() {
        listener({ agent: { id: 'failure-test' }, error: new Error('Model API returned 401 sk-fake123456789') })
      }, cancel() {} }, async dispose() {} }
    } },
    defaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    agentPreset: '', sessionId: 'failure-test', cwd: 'c', systemPrompt: 's',
  })
  await assert.rejects(created.whenIdle(), error => error.message.includes('401') && !error.message.includes('sk-fake123456789'))
  await created.dispose()
})

// ------------------------------------------- C12. local skill library

/** Minimal stored-method ZIP writer (the reader validates structure, not CRC). */
function buildZip(entries) {
  const locals = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const body = Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(entry.body, 'utf8')
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(0, 14) // crc (unused by the reader)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    name.copy(local, 30)
    locals.push(local, body)
    const head = Buffer.alloc(46 + name.length)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(20, 6)
    head.writeUInt16LE(0, 8)
    head.writeUInt16LE(0, 10) // stored
    head.writeUInt32LE(0, 16)
    head.writeUInt32LE(body.length, 20)
    head.writeUInt32LE(body.length, 24)
    head.writeUInt16LE(name.length, 28)
    head.writeUInt32LE(0, 38)
    head.writeUInt32LE(offset, 42)
    name.copy(head, 46)
    central.push(head)
    offset += local.length + body.length
  }
  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuffer, end])
}

await check('C12 install sources are classified without touching the network', () => {
  assert.deepEqual({ ...host.classifySource('https://github.com/ningzimu/image-to-editable-ppt-skill') }, {
    kind: 'github', owner: 'ningzimu', repo: 'image-to-editable-ppt-skill', ref: '', subpath: '',
  })
  // A blob/tree URL keeps its ref and subfolder so the bundle (not the file) installs.
  assert.deepEqual({ ...host.classifySource('https://github.com/o/r/tree/main/skills/deck') }, {
    kind: 'github', owner: 'o', repo: 'r', ref: 'main', subpath: 'skills/deck',
  })
  const raw = host.classifySource('https://raw.githubusercontent.com/o/r/main/SKILL.md')
  assert.equal(raw.kind, 'raw')
  assert.equal(raw.name, 'SKILL')
  assert.equal(host.classifySource('https://example.com/bundle.zip').kind, 'archive')
  assert.equal(host.classifySource('https://git.example.com/team/skill.git').kind, 'git')
  // Names are folder names: anything path-like is refused.
  assert.equal(host.isValidSkillName('image-to-editable-ppt'), true)
  assert.equal(host.isValidSkillName('../escape'), false)
  assert.equal(host.isValidSkillName(''), false)
})

await check('C12a the library lists, installs from an archive, replaces and removes', async () => {
  // A flat `<name>.md` skill and a bundle folder both count as installed.
  writeFileSync(join(skillLibraryRoot, 'flat-skill.md'), '---\nname: flat-skill\ndescription: A flat one\n---\n\n# Flat\n')
  mkdirSync(join(skillLibraryRoot, 'bundle-skill'), { recursive: true })
  writeFileSync(join(skillLibraryRoot, 'bundle-skill', 'SKILL.md'), '---\nname: bundle-skill\ndescription: A bundled one\n---\n\n# Bundle\n')

  const listed = await host.listLibrary({ root: skillLibraryRoot, networkAvailable: false })
  assert.equal(listed.networkAvailable, false)
  assert.deepEqual(listed.entries.map(entry => entry.name).sort(), ['bundle-skill', 'flat-skill'])
  assert.equal(listed.entries.find(entry => entry.name === 'bundle-skill').description, 'A bundled one')
  assert.ok(listed.catalog.some(source => source.name === 'image-to-editable-ppt'))

  // GitHub-shaped archive: one wrapper folder, bundle a level deeper.
  const archive = buildZip([
    { name: 'repo-main/', body: '' },
    { name: 'repo-main/SKILL.md', body: '---\nname: deck-maker\ndescription: Makes decks\n---\n\n# Deck\n' },
    { name: 'repo-main/scripts/run.py', body: 'print(1)\n' },
  ])
  assert.equal(host.readZipDirectory(archive).length, 3)
  const installed = await host.installFromArchive(archive, skillLibraryRoot, 'repo', false)
  assert.equal(installed, 'deck-maker')
  assert.equal(readFileSync(join(skillLibraryRoot, 'deck-maker', 'scripts', 'run.py'), 'utf8'), 'print(1)\n')
  // Without force a second install refuses instead of clobbering.
  await assert.rejects(
    () => host.installFromArchive(archive, skillLibraryRoot, 'repo', false),
    /已经安装/,
  )
  assert.equal(await host.installFromArchive(archive, skillLibraryRoot, 'repo', true), 'deck-maker')

  // An archive with no SKILL.md anywhere is rejected, not half-installed.
  const empty = buildZip([{ name: 'repo-main/README.md', body: 'nothing here\n' }])
  await assert.rejects(() => host.installFromArchive(empty, skillLibraryRoot, 'nope', true), /SKILL\.md/)

  assert.equal(await host.removeSkill('flat-skill', skillLibraryRoot), 'flat-skill')
  await assert.rejects(() => host.removeSkill('flat-skill', skillLibraryRoot), /没有找到/)
  await assert.rejects(() => host.removeSkill('../escape', skillLibraryRoot), /不合法/)
  const after = await host.listLibrary({ root: skillLibraryRoot, networkAvailable: false })
  assert.deepEqual(after.entries.map(entry => entry.name).sort(), ['bundle-skill', 'deck-maker'])
})

await check('C12b the library routes list, install from an upload, and remove', async () => {
  const initial = await post('/api/dsh-imagegen/canvas/skills/library', { language: 'zh' })
  assert.equal(initial.status, 200)
  assert.equal(initial.body.ok, true)
  assert.equal(initial.body.library.root, skillLibraryRoot)

  // The browser uploads the archive first (same route as a file node), then
  // installs it by asset reference.
  const archive = buildZip([{ name: 'bundle/SKILL.md', body: '---\nname: routed-skill\ndescription: From a route\n---\n\n# Routed\n' }])
  const uploaded = await fetch(`http://127.0.0.1:${port}/api/dsh-imagegen/canvas/file/upload?name=routed.zip`, {
    method: 'POST',
    headers: { 'content-type': 'application/zip' },
    body: archive,
  })
  const upload = await uploaded.json()
  assert.equal(upload.ok, true, JSON.stringify(upload))

  const install = await post('/api/dsh-imagegen/canvas/skills/install', {
    asset: upload.asset, name: 'routed', force: true, language: 'zh',
  })
  assert.equal(install.body.ok, true, JSON.stringify(install.body))
  assert.deepEqual(install.body.installed, ['routed-skill'])
  assert.ok(install.body.library.entries.some(entry => entry.name === 'routed-skill'))

  // An empty install request is a bad request, not a crash.
  const empty = await post('/api/dsh-imagegen/canvas/skills/install', {})
  assert.equal(empty.body.ok, false)
  assert.equal(empty.body.code, 'bad-request')

  const removed = await post('/api/dsh-imagegen/canvas/skills/remove', { name: 'routed-skill' })
  assert.equal(removed.body.ok, true, JSON.stringify(removed.body))
  assert.ok(!removed.body.library.entries.some(entry => entry.name === 'routed-skill'))
  const missing = await post('/api/dsh-imagegen/canvas/skills/remove', { name: 'never-installed' })
  assert.equal(missing.body.ok, false)
})

await check('C12c an install the host registry would ignore is refused with copy', async () => {
  // A non-kebab frontmatter name is dropped by the host provider: installing it
  // would look successful and stay unusable in every node.
  const badName = buildZip([{ name: 'b/SKILL.md', body: '---\nname: Bad_Name\ndescription: Wrong shape\n---\n\n# Bad\n' }])
  await assert.rejects(() => host.installFromArchive(badName, skillLibraryRoot, 'b', true), /kebab-case/)
  // Same for a bundle with no description at all.
  const noBlurb = buildZip([{ name: 'b/SKILL.md', body: '---\nname: no-blurb\n---\n\n# No blurb\n' }])
  await assert.rejects(() => host.installFromArchive(noBlurb, skillLibraryRoot, 'b', true), /description/)
  // A user-only skill is a legitimate install: the canvas just cannot run it.
  const userOnly = buildZip([{ name: 'b/SKILL.md', body: '---\nname: human-only\ndescription: Slash command\ndisable-model-invocation: true\n---\n\n# Human\n' }])
  assert.equal(await host.installFromArchive(userOnly, skillLibraryRoot, 'b', true), 'human-only')
  assert.equal(await host.removeSkill('human-only', skillLibraryRoot), 'human-only')

  // The panel explains the same verdicts it would otherwise leave silent.
  const issueRoot = mkdtempSync(join(tmpdir(), 'dsh-imagegen-smoke-issue-'))
  try {
    mkdirSync(join(issueRoot, 'bad-name'), { recursive: true })
    writeFileSync(join(issueRoot, 'bad-name', 'SKILL.md'), '---\nname: Bad_Name\ndescription: Wrong shape\n---\n\n# Bad\n')
    writeFileSync(join(issueRoot, 'loose.md'), '# No frontmatter at all\n')
    const listed = await host.listLibrary({
      root: issueRoot,
      networkAvailable: false,
      issueText: (issue, name) => `${issue}:${name}`,
    })
    const byName = new Map(listed.entries.map(entry => [entry.name, entry]))
    assert.equal(byName.get('Bad_Name').issue, 'bad-name:Bad_Name')
    assert.equal(byName.get('loose').issue, 'no-frontmatter:loose')
    // The disk scan still offers the loadable ones, and only those.
    assert.deepEqual((await host.listLocalSkills(issueRoot)).map(skill => skill.name), [])
  } finally {
    rmSync(issueRoot, { recursive: true, force: true })
  }
})

await check('C12d official PPT repository and explicit GitHub skill paths install the complete bundle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-imagegen-ppt-skill-'))
  const skill = '---\nname: image-to-editable-ppt\ndescription: Rebuild slides\n---\n\n# PPT\n'
  const other = '---\nname: other-skill\ndescription: Another skill\n---\n\n# Other\n'
  const files = [
    { name: 'repo-main/.github/workflows/ci.yml', body: 'name: test\n' },
    { name: 'repo-main/docs/readme.md', body: '# docs\n' },
    { name: 'repo-main/assets/logo.png', body: 'logo' },
    { name: 'repo-main/skills/image-to-editable-ppt/SKILL.md', body: skill },
    { name: 'repo-main/skills/image-to-editable-ppt/cli/pyproject.toml', body: '[project]\nname = "editppt"\n' },
    { name: 'repo-main/skills/image-to-editable-ppt/prompts/page-worker.md', body: '# Worker\n' },
  ]
  const archive = buildZip(files)
  const originalFetch = globalThis.fetch
  let requested = ''
  try {
    assert.equal(await host.installFromArchive(archive, root, 'repo', false), 'image-to-editable-ppt')
    assert.match(readFileSync(join(root, 'image-to-editable-ppt', 'cli', 'pyproject.toml'), 'utf8'), /editppt/)
    assert.match(readFileSync(join(root, 'image-to-editable-ppt', 'prompts', 'page-worker.md'), 'utf8'), /Worker/)

    globalThis.fetch = async url => { requested = String(url); return new Response(archive, { status: 200 }) }
    const source = 'https://github.com/ningzimu/image-to-editable-ppt-skill/tree/main/skills/image-to-editable-ppt'
    assert.equal(await host.installFromUrl(source, root, { force: true }), 'image-to-editable-ppt')
    assert.match(requested, /codeload\.github\.com\/ningzimu\/image-to-editable-ppt-skill\/zip\/main$/)
    const blob = 'https://github.com/ningzimu/image-to-editable-ppt-skill/blob/main/skills/image-to-editable-ppt/SKILL.md'
    assert.equal(await host.installFromUrl(blob, root, { force: true }), 'image-to-editable-ppt')
    await assert.rejects(
      () => host.installFromUrl('https://github.com/o/r/tree/main/skills/missing', root, { force: true }),
      /指定.*路径|路径.*不存在/,
      'a missing explicit path must not silently install a different skill',
    )
    await assert.rejects(
      () => host.installFromUrl('https://github.com/o/r/tree/main/../../outside', root, { force: true }),
      /路径.*不合法|路径.*无效/,
    )

    const multi = buildZip([...files, { name: 'repo-main/skills/other-skill/SKILL.md', body: other }])
    await assert.rejects(() => host.installFromArchive(multi, root, 'repo', true), /多个技能/)
    globalThis.fetch = async () => new Response(multi, { status: 200 })
    assert.equal(await host.installFromUrl(source, root, { force: true }), 'image-to-editable-ppt')
    assert.equal(await host.installFromUrl('https://github.com/o/r/tree/main/skills/other-skill', root, { force: true }), 'other-skill')
  } finally {
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------- C13. per-skill configuration surface

await check('C13a a skill.config.json is validated, bounded and versioned', () => {
  const parsed = host.parseSkillConfigManifest({
    version: 1,
    note: 'secrets stay local',
    fields: [
      { id: 'api-key', label: 'Key', type: 'secret', required: true, expose: true },
      { id: 'base-url', type: 'string', default: 'https://x/v1', expose: true },
      { id: 'Bad_Id', type: 'string' },
      { id: 'mode', type: 'select', options: [{ value: 'a', label: 'A' }, { value: 'b' }] },
    ],
    apply: [
      { kind: 'command', argv: ['tool', '--key', '{api-key}'], cwd: 'skill' },
      { kind: 'file', path: '~/.x/config.json', content: '{"url":"{base-url}"}' },
      { kind: 'nonsense' },
    ],
  })
  assert.equal(parsed.issue, undefined)
  // A bad field id and an unknown step kind are dropped, not fatal.
  assert.deepEqual(parsed.manifest.fields.map(field => field.id), ['api-key', 'base-url', 'mode'])
  // A secret can never be expository, whatever the declaration says.
  assert.equal(parsed.manifest.fields[0].expose, undefined)
  assert.equal(parsed.manifest.fields[1].expose, true)
  assert.equal(parsed.manifest.steps.length, 2)
  assert.equal(parsed.manifest.steps[0].cwd, 'skill')
  assert.equal(parsed.manifest.note, 'secrets stay local')

  assert.equal(host.parseSkillConfigManifest({ version: 2, fields: [{ id: 'a' }] }).issue, 'unsupported-version')
  assert.equal(host.parseSkillConfigManifest({ version: 1 }).issue, 'empty')
  assert.equal(host.parseSkillConfigManifest('nope').issue, 'unreadable')
  // Caps: only the first 32 fields survive.
  const many = host.parseSkillConfigManifest({
    version: 1,
    fields: Array.from({ length: 40 }, (_value, index) => ({ id: `f${index}` })),
  })
  assert.equal(many.manifest.fields.length, 32)

  // File targets: `~` expands, escapes and DSH control files are refused.
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  assert.equal(host.resolveConfigTarget('~/.editppt/config.yaml').path, join(homedir(), '.editppt', 'config.yaml'))
  assert.equal(host.resolveConfigTarget('relative/path').issue, 'refused-path')
  assert.equal(host.resolveConfigTarget(`${home}/../outside/config.yaml`).issue, 'refused-path')
  assert.equal(host.resolveConfigTarget(join(home, 'settings.yaml')).issue, 'refused-path')
  assert.equal(host.resolveConfigTarget(join(home, 'profiles', 'web', 'package.json')).issue, 'refused-path')
})

await check('C13b apply steps substitute values, honor guards and mask secrets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-imagegen-smoke-config-'))
  try {
    const parsed = host.parseSkillConfigManifest({
      version: 1,
      fields: [
        { id: 'api-key', label: 'Key', type: 'secret', required: true },
        { id: 'base-url', label: 'URL', type: 'string' },
        { id: 'ocr-token', label: 'OCR', type: 'secret' },
        { id: 'endpoint', label: 'Endpoint', type: 'string', required: true },
      ],
      apply: [
        { kind: 'command', argv: [process.execPath, '-e', 'console.log("echo " + process.argv[1])', '{api-key}'] },
        { kind: 'file', path: join(root, 'out', 'config.json'), content: '{"base":"{base-url}"}' },
        { kind: 'command', argv: [process.execPath, '-e', 'process.exit(9)'], when: { field: 'ocr-token', set: true } },
      ],
    })
    const declaration = { manifest: parsed.manifest, source: 'skill' }
    const values = host.valuesFor(declaration, { values: { 'deck/base-url': 'https://x/v1' }, secrets: { 'deck/api-key': 'sk-super-secret' } }, 'deck')
    assert.equal(values.get('api-key'), 'sk-super-secret')
    assert.deepEqual(host.missingFields(declaration, values), ['Endpoint'])

    const steps = await host.applySkillConfigSteps(declaration, values, { runRoot: root })
    assert.equal(steps.length, 3)
    // The secret is never echoed back to the panel.
    assert.equal(steps[0].ok, true)
    assert.equal(steps[0].detail.includes('sk-super-secret'), false)
    assert.equal(steps[0].output.includes('sk-super-secret'), false)
    assert.match(steps[0].output, /•••/)
    assert.equal(steps[1].ok, true)
    assert.equal(readFileSync(join(root, 'out', 'config.json'), 'utf8'), '{"base":"https://x/v1"}')
    // The guarded step is skipped: its field has no value.
    assert.equal(steps[2].detail, 'skipped')

    // A missing required value stops that step with copy, not a crash.
    const empty = host.valuesFor(declaration, { values: {}, secrets: {} }, 'deck')
    const failed = await host.applySkillConfigSteps(declaration, empty, { runRoot: root })
    assert.equal(failed[0].ok, false)
    assert.match(failed[0].output, /api-key/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await check('C13c the built-in recipe covers image-to-editable-ppt and a sidecar wins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-imagegen-smoke-recipe-'))
  try {
    const recipe = await host.readCanvasSkillConfig({ name: 'image-to-editable-ppt', root, store: { values: {}, secrets: {} } })
    assert.equal(recipe.declaration.source, 'plugin')
    assert.deepEqual(recipe.declaration.manifest.fields.map(field => field.id), ['image-api-key', 'image-base-url', 'image-model', 'paddle-ocr-token'])
    assert.deepEqual(recipe.view.missing, []) // OAuth is supported; API fallback is optional
    assert.equal(recipe.view.applicable, true)
    // The declared command is exactly what the skill documents.
    assert.ok(recipe.declaration.manifest.steps[0].argv.includes('editppt'))
    assert.ok(recipe.declaration.manifest.steps[0].argv.includes('{image-api-key}'))
    assert.deepEqual(recipe.declaration.manifest.steps[1].when, { field: 'paddle-ocr-token', set: true })

    // A skill's own sidecar takes over, and a broken one reports why.
    mkdirSync(join(root, 'image-to-editable-ppt'), { recursive: true })
    writeFileSync(join(root, 'image-to-editable-ppt', 'skill.config.json'), JSON.stringify({
      version: 1,
      fields: [{ id: 'own-field', label: 'Own', type: 'string' }],
      apply: [{ kind: 'file', path: join(root, 'own.txt'), content: '{own-field}' }],
    }))
    const own = await host.readCanvasSkillConfig({
      name: 'image-to-editable-ppt',
      entryPath: join(root, 'image-to-editable-ppt', 'SKILL.md'),
      root,
      store: { values: { 'image-to-editable-ppt/own-field': 'x' }, secrets: {} },
    })
    assert.equal(own.declaration.source, 'skill')
    assert.deepEqual(own.declaration.manifest.fields.map(field => field.id), ['own-field'])
    writeFileSync(join(root, 'image-to-editable-ppt', 'skill.config.json'), '{ not json')
    const broken = await host.readCanvasSkillConfig({
      name: 'image-to-editable-ppt',
      entryPath: join(root, 'image-to-editable-ppt', 'SKILL.md'),
      root,
      store: { values: {}, secrets: {} },
      issueText: issue => `copy:${issue}`,
    })
    assert.equal(broken.declaration, undefined)
    assert.equal(broken.view.issue, 'copy:unreadable')

    // A skill with no declaration and no recipe gets no configuration surface.
    const none = await host.readCanvasSkillConfig({ name: 'whatever-skill', root, store: { values: {}, secrets: {} } })
    assert.equal(none.view, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await check('C13d the config routes save and apply through the library backend', async () => {
  const seen = {}
  const previous = { save: skillLibraryFake.configSave, apply: skillLibraryFake.configApply }
  skillLibraryFake.configSave = async request => {
    seen.saved = request
    return { ok: true, library: await skillLibraryFake.list() }
  }
  skillLibraryFake.configApply = async request => {
    seen.applied = request
    return { ok: true, library: await skillLibraryFake.list(), steps: [{ kind: 'command', detail: 'editppt config --api-key •••', ok: true }] }
  }
  try {
    const saved = await post('/api/dsh-imagegen/canvas/skills/config/save', {
      name: 'image-to-editable-ppt',
      values: [{ id: 'image-api-key', value: 'sk-1' }, { bad: true }, { id: 'x' }],
      language: 'zh',
    })
    assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
    assert.deepEqual(seen.saved, { name: 'image-to-editable-ppt', values: [{ id: 'image-api-key', value: 'sk-1' }], language: 'zh' })

    const applied = await post('/api/dsh-imagegen/canvas/skills/config/apply', { name: 'image-to-editable-ppt', language: 'zh' })
    assert.equal(applied.body.ok, true, JSON.stringify(applied.body))
    assert.equal(applied.body.steps[0].kind, 'command')
    assert.equal(seen.applied.name, 'image-to-editable-ppt')

    const nameless = await post('/api/dsh-imagegen/canvas/skills/config/save', { values: [] })
    assert.equal(nameless.body.ok, false)
    assert.equal(nameless.body.code, 'bad-request')
  } finally {
    skillLibraryFake.configSave = previous.save
    skillLibraryFake.configApply = previous.apply
  }
})

await new Promise(resolve => server.close(resolve))

// -------------------------------------------------- D. client bundle shape
await check('D1 client bundle registers via __ModuleLoader__ and exposes the canvas raster and conversation-draft helpers', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let handoff
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (h) => { handoff = h } },
    },
  }
  sandbox.window.window = sandbox.window
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(handoff !== undefined, 'load() was called')
  assert.equal(handoff.id, '@dickpy/dsh-imagegen')
  assert.equal(typeof handoff.factory, 'function')
  // Evaluate the factory with stubbed platform modules; only the exports
  // surface is exercised (apply never runs without a real DOM). The react
  // stub needs the top-level APIs the inlined lucide-react icons touch.
  const stubs = {
    'react': {
      Fragment: 'Fragment',
      createContext: (value) => ({ Provider: () => null, Consumer: () => null, _currentValue: value }),
      createElement: () => null,
      forwardRef: (render) => ({ $$typeof: Symbol.for('react.forward_ref'), render }),
      memo: (fn) => ({ $$typeof: Symbol.for('react.memo'), type: fn }),
      useContext: () => ({}),
      useMemo: (factory) => factory(),
      useRef: () => ({ current: null }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
    'react-dom': {},
    'react-dom/client': { createRoot: () => ({ render: () => {}, unmount: () => {} }) },
    '@deepseek-ai/dsh-client-ui-primitives': {},
    '@deepseek-ai/dsh-client-store': { createSnapshotStore: (initial) => ({
      getSnapshot: () => initial,
      set: () => {},
      update: () => {},
      subscribe: () => () => {},
    }) },
  }
  const required = []
  const exportsOf = handoff.factory((spec) => {
    required.push(spec)
    const stub = stubs[spec]
    if (stub === undefined) throw new Error(`unexpected require: ${spec}`)
    return stub
  })
  assert.equal([...new Set(required)].sort().join(','), Object.keys(stubs).sort().join(','))
  assert.equal(typeof exportsOf.apply, 'function')
  // Cross-realm array (VM context): compare contents, not identity.
  assert.equal([...exportsOf.inject].join(','), 'slots,locale,connection,sessions,conversation')

  // --- canvas raster helpers (image-ops.ts), reachable only through the bundle
  // Cross-realm values (VM context): spread into local objects before comparing.
  const { containRect, rectBetween, rectToPixels, removeBackground, autoRemoveBackground, transparencyRatio, drawAnnotation, compositeAnnotatedResult } = exportsOf
  const { conversationInput, createConversationDrafts, releaseConversationDrafts, addConversationAttachments, removeConversationAttachment } = exportsOf
  // Letterbox: a 200x100 image inside a 100x100 node body.
  assert.deepEqual({ ...containRect(100, 100, 200, 100) }, { left: 0, top: 25, width: 100, height: 50 })
  // Dragging across the letterboxed image yields the full normalized rect.
  assert.deepEqual(
    { ...rectBetween({ x: 0, y: 25 }, { x: 100, y: 75 }, { left: 0, top: 25, width: 100, height: 50 }) },
    { x: 0, y: 0, width: 1, height: 1 },
  )
  // Drags that leave the image clamp to [0,1] instead of going negative.
  assert.deepEqual(
    { ...rectBetween({ x: -50, y: -50 }, { x: 10, y: 37.5 }, { left: 0, top: 25, width: 100, height: 50 }) },
    { x: 0, y: 0, width: 0.1, height: 0.25 },
  )
  // Normalized rect -> pixels, kept inside the canvas bounds.
  assert.deepEqual({ ...rectToPixels({ x: 0.5, y: 0.5, width: 0.75, height: 0.75 }, 200, 100) }, { x: 100, y: 50, width: 100, height: 50 })

  // Minimal 2D canvas mock: enough of the API for the matting, annotation and
  // composite helpers (createElement/getImageData/putImageData/drawImage/fillRect
  // plus destination-out erasing) to run headless.
  const makeCanvas = (width = 0, height = 0, fill) => {
    let pixels = null
    const canvas = { width, height }
    const ensure = () => {
      const size = canvas.width * canvas.height * 4
      if (pixels === null || pixels.length !== size) {
        pixels = new Uint8ClampedArray(size)
        if (fill !== undefined) fill(pixels, canvas.width, canvas.height)
      }
      return pixels
    }
    // `_data` mirrors a real canvas: allocated lazily, filled by drawImage.
    Object.defineProperty(canvas, '_data', { get: () => ensure(), set: next => { pixels = next } })
    const drawImage = (source, ...args) => {
      const dest = ensure()
      const src = source?._data
      if (src === undefined) return
      const sourceWidth = source.width
      const sourceHeight = source.height
      let sx = 0
      let sy = 0
      let sWidth = sourceWidth
      let sHeight = sourceHeight
      let dx = 0
      let dy = 0
      let dWidth = canvas.width
      let dHeight = canvas.height
      if (args.length === 2) { dx = args[0]; dy = args[1] }
      else if (args.length === 4) { dx = args[0]; dy = args[1]; dWidth = args[2]; dHeight = args[3] }
      else if (args.length === 8) { [sx, sy, sWidth, sHeight, dx, dy, dWidth, dHeight] = args }
      for (let y = 0; y < dHeight; y += 1) {
        const sourceY = Math.min(sourceHeight - 1, sy + Math.floor((y * sHeight) / dHeight))
        for (let x = 0; x < dWidth; x += 1) {
          const sourceX = Math.min(sourceWidth - 1, sx + Math.floor((x * sWidth) / dWidth))
          const from = (sourceY * sourceWidth + sourceX) * 4
          const to = ((dy + y) * canvas.width + dx + x) * 4
          if (to < 0 || to + 3 >= dest.length) continue
          const alpha = src[from + 3] / 255
          if (alpha === 0) continue
          for (let channel = 0; channel < 3; channel += 1) {
            dest[to + channel] = Math.round(src[from + channel] * alpha + dest[to + channel] * (1 - alpha))
          }
          dest[to + 3] = Math.round((alpha + (dest[to + 3] / 255) * (1 - alpha)) * 255)
        }
      }
    }
    const fillRect = (x, y, w, h) => {
      const dest = ensure()
      const erase = canvas.__composite === 'destination-out'
      const hex = /^#([0-9a-f]{6})$/i.exec(String(canvas.__fillStyle ?? ''))
      const red = hex === null ? 0 : parseInt(hex[1].slice(0, 2), 16)
      const green = hex === null ? 0 : parseInt(hex[1].slice(2, 4), 16)
      const blue = hex === null ? 0 : parseInt(hex[1].slice(4, 6), 16)
      for (let py = Math.max(0, Math.round(y)); py < Math.min(canvas.height, Math.round(y + h)); py += 1) {
        for (let px = Math.max(0, Math.round(x)); px < Math.min(canvas.width, Math.round(x + w)); px += 1) {
          const offset = (py * canvas.width + px) * 4
          if (erase) { dest[offset] = 0; dest[offset + 1] = 0; dest[offset + 2] = 0; dest[offset + 3] = 0 }
          else { dest[offset] = red; dest[offset + 1] = green; dest[offset + 2] = blue; dest[offset + 3] = 255 }
        }
      }
    }
    canvas.getContext = () => ({
      getImageData: () => ({ data: ensure(), width: canvas.width, height: canvas.height }),
      putImageData: image => { ensure().set(image.data) },
      drawImage,
      fillRect,
      save() {}, restore() {}, strokeRect() {}, fillText() {},
      measureText: () => ({ width: 8 }),
      get fillStyle() { return canvas.__fillStyle ?? '#000000' },
      set fillStyle(value) { canvas.__fillStyle = value },
      get globalCompositeOperation() { return canvas.__composite ?? 'source-over' },
      set globalCompositeOperation(value) { canvas.__composite = value },
    })
    canvas.toDataURL = () => 'data:image/png;base64,AAAA'
    ensure()
    return canvas
  }
  // White backdrop with a red square in the middle.
  const subjectCanvas = makeCanvas(64, 64, (data, width) => {
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const offset = (y * width + x) * 4
        const subject = x >= 20 && x < 44 && y >= 20 && y < 44
        data[offset] = subject ? 220 : 255
        data[offset + 1] = subject ? 40 : 255
        data[offset + 2] = subject ? 60 : 255
        data[offset + 3] = 255
      }
    }
  })
  // image-ops reads globalThis.document inside the VM realm, so the stub has
  // to live on the sandbox global, not on this module's globalThis.
  sandbox.document = { createElement: () => makeCanvas() }
  try {
    const removed = removeBackground(subjectCanvas)
    assert.ok(removed.removedRatio > 0.5 && removed.removedRatio < 0.95, `border backdrop removed, got ${removed.removedRatio}`)
    const output = removed.canvas._data
    assert.equal(output[0 * 4 + 3], 0, 'the corner is fully transparent')
    assert.equal(output[(32 * 64 + 32) * 4 + 3], 255, 'the subject stays opaque')
    assert.equal(output[(32 * 64 + 32) * 4], 220, 'the subject keeps its color')
    assert.equal(output[(0 * 64 + 32) * 4 + 3], 0, 'the top edge is transparent')
    assert.ok(transparencyRatio(removed.canvas) > 0.4, 'the cut-out is detected as transparent')
    // A uniform image has no distinguishable background: nothing is removed.
    const flat = makeCanvas(32, 32, data => data.fill(200))
    assert.equal(autoRemoveBackground(flat).removedRatio, 0, 'a flat image is left untouched')
    // Annotation marks are burned into a copy, not the source.
    const marked = drawAnnotation(subjectCanvas, [{ rect: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, index: 0 }])
    assert.equal(marked.width, 64)
    assert.equal(marked._data[(0 * 64 + 0) * 4], 255, 'outside the box the pixels are unchanged')
    assert.equal(subjectCanvas._data[(20 * 64 + 20) * 4], 220, 'the source image is not modified')

    // 标注 composite: the model's "result" keeps the marker everywhere, but the
    // final image must show generated pixels only inside the box and the clean
    // original outside it.
    const modelResult = makeCanvas(64, 64, data => { for (let i = 0; i < data.length; i += 4) { data[i] = 7; data[i + 1] = 7; data[i + 2] = 7; data[i + 3] = 255 } })
    const cleanOriginal = makeCanvas(64, 64, data => { for (let i = 0; i < data.length; i += 4) { data[i] = 200; data[i + 1] = 200; data[i + 2] = 200; data[i + 3] = 255 } })
    const composited = compositeAnnotatedResult(modelResult, cleanOriginal, [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }], 0)
    const pixels = composited._data
    const at = (x, y) => pixels[(y * 64 + x) * 4]
    assert.equal(at(32, 32), 7, 'inside the box the generated content is kept')
    assert.equal(at(4, 4), 200, 'outside the box the clean original is restored')
    assert.equal(at(60, 60), 200, 'the marker in the result is overwritten outside the box')
    // The inset shaves the marker stroke that sits on the box border.
    const inset = compositeAnnotatedResult(modelResult, cleanOriginal, [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }], 4)._data
    assert.equal(inset[(16 * 64 + 16) * 4], 200, 'the inset restores the pixels right on the box edge')
  } finally {
    delete sandbox.document
  }

  // --- conversation draft bridge (conversation-sync.ts)
  // DSH renamed the image-only draft verbs to attachment-wide ones in 0.1.5
  // (`createDrafts` / `releaseDraftAttachments` / `input.addAttachments`), so
  // the panel must drive whichever pair the running shell exposes instead of
  // calling a verb that no longer exists (#18).
  const modernCalls = []
  const modernInput = {
    addAttachments: (ids) => { modernCalls.push(`add:${ids.join(',')}`); return true },
    removeAttachment: (id) => { modernCalls.push(`remove:${id}`) },
    addImages: () => { throw new Error('the legacy verb was called on a 0.1.5+ shell') },
  }
  const modern = {
    createDrafts: (sessionId, files) => {
      modernCalls.push(`create:${sessionId}:${files.length}`)
      return [{ id: 'draft-1', kind: 'image' }]
    },
    releaseDraftAttachments: (drafts) => { modernCalls.push(`release:${drafts.length}`) },
    createDraftImages: () => { throw new Error('the legacy verb was called on a 0.1.5+ shell') },
  }
  const modernDrafts = createConversationDrafts(modern, 'session-1', ['file'])
  assert.equal(modernDrafts.map(draft => draft.id).join(','), 'draft-1', 'a 0.1.5+ shell hands the drafts back')
  assert.equal(addConversationAttachments(conversationInput(modernInput), modernDrafts.map(draft => draft.id)), true)
  removeConversationAttachment(conversationInput(modernInput), 'draft-1')
  releaseConversationDrafts(modern, modernDrafts)
  assert.equal(modernCalls.join(' | '), 'create:session-1:1 | add:draft-1 | remove:draft-1 | release:1')

  // A 0.1.2 shell keeps the image-only names; the bridge must not reach for the
  // newer verbs there either.
  const legacyCalls = []
  const legacy = {
    createDraftImages: (files) => {
      legacyCalls.push(`createImages:${files.length}`)
      return [{ id: 'legacy-1' }]
    },
    releaseDraftImages: (drafts) => { legacyCalls.push(`releaseImages:${drafts.length}`) },
  }
  const legacyInput = {
    addImages: (ids) => { legacyCalls.push(`addImages:${ids.join(',')}`); return true },
    removeImage: (id) => { legacyCalls.push(`removeImage:${id}`) },
  }
  const legacyDrafts = createConversationDrafts(legacy, 'session-1', ['file'])
  assert.equal(addConversationAttachments(conversationInput(legacyInput), legacyDrafts.map(draft => draft.id)), true)
  removeConversationAttachment(conversationInput(legacyInput), 'legacy-1')
  releaseConversationDrafts(legacy, legacyDrafts)
  assert.equal(legacyCalls.join(' | '), 'createImages:1 | addImages:legacy-1 | removeImage:legacy-1 | releaseImages:1')

  // A shell exposing neither pair reports the gap (the panel shows its
  // localized "unavailable" copy) and release stays a no-op instead of throwing
  // the `releaseDraftImages is not a function` TypeError that masked the real
  // failure in #18.
  assert.equal(createConversationDrafts({}, 'session-1', ['file']), undefined)
  assert.equal(addConversationAttachments(conversationInput({}), ['draft-1']), undefined)
  releaseConversationDrafts({}, [])
  releaseConversationDrafts({}, [{ id: 'draft-1' }])
})

await check('D2 the client bundle ships the canvas skill + file-node surface', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // Copy: the skill picker, the polish menu and the file-node strings all ride
  // the same dictionary as every other panel label.
  for (const needle of [
    'canvas.skills.pickerTitle',
    'canvas.skills.fileNode',
    'canvas.skills.pptDesc',
    'canvas.skills.libraryTitle',
    'canvas.skills.installNow',
    'canvas.polish.formal',
    'settings.skillsEnabled',
    'canvas.preview.expand',
    'canvas.preview.textTruncated',
    'canvas.preview.reason.unreadable',
  ]) {
    assert.ok(source.includes(needle), `client bundle is missing ${needle}`)
  }
  // Endpoints: the browser half must call the exact routes the host registers.
  for (const route of [
    '/api/dsh-imagegen/canvas/file/upload',
    '/api/dsh-imagegen/canvas/file/preview',
    '/api/dsh-imagegen/canvas/skills/list',
    '/api/dsh-imagegen/canvas/skills/run',
    '/api/dsh-imagegen/canvas/skills/task',
    '/api/dsh-imagegen/canvas/skills/cancel',
    '/api/dsh-imagegen/canvas/skills/library',
    '/api/dsh-imagegen/canvas/skills/install',
    '/api/dsh-imagegen/canvas/skills/remove',
  ]) {
    assert.ok(source.includes(route), `client bundle is missing route ${route}`)
  }
  // The heavy-tier confirmation and the batch cap are UI-side gates.
  assert.ok(source.includes('canvas.skills.confirmBody'))
  assert.ok(source.includes('canvas.skills.batchTooMany'))
})

// ------------------------------- D3 sidebar entry adapters across shell layouts
await check('D3 sidebar surfaces mount in the shell, self-heal after rebuilds, and report one they cannot reach (#20)', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM(
    '<!doctype html><html lang="zh-CN"><head></head><body>'
    // DSH Desktop renders the upstream sidebar inside a surface of its own, so
    // the web shell markers the plugin used to look for are nowhere on the path
    // and the mount silently bailed out (#20).
    + '<aside class="dshDesktopSidebarSurface">'
    + '<div class="dshDesktopUpstreamSidebar">'
    + '<div class="xUkysG_root">'
    + '<div class="xUkysG_logoRow"><button class="xUkysG_brandButton" aria-label="DSH">DSH</button></div>'
    + '<button class="xUkysG_newSession" aria-label="New session">New session</button>'
    + '<div data-other-sidebar-plugin>Other plugin</div>'
    + '<div class="xUkysG_scrollRegion"><div class="xUkysG_scrollArea">'
    + '<nav class="xUkysG_panelList" aria-label="Global panels">'
    + '<div class="xUkysG_panelEntry"><button class="xUkysG_panelRow" aria-label="插件">插件</button></div>'
    + '<div class="xUkysG_panelEntry"><button class="xUkysG_panelRow" aria-label="自动化任务">自动化任务</button></div>'
    + '</nav>'
    + '<div class="xUkysG_regionArea"></div>'
    + '</div></div>'
    + '</div>'
    + '</div>'
    + '</aside>'
    + '</body></html>',
    { pretendToBeVisual: true },
  )
  const jsdomWindow = dom.window
  const jsdomDocument = jsdomWindow.document
  // The "stayed unmounted" watchdog is a five second timer; shrink it so the
  // check does not idle for real seconds.
  const realSetTimeout = jsdomWindow.setTimeout.bind(jsdomWindow)
  jsdomWindow.setTimeout = (fn, delay, ...args) => realSetTimeout(fn, Math.min(Number(delay) || 0, 20), ...args)
  const warnings = []
  const sandbox = {
    window: jsdomWindow,
    document: jsdomDocument,
    MutationObserver: jsdomWindow.MutationObserver,
    HTMLElement: jsdomWindow.HTMLElement,
    console: {
      log: (...args) => console.log(...args),
      warn: (...args) => { warnings.push(args.join(' ')) },
      error: (...args) => console.error(...args),
      info: (...args) => console.info(...args),
      debug: (...args) => console.debug(...args),
    },
  }
  // Same stub set as D1: the surfaces are reached through the bundle export surface.
  const stubs = {
    'react': {
      Fragment: 'Fragment',
      createContext: (value) => ({ Provider: () => null, Consumer: () => null, _currentValue: value }),
      createElement: () => null,
      forwardRef: (render) => ({ $$typeof: Symbol.for('react.forward_ref'), render }),
      memo: (fn) => ({ $$typeof: Symbol.for('react.memo'), type: fn }),
      useContext: () => ({}),
      useMemo: (factory) => factory(),
      useRef: () => ({ current: null }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
    'react-dom': {},
    'react-dom/client': { createRoot: () => ({ render: () => {}, unmount: () => {} }) },
    'lucide-react': new Proxy({}, { get: () => () => null }),
    '@deepseek-ai/dsh-client-ui-primitives': {},
    '@deepseek-ai/dsh-client-store': { createSnapshotStore: (initial) => ({
      getSnapshot: () => initial,
      set: () => {},
      update: () => {},
      subscribe: () => () => {},
    }) },
  }
  let handoff
  sandbox.window.__ModuleLoader__ = { load: (h) => { handoff = h } }
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const exportsOf = handoff.factory((spec) => {
    const stub = stubs[spec]
    if (stub === undefined) throw new Error(`unexpected require: ${spec}`)
    return stub
  })
  const { findSidebarRoot, mount } = exportsOf.sidebarEntryTestHooks
  assert.equal(typeof findSidebarRoot, 'function')
  assert.equal(typeof mount, 'function')

  // --- desktop shell: the wrapper owning the shell button is the mount point.
  const desktopRoot = findSidebarRoot()
  assert.equal(desktopRoot?.className, 'xUkysG_root', 'the desktop sidebar surface resolves to the wrapper that owns the shell button')
  const disposeDesktop = mount()
  const historyHost = jsdomDocument.querySelector('[data-dsh-imagegen-history-host]')
  assert.ok(historyHost !== null, 'the history host mounts inside the desktop sidebar')
  assert.equal(historyHost.parentElement.className, 'xUkysG_regionArea')
  assert.equal(desktopRoot.getAttribute('data-dsh-imagegen-sidebar-root'), '', 'the resolved shell root is marked')
  const shellButton = jsdomDocument.querySelector('.xUkysG_newSession')
  assert.equal(shellButton.hasAttribute('data-dsh-imagegen-new-session'), true, 'the native action is marked so the studio keeps it visible')
  assert.equal(shellButton.style.display, '', 'the shell New Session button keeps its native display')
  assert.equal(shellButton.hasAttribute('aria-hidden'), false)
  assert.equal(shellButton.tabIndex, 0)
  const brandButton = jsdomDocument.querySelector('.xUkysG_brandButton')
  assert.equal(brandButton.style.display, '', 'the brand button is never hidden')
  // The 0.2.x scroll wrappers carry the region, so the allow-list must keep them.
  assert.equal(jsdomDocument.querySelector('.xUkysG_scrollArea').hasAttribute('data-dsh-imagegen-sidebar-keep'), true, 'the scroll area is marked keep')
  assert.equal(jsdomDocument.querySelector('.xUkysG_scrollRegion').hasAttribute('data-dsh-imagegen-sidebar-keep'), true, 'the scroll region is marked keep')
  assert.equal(jsdomDocument.querySelector('[data-dsh-imagegen-panel-entry]'), null, 'no launcher row is injected into the shell DOM')

  jsdomDocument.documentElement.setAttribute('data-dsh-imagegen-active', '')
  assert.notEqual(jsdomWindow.getComputedStyle(shellButton).display, 'none', 'the native New Session action stays visible under the shipped studio CSS')
  assert.notEqual(jsdomWindow.getComputedStyle(jsdomDocument.querySelector('.xUkysG_panelList')).display, 'none', 'the panel list stays visible in the studio')
  assert.equal(jsdomWindow.getComputedStyle(desktopRoot.querySelector('[data-other-sidebar-plugin]')).display, 'none', 'unrelated sidebar plugin entries remain hidden')
  jsdomDocument.documentElement.removeAttribute('data-dsh-imagegen-active')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(warnings.length, 0, `a mounted sidebar surface logs nothing: ${warnings.join(' | ')}`)

  disposeDesktop()
  assert.equal(jsdomDocument.querySelector('[data-dsh-imagegen-history-host]'), null, 'the disposer takes the history host back out')
  assert.equal(shellButton.hasAttribute('data-dsh-imagegen-new-session'), false, 'the temporary action marker is removed on unload')
  assert.equal(desktopRoot.hasAttribute('data-dsh-imagegen-sidebar-root'), false, 'the root marker is cleared on unload')
  assert.equal(jsdomDocument.querySelector('.xUkysG_scrollArea').hasAttribute('data-dsh-imagegen-sidebar-keep'), false, 'the keep chain is cleared on unload')

  // --- unknown shell: no marker class and no data hook anywhere, only the brand
  // row plus the shell button's accessible name.
  jsdomDocument.body.innerHTML =
    '<div class="zzzShell">'
    + '<div class="zzz_logoRow"><button class="zzz_brand">brand</button></div>'
    + '<button aria-label="New session">+</button>'
    + '<div class="zzz_regionArea"></div>'
    + '</div>'
  const unknownRoot = findSidebarRoot()
  assert.equal(unknownRoot?.className, 'zzzShell', 'a shell without our markers resolves through the brand row and the button name')
  const disposeUnknown = mount()
  assert.equal(jsdomDocument.querySelector('[data-dsh-imagegen-history-host]').parentElement.className, 'zzz_regionArea')
  assert.equal(jsdomDocument.querySelector('.zzzShell > button[aria-label="New session"]').style.display, '', 'the shell button stays visible in an unknown shell too')

  // React may rebuild the whole region: the observer re-homes the history host
  // instead of leaving it on a detached node.
  jsdomDocument.querySelector('.zzz_regionArea').remove()
  const rebuiltRegion = jsdomDocument.createElement('div')
  rebuiltRegion.className = 'zzz_regionArea'
  unknownRoot.append(rebuiltRegion)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(jsdomDocument.querySelectorAll('[data-dsh-imagegen-history-host]').length, 1, 'a rebuilt region never duplicates the host')
  assert.equal(jsdomDocument.querySelector('[data-dsh-imagegen-history-host]').parentElement, rebuiltRegion, 'the host follows the rebuilt region')
  disposeUnknown()
  assert.equal(jsdomDocument.querySelector('[data-dsh-imagegen-history-host]'), null)

  // --- a sidebar with no workspace region has nowhere to put the history: say
  // so once instead of failing silently, which is exactly what made #20 hard to
  // diagnose.
  jsdomDocument.body.innerHTML =
    '<div data-pane="sidebar">'
    + '<div class="logoRow"><button class="brandButton" aria-label="Collapse sidebar">SESSION-TITLE-MUST-NOT-BE-LOGGED</button></div>'
    + '</div>'
  const disposeUnmounted = mount()
  assert.equal(jsdomDocument.querySelector('[data-dsh-imagegen-history-host]'), null, 'no history host mounts without a region')
  assert.equal(jsdomDocument.querySelector('.brandButton').style.display, '', 'the brand button is not mistaken for the new-session control')
  await new Promise(resolve => setTimeout(resolve, 60))
  const warning = warnings.find(line => line.includes('sidebar surfaces stayed unmounted'))
  assert.ok(warning !== undefined, `an unreachable shell is reported instead of failing silently: ${warnings.join(' | ')}`)
  assert.match(warning, /workspace region not found/)
  assert.match(warning, /body>div/, 'the warning carries a shell probe for bug reports')
  assert.equal(warning.includes('SESSION-TITLE-MUST-NOT-BE-LOGGED'), false, 'the probe never dumps sidebar content')
  disposeUnmounted()
  jsdomWindow.setTimeout = realSetTimeout
})

await check('C14 editable poster recipes survive host saves without changing legacy nodes', async () => {
  const document = await host.canvasStore.create('poster persistence')
  const asset = await host.canvasStore.putImage({ data: Buffer.from('poster fixture'), mime: 'image/png', width: 1000, height: 700, origin: 'upload' })
  const poster = { version: 1, width: 1000, height: 700, background: asset, layers: [
    { id: 'headline', type: 'text', x: 20, y: 30, width: 600, text: '价格 ¥169\n新品上市', fontSize: 48, fontFamily: 'sans-serif', color: '#ffffff', bold: true, align: 'center' },
    { id: 'logo', type: 'image', x: 700, y: 50, width: 100, height: 70, asset },
  ] }
  const original = { id: 'original', type: 'image', title: 'original', x: 0, y: 0, width: 240, height: 240, metadata: { asset, status: 'success' } }
  const result = { ...original, id: 'poster', metadata: { asset, status: 'success', poster } }
  const saved = await host.canvasStore.save({ ...document, nodes: [original, result] }, document.revision)
  const reopened = await host.canvasStore.read(saved.id)
  assert.deepEqual(reopened.nodes[0], original, 'legacy image node is unchanged')
  assert.deepEqual(reopened.nodes[1].metadata.poster, poster, 'all text, image assets, and layer order survive disk persistence')
  for (const bad of [
    { ...poster, width: 0 }, { ...poster, height: 999999 },
    { ...poster, layers: [{ ...poster.layers[0], fontSize: null }] },
    { ...poster, layers: [{ ...poster.layers[0], text: 'x'.repeat(4001) }] },
    { ...poster, layers: [{ ...poster.layers[1], asset: { ...asset, url: 'https://example.test/logo.png' } }] },
    { ...poster, layers: Array.from({ length: 41 }, (_, i) => ({ ...poster.layers[0], id: `text-${i}` })) },
  ]) {
    await assert.rejects(() => host.canvasStore.save({ ...saved, nodes: [{ ...result, metadata: { asset, poster: bad } }] }, saved.revision), /malformed/)
  }
  assert.deepEqual((await host.canvasStore.read(saved.id)).nodes[1].metadata.poster, poster, 'invalid saves do not corrupt the existing document')
})

await check('D4 history surfaces keep an opaque base when the host background alias is transparent (#53)', () => {
  const source = readFileSync(new URL('../src/client/panel.module.css', import.meta.url), 'utf8')
  for (const selector of ['.sidebarHistoryHost', '.panel']) {
    const escapedSelector = selector.replace('.', '\\.')
    const block = new RegExp(`${escapedSelector}\\s*\\{([^}]+)\\}`).exec(source)?.[1]
    assert.ok(block !== undefined, `${selector} has a dedicated background rule`)
    assert.match(block, /background-color:\s*Canvas;/, `${selector} has an opaque system-color base`)
    assert.match(block, /var\(--dsw-alias-bg-base,\s*transparent\)/, `${selector} tolerates the host base alias being unset`)
    assert.match(block, /var\(--dsw-alias-bg-layer-1,\s*Canvas\)/, `${selector} has a lower theme/system fallback`)
  }
})

// --------------- E. full client apply in jsdom (mounts the sidebar entry)
await check('E1 client apply mounts the sidebar entry and studio (jsdom)', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM(
    '<!doctype html><html lang="zh-CN"><head></head><body>'
    + '<div data-pane="sidebar"><div class="logoRow"><button class="newSession">New session</button></div>'
    // 0.2.x sidebar: the global panel list (插件 / 自动化任务) and the workspace
    // region share one scroll wrapper; the plugin's row joins that list.
    + '<div class="smoke_scrollArea">'
    + '<nav class="smoke_panelList" aria-label="panels">'
    + '<div class="smoke_panelEntry"><button class="smoke_panelRow">插件</button></div>'
    + '<div class="smoke_panelEntry"><button class="smoke_panelRow">自动化任务</button></div>'
    + '</nav>'
    + '<div class="regionArea"></div>'
    + '</div></div>'
    + '<div data-pane="conversation"><div data-slot="conversation"><div data-conversation-scroll></div></div></div>'
    // DSH 0.1.5+ frame: the centre column is the AppFrame's `centerCol` and the
    // Conversation arrives as a keyed `main` slot entry. Both slot anchors are
    // `display: contents` by contract, so the Conversation root itself is the
    // grid item the chat track has to place (#19).
    + '<div class="smoke_centerCol">'
    + '<div data-slot="main" style="display: contents">'
    + '<div data-slot="main.conversation" style="display: contents"><div class="smoke_root" data-phase="hero"></div></div>'
    + '</div>'
    + '<div data-other-plugin-entry></div>'
    + '</div>'
    + '</body></html>',
    { pretendToBeVisual: true, url: 'http://localhost/' },
  )
  const jsdomWindow = dom.window
  const jsdomDocument = jsdomWindow.document
  let confirmationCalls = 0
  let nativeNewSessionCalls = 0
  const nativeNewSession = jsdomDocument.querySelector('.newSession')
  nativeNewSession.addEventListener('click', () => { nativeNewSessionCalls += 1 })
  jsdomWindow.confirm = () => {
    confirmationCalls += 1
    return false
  }
  // jsdom has no ResizeObserver; the canvas measures its viewport with one.
  jsdomWindow.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  // Pointer capture is a no-op here; the annotation drag only needs the events.
  jsdomWindow.Element.prototype.setPointerCapture = function setPointerCapture() {}
  jsdomWindow.Element.prototype.releasePointerCapture = function releasePointerCapture() {}
  jsdomWindow.Element.prototype.hasPointerCapture = function hasPointerCapture() { return true }
  // Headless 2D canvas: white backdrop with a red square, nearest-neighbour
  // drawImage (source rect aware, like the real API) and a fixed PNG data URL.
  const paintSample = (data, width, height) => {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4
        const subject = x >= width * 0.3 && x < width * 0.7 && y >= height * 0.3 && y < height * 0.7
        data[offset] = subject ? 220 : 255
        data[offset + 1] = subject ? 40 : 255
        data[offset + 2] = subject ? 60 : 255
        data[offset + 3] = 255
      }
    }
  }
  jsdomWindow.HTMLCanvasElement.prototype.getContext = function getContext(type) {
    // WebGL backgrounds opt out (the real jsdom build has no GL either).
    if (type !== '2d') return null
    const canvas = this
    const ensure = () => {
      const size = Math.max(1, canvas.width * canvas.height * 4)
      if (canvas.__pixels === undefined || canvas.__pixels.length !== size) {
        canvas.__pixels = new Uint8ClampedArray(size)
        if (canvas.__painted === true) paintSample(canvas.__pixels, canvas.width, canvas.height)
      }
      return canvas.__pixels
    }
    const drawImage = (source, ...args) => {
      const dest = ensure()
      const src = source?.__pixels
      if (src === undefined) {
        canvas.__painted = true
        paintSample(dest, canvas.width, canvas.height)
        return
      }
      let sx = 0
      let sy = 0
      let sWidth = source.width
      let sHeight = source.height
      let dx = 0
      let dy = 0
      let dWidth = canvas.width
      let dHeight = canvas.height
      if (args.length === 2) { dx = args[0]; dy = args[1] }
      else if (args.length === 4) { dx = args[0]; dy = args[1]; dWidth = args[2]; dHeight = args[3] }
      else if (args.length === 8) { [sx, sy, sWidth, sHeight, dx, dy, dWidth, dHeight] = args }
      for (let y = 0; y < dHeight; y += 1) {
        const sourceY = Math.min(source.height - 1, sy + Math.floor((y * sHeight) / dHeight))
        for (let x = 0; x < dWidth; x += 1) {
          const sourceX = Math.min(source.width - 1, sx + Math.floor((x * sWidth) / dWidth))
          const from = (sourceY * source.width + sourceX) * 4
          const to = ((dy + y) * canvas.width + dx + x) * 4
          if (to < 0 || to + 3 >= dest.length) continue
          // Source-over compositing: fully transparent source pixels leave the
          // destination untouched (the real canvas does the same).
          const alpha = src[from + 3] / 255
          if (alpha === 0) continue
          for (let channel = 0; channel < 3; channel += 1) {
            dest[to + channel] = Math.round(src[from + channel] * alpha + dest[to + channel] * (1 - alpha))
          }
          dest[to + 3] = Math.round((alpha + (dest[to + 3] / 255) * (1 - alpha)) * 255)
        }
      }
    }
    const fillRect = (x, y, w, h) => {
      const dest = ensure()
      const hex = /^#([0-9a-f]{6})$/i.exec(String(canvas.__fillStyle ?? ''))
      const red = hex === null ? 0 : parseInt(hex[1].slice(0, 2), 16)
      const green = hex === null ? 0 : parseInt(hex[1].slice(2, 4), 16)
      const blue = hex === null ? 0 : parseInt(hex[1].slice(4, 6), 16)
      const erase = canvas.__composite === 'destination-out'
      for (let py = Math.max(0, Math.round(y)); py < Math.min(canvas.height, Math.round(y + h)); py += 1) {
        for (let px = Math.max(0, Math.round(x)); px < Math.min(canvas.width, Math.round(x + w)); px += 1) {
          const offset = (py * canvas.width + px) * 4
          if (erase) { dest[offset] = 0; dest[offset + 1] = 0; dest[offset + 2] = 0; dest[offset + 3] = 0 }
          else { dest[offset] = red; dest[offset + 1] = green; dest[offset + 2] = blue; dest[offset + 3] = 255 }
        }
      }
    }
    return {
      getImageData: () => ({ data: ensure(), width: canvas.width, height: canvas.height }),
      putImageData: image => { ensure().set(image.data) },
      drawImage,
      fillRect,
      save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, arc() {}, fill() {},
      strokeRect() {}, clearRect() {}, fillText() {}, scale() {}, rect() {}, clip() {},
      measureText: () => ({ width: 8 }),
      strokeStyle: '', lineWidth: 1, font: '', textBaseline: '', textAlign: '', lineCap: '', lineJoin: '',
      get fillStyle() { return canvas.__fillStyle ?? '#000000' },
      set fillStyle(value) { canvas.__fillStyle = value },
      get globalCompositeOperation() { return canvas.__composite ?? 'source-over' },
      set globalCompositeOperation(value) { canvas.__composite = value },
    }
  }
  jsdomWindow.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,QUJD'

  // Stateful bridge stub: describe + mutate (same wire shapes as the routes).
  // The redacted view never returns the key; the secrets sidecar tracks it.
  const keyState = { set: false }
  const configState = {
    enabled: true,
    announceToAgent: true,
    channels: [{
      id: 'default',
      preset: '',
      name: 'Default',
      apiUrl: 'https://example.test/v1',
      models: [
        { alias: 'gpt-image-2', id: 'gpt-image-2' },
        { alias: 'gpt-image-2-alt', id: 'gpt-image-2' },
      ],
    }],
    defaultChannelId: 'default',
    defaultModel: 'gpt-image-2-alt',
    promptModel: 'chat-test',
  }
  const channelSecrets = () => [{ path: ['channelSecrets', 'default'], set: keyState.set }]
  const mutateCalls = []
  let rejectNextSettingsMutation = false
  const ecommerceSubmissions = []
  let completeGenerationTasks = false
  const comparisonTaskStates = new Map()
  /** Canvas generation requests submitted from the workspace composer. */
  const canvasTasks = []
  /** Documents the workspace persisted through /canvas/save. */
  const canvasSaves = []
  const canvasImageAsset = {
    assetId: `${'a'.repeat(64)}.png`,
    url: `/api/dsh-imagegen/canvas/asset/${'a'.repeat(64)}.png`,
    mime: 'image/png',
    bytes: 128,
    width: 64,
    height: 64,
    origin: 'upload',
  }
  let canvasUploads = 0
  /** One stored text file, addressed the way the real content-addressed store is. */
  const canvasFileAsset = {
    assetId: `${'c'.repeat(64)}.txt`,
    url: `/api/dsh-imagegen/canvas/asset/${'c'.repeat(64)}.txt`,
    mime: 'text/plain',
    bytes: 48,
    width: 0,
    height: 0,
    origin: 'upload',
    kind: 'file',
    name: 'notes.txt',
    textPreview: '文件预览正文',
  }
  /** One stored PDF, the document type the browser renders itself. */
  const canvasPdfAsset = {
    assetId: `${'d'.repeat(64)}.pdf`,
    url: `/api/dsh-imagegen/canvas/asset/${'d'.repeat(64)}.pdf`,
    mime: 'application/pdf',
    bytes: 1024,
    width: 0,
    height: 0,
    origin: 'upload',
    kind: 'file',
    name: 'paper.pdf',
  }
  /** Preview requests the canvas file nodes issued (assetId + hints). */
  const previewRequests = []
  /** Every fetch path the client issued (debug aid for the canvas tools). */
  const requestPaths = []
  let settingsDescribeResponses = 0
  /** Assets the studio's own upload paths staged (prompt reverse). */
  let uploadedAssets = []
  /** Reverse-prompt requests the studio issued (body without the images' bytes). */
  const reversePromptRequests = []
  let updateInstallMode = 'cli'
  let updateApplyCalls = 0
  const canvasDocument = {
    version: 2,
    id: 'canvas-smoke',
    title: 'Smoke canvas',
    revision: 1,
    viewport: { x: 0, y: 0, k: 1 },
    background: 'dots',
    nodes: [],
    connections: [],
    createdAt: 1,
    updatedAt: 1,
  }
  const fetchStub = async (input, init) => {
    const path = String(input)
    requestPaths.push(path)
    if (path.startsWith('/api/dsh-imagegen/agent-image?')) return { ok: true, blob: async () => new Blob([pngBytes], { type: 'image/png' }) }
    if (path.endsWith('/canvas/skills/list')) return { ok: true, json: async () => ({ ok: true, skills: [], installed: ['image-to-editable-ppt'], agentAvailable: true, registryAvailable: true }) }
    if (path.endsWith('/canvas/skills/library')) return { ok: true, json: async () => ({ ok: true, library: { entries: [] } }) }
    if (path.includes('/canvas/file/upload?')) {
      const name = new URL(path, 'http://localhost').searchParams.get('name')
      const asset = { assetId: `${uploadedAssets.length + 1}.png`, url: `/api/dsh-imagegen/canvas/asset/${uploadedAssets.length + 1}.png`, mime: init.headers['content-type'], name, bytes: 12, width: 12, height: 12, origin: 'upload' }
      uploadedAssets.push(asset)
      return { ok: true, json: async () => ({ ok: true, asset }) }
    }
    if (path.endsWith('/reverse-prompt')) {
      reversePromptRequests.push(JSON.parse(init.body))
      return { ok: true, json: async () => ({ ok: true, prompt: 'a cinematic portrait, 85mm, f/1.8' }) }
    }
    if (path.endsWith('/update/check')) return { ok: true, json: async () => ({ ok: true, update: { currentVersion: '1.7.0', latestVersion: '9.9.9', updateAvailable: true, releaseUrl: 'https://github.com/dickpy/dsh-imagegen/releases', releaseNotes: 'Fixture notes', profile: updateInstallMode === 'cli' ? 'web' : 'desktop', installMode: updateInstallMode } }) }
    if (path.endsWith('/update/apply')) { updateApplyCalls += 1; return { ok: true, json: async () => updateInstallMode === 'host' ? { ok: true, updatedVersion: '9.9.9', restartRequired: true } : ({ ok: false, code: 'update-failed', message: 'profile: web\nERR_PNPM_UNEXPECTED_STORE: test store mismatch' }) } }
    if (path.endsWith('/settings/describe')) {
      return {
        ok: true,
        json: async () => {
          settingsDescribeResponses += 1
          return {
            ok: true,
            value: {
              namespaces: [{
                ns: 'dsh-imagegen',
                value: configState,
                revision: 0,
                secrets: channelSecrets(),
              }],
              writable: true,
            },
          }
        },
      }
    }
    if (path.endsWith('/settings/mutate')) {
      const payload = JSON.parse(init.body)
      mutateCalls.push(payload)
      if (rejectNextSettingsMutation) {
        rejectNextSettingsMutation = false
        return {
          ok: true,
          json: async () => ({ ok: false, code: 'revision-conflict', message: 'settings changed; reload and retry' }),
        }
      }
      for (const op of payload.ops) {
        if (op.path[0] === 'channels' && op.op === 'set') configState.channels = op.value
        if (op.path[0] === 'defaultChannelId' && op.op === 'set') configState.defaultChannelId = op.value
        if (op.path[0] === 'defaultModel') {
          if (op.op === 'set') configState.defaultModel = op.value
          else delete configState.defaultModel
        }
        if (op.path[0] === 'channelSecrets' && op.path[1] === 'default') keyState.set = op.op === 'set'
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          value: {
            ns: 'dsh-imagegen',
            value: configState,
            revision: 1,
            secrets: channelSecrets(),
          },
        }),
      }
    }
    if (path.endsWith('/history/list')) {
      // The comparison models match what the fixture channel configures, so the
      // #68 restore path resolves both of them (a model that is no longer
      // configured would collapse the comparison to a single choice).
      const comparisonHistory = {
        comparisonId: 'client-comparison',
        comparisonModels: ['gpt-image-2', 'gpt-image-2-alt'],
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          entries: [
            { id: 'history-grok', createdAt: 2, mode: 'text', model: 'gpt-image-2-alt', prompt: 'compare prompt', size: '1:1', quality: '4k', detail: '', n: 1, images: [{ url: '/history/grok.png', mime: 'image/png', durationMs: 62345 }], ...comparisonHistory },
            { id: 'history-gpt', createdAt: 1, mode: 'text', model: 'gpt-image-2', prompt: 'compare prompt', size: '1:1', quality: '4k', detail: '', n: 1, images: [{ url: '/history/gpt.png', mime: 'image/png' }], ...comparisonHistory },
            { id: 'hist-ecom-1', createdAt: 4, mode: 'text', model: 'gpt-image-2', prompt: 'product main image', size: '1:1', quality: '2k', detail: '', n: 1, images: [{ url: '/history/ecom1.png', mime: 'image/png' }], workflow: 'ecommerce', projectId: 'project-hist', projectName: '历史保温杯', slotKey: 'main-1', slotLabel: '主图' },
            { id: 'hist-ecom-2', createdAt: 5, mode: 'text', model: 'gpt-image-2', prompt: 'product selling point', size: '1:1', quality: '2k', detail: '', n: 1, images: [{ url: '/history/ecom2.png', mime: 'image/png', durationMs: 125000 }], workflow: 'ecommerce', projectId: 'project-hist', projectName: '历史保温杯', slotKey: 'sp-1', slotLabel: '卖点图' },
          ],
        }),
      }
    }
    if (path.endsWith('/gallery/list')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          entries: [{ id: 'gallery-one', createdAt: 3, mode: 'text', model: 'gpt-image-2', prompt: 'gallery prompt', size: '1:1', quality: '2k', detail: '', n: 1, images: [{ url: '/api/dsh-imagegen/gallery/image/gallery.png', mime: 'image/png', durationMs: 125000 }] }],
        }),
      }
    }
    if (path.endsWith('/canvas/list')) {
      return { ok: true, json: async () => ({ ok: true, projects: [{ id: canvasDocument.id, title: canvasDocument.title, revision: canvasDocument.revision, nodeCount: 0, createdAt: 1, updatedAt: 1 }] }) }
    }
    if (path.endsWith('/canvas/read')) {
      return { ok: true, json: async () => ({ ok: true, document: canvasDocument }) }
    }
    if (path.endsWith('/canvas/save')) {
      const payload = JSON.parse(init.body)
      canvasSaves.push(payload.document)
      return { ok: true, json: async () => ({ ok: true, document: { ...payload.document, revision: payload.document.revision + 1 } }) }
    }
    if (path.endsWith('/canvas/file/preview')) {
      // The real host decodes the asset; the fixture stands in with the decoded
      // shape so the reader can be exercised end to end.
      previewRequests.push(JSON.parse(init.body))
      return {
        ok: true,
        json: async () => ({
          ok: true,
          preview: JSON.parse(init.body).name?.endsWith('.pptx') ? { kind: 'slides', format: 'pptx', slides: [{ title: '文件预览正文', lines: ['第一页可编辑内容'], images: [] }, { title: '第二页', lines: ['第二页可编辑内容'], images: [] }], truncated: false } : { kind: 'text', format: 'txt', text: '文件预览正文\nsecond line\nthird line', truncated: false, lines: 3 },
        }),
      }
    }
    if (path.endsWith('/canvas/asset/upload')) {
      canvasUploads += 1
      const payload = JSON.parse(init.body)
      return {
        ok: true,
        json: async () => ({
          ok: true,
          asset: {
            assetId: `${String(canvasUploads).padStart(64, 'b')}.png`,
            url: `/api/dsh-imagegen/canvas/asset/${String(canvasUploads).padStart(64, 'b')}.png`,
            mime: 'image/png',
            bytes: 64,
            width: payload.width,
            height: payload.height,
            origin: payload.origin ?? 'upload',
          },
        }),
      }
    }
    if (path.endsWith('/canvas/layers')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          plan: {
            layers: [
              { kind: 'background', label: '背景' },
              { kind: 'object', label: '人物', rect: { x: 0.3, y: 0.3, width: 0.4, height: 0.4 } },
              { kind: 'text', label: '标题', rect: { x: 0.1, y: 0.08, width: 0.6, height: 0.12 }, text: '夏日限定', color: '#ffee00' },
            ],
          },
        }),
      }
    }
    if (path.startsWith('/api/dsh-imagegen/canvas/asset/')) {
      return {
        ok: true,
        blob: async () => new jsdomWindow.Blob([pngBytes], { type: 'image/png' }),
      }
    }
    if (path.startsWith('/history/')) {
      return {
        ok: true,
        blob: async () => new jsdomWindow.Blob([pngBytes], { type: 'image/png' }),
      }
    }
    if (path.startsWith('/api/dsh-imagegen/gallery/image/')) {
      return {
        ok: true,
        blob: async () => new jsdomWindow.Blob([pngBytes], { type: 'image/png' }),
      }
    }
    if (path.endsWith('/templates/list')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          sourceId: 'vibeui',
          cases: [{
            id: 1,
            title: 'Template poster',
            prompt: 'A reusable template prompt',
            category: 'Posters & Typography',
            categoryZh: '海报与排版',
            styles: [],
            scenes: [],
            sourceLabel: '@author',
            sourceUrl: '',
            githubUrl: '',
            image: '',
            featured: false,
          }],
          total: 1,
          origin: 'bundled',
          repository: 'example/templates',
          fetchedAt: '2026-08-19T00:00:00.000Z',
        }),
      }
    }
    if (path.endsWith('/templates/favorites/list')) {
      return { ok: true, json: async () => ({ ok: true, favorites: [] }) }
    }
    if (path.endsWith('/templates/sample')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          samples: [{
            sourceId: 'vibeui',
            case: { id: 1, title: 'Template poster', prompt: 'A reusable template prompt', category: 'Posters & Typography', categoryZh: '海报与排版', styles: [], scenes: [], sourceLabel: '@author', sourceUrl: '', githubUrl: '', image: '', featured: false },
          }],
        }),
      }
    }
    if (path.endsWith('/tasks/submit')) {
      const payload = JSON.parse(init.body)
      ecommerceSubmissions.push(payload)
      if (payload.canvas !== undefined) canvasTasks.push(payload)
      // Freeze the id eagerly: the json() closure runs after all concurrent
      // submits pushed, so a lazy template literal would hand every response
      // the same id.
      const task = { id: `ecommerce-task-${ecommerceSubmissions.length}`, request: payload, status: 'queued', createdAt: 1 }
      if ((payload.comparisonModels?.length ?? 0) > 1) comparisonTaskStates.set(task.id, 'queued')
      return { ok: true, json: async () => ({ ok: true, task }) }
    }
    if (path.endsWith('/tasks/get')) {
      const requestedId = JSON.parse(init.body).id
      const match = /^ecommerce-task-(\d+)$/.exec(requestedId)
      const index = match === null ? -1 : Number(match[1]) - 1
      const payload = index < 0 ? undefined : ecommerceSubmissions[index]
      if (payload === undefined) {
        return { ok: true, json: async () => ({ ok: false, code: 'not-found', message: 'task not found' }) }
      }
      const status = comparisonTaskStates.get(requestedId) ?? (completeGenerationTasks || index === 0 ? 'completed' : 'queued')
      return {
        ok: true,
        json: async () => ({
          ok: true,
          task: {
            id: requestedId,
            request: payload,
            status,
            createdAt: 1,
            ...status === 'completed' ? { result: { images: [{ b64: 'cG5nLWRhdGE=', mime: 'image/png', durationMs: (index + 1) * 61000 }] } } : {},
          },
        }),
      }
    }
    if (path.endsWith('/tasks/list')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          tasks: ecommerceSubmissions.map((payload, index) => {
            const request = { ...payload }
            const status = comparisonTaskStates.get(`ecommerce-task-${index + 1}`) ?? (completeGenerationTasks || index === 0 ? 'completed' : 'queued')
            delete request.image
            delete request.images
            return {
              id: `ecommerce-task-${index + 1}`,
              request,
              status,
              createdAt: 1,
              resultAvailable: status === 'completed',
            }
          }),
        }),
      }
    }
    throw new Error(`unexpected fetch: ${path}`)
  }

  // Evaluate the bundle in a jsdom-backed sandbox.
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let handoff
  const copiedImages = []
  let rejectImageCopy = false
  const sandbox = {
    window: jsdomWindow,
    document: jsdomDocument,
    Blob,
    ClipboardItem: class { constructor(data) { this.data = data } },
    navigator: { clipboard: { async write(items) {
      if (rejectImageCopy) throw new Error('clipboard denied')
      copiedImages.push(Buffer.from(await (await items[0].data['image/png']).arrayBuffer()))
    } } },
    MutationObserver: jsdomWindow.MutationObserver,
    ResizeObserver: jsdomWindow.ResizeObserver,
    Event: jsdomWindow.Event,
    CustomEvent: jsdomWindow.CustomEvent,
    HTMLElement: jsdomWindow.HTMLElement,
    FileReader: jsdomWindow.FileReader,
    File: jsdomWindow.File,
    atob: jsdomWindow.atob.bind(jsdomWindow),
    // image-ops decodes asset URLs through `new Image()`; jsdom never loads
    // resources, so the stub resolves onload on the next tick.
    Image: class SmokeImage {
      constructor() { this.naturalWidth = 0; this.naturalHeight = 0 }
      set src(value) {
        this._src = value
        setTimeout(() => {
          this.naturalWidth = 64
          this.naturalHeight = 64
          this.onload?.()
        }, 0)
      }
      get src() { return this._src }
    },
    fetch: fetchStub,
    URL: class extends URL { static createObjectURL() { return 'blob:image-toolview-smoke' } static revokeObjectURL() {} },
    URLSearchParams,
    console,
  }
  // jsdom's window.window is a getter-only property; only plain-object
  // sandboxes need the self-reference.
  if (!('window' in sandbox.window)) sandbox.window.window = sandbox.window
  sandbox.window.__ModuleLoader__ = { load: (h) => { handoff = h } }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(handoff !== undefined)

  const registered = []
  // Locale runtime stub: register/addLanguage/subscribe + a snapshot, mirroring
  // the dsh-client-locale face the plugin bridges into.
  const localeListeners = new Set()
  const ctx = {
    effect(fn) { return fn() },
    on() { return () => {} },
    get(name) {
      if (name === 'connection') return { isLoopback: true }
      return undefined
    },
    locale: {
      register() {},
      addLanguage() { return () => {} },
      getLocale() { return { active: 'zh', locales: [], revision: 0 } },
      subscribe(fn) { localeListeners.add(fn); return () => localeListeners.delete(fn) },
    },
    slots: {
      // The Web UI plugin group slot is already declared.
      inject(key, callback) { const result = callback(); if (result?.[Symbol.iterator]) for (const _dispose of result) {} return () => {} },
      register(options, component) { registered.push({ ...options, component }); return () => {} },
    },
  }
  // react-dom (outer realm) reads the bare `window`/`document` globals at
  // render time (dev-branch event priority, event delegation); expose the
  // jsdom ones for the render.
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = jsdomWindow
  globalThis.document = jsdomDocument
  const react = await import('react')
  const moduleStubs = {
    'react': react,
    'react/jsx-runtime': await import('react/jsx-runtime'),
    'react-dom': await import('react-dom'),
    'react-dom/client': await import('react-dom/client'),
    // Minimal functional stubs for the system primitives (the real GUI loads
    // the genuine platform module from the module table).
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: ({ variant, size, className, children, ...rest }) =>
        react.createElement('button', { type: 'button', className, ...rest }, children),
      Pill: ({ active, className, children, onClick, ...rest }) =>
        react.createElement(onClick ? 'button' : 'span', {
          type: 'button',
          className,
          ...(onClick !== undefined ? { onClick } : {}),
          ...rest,
        }, children),
    },
    // The real runtime module touches `window` at import time and cannot load
    // in a bare Node realm; this minimal store mirrors the snapshot-store
    // contract (mutable-draft update, wholesale set, subscriber fan-out) that
    // the plugin's scope lifecycle depends on.
    '@deepseek-ai/dsh-client-store': {
      createSnapshotStore: (initial) => {
        let snapshot = initial
        const listeners = new Set()
        return {
          getSnapshot: () => snapshot,
          set: (next) => {
            snapshot = next
            for (const fn of [...listeners]) fn()
          },
          update: (mutator) => {
            const draft = { ...snapshot }
            mutator(draft)
            snapshot = draft
            for (const fn of [...listeners]) fn()
          },
          subscribe: (fn) => {
            listeners.add(fn)
            return () => { listeners.delete(fn) }
          },
        }
      },
    },
  }
  const exportsOf = handoff.factory((spec) => {
    const stub = moduleStubs[spec]
    if (stub === undefined) throw new Error(`unexpected require: ${spec}`)
    return stub
  })

  exportsOf.apply(ctx)
  await waitForSelector(jsdomDocument, '[data-dsh-imagegen-history-host] [data-dsh-imagegen-history]')
  assert.equal(jsdomDocument.querySelectorAll('[data-dsh-imagegen-view]').length, 1, 'one client apply owns the studio root')
  // The studio is intentionally loaded without history images until the
  // launcher opens it.
  assert.equal(jsdomDocument.querySelectorAll('[data-dsh-imagegen-history] img').length, 0, 'inactive studio renders no history images')
  assert.equal(
    requestPaths.some(path => path.endsWith('/history/list') || path.endsWith('/gallery/list')),
    false,
    'inactive studio does not request history or gallery data',
  )
  // The launcher is a registered global panel (so every sidebar implementation
  // can render it); its `main` body is the shim that toggles the studio.
  const launcherEntry = registered.find(row => row.name === 'sidebar.panellist' && row.id === 'imagegen')
  assert.ok(launcherEntry !== undefined, 'the launcher registers into sidebar.panellist')
  assert.equal(typeof launcherEntry.component, 'function', 'the launcher provides a real icon component')
  assert.equal(launcherEntry.order, 20, 'the launcher sits after the shipped panels')
  assert.equal(launcherEntry.label(), '生图', 'launcher label localized')
  const launcherPanel = registered.find(row => row.name === 'main' && row.key === 'imagegen')
  assert.ok(launcherPanel !== undefined, 'the launcher registers a main panel shim')
  // Sidebar implementations render the launcher icon directly, outside the slot
  // renderer, so it must work with just `{ size }`.
  const iconHost = jsdomDocument.createElement('div')
  jsdomDocument.body.append(iconHost)
  const iconRoot = moduleStubs['react-dom/client'].createRoot(iconHost)
  iconRoot.render(react.createElement(launcherEntry.component, { size: 16 }))
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.ok(iconHost.querySelector('[data-dsh-imagegen-panel-icon]') !== null, 'the launcher icon renders when a sidebar mounts it directly')
  assert.ok(iconHost.querySelector('svg') !== null, 'the launcher icon carries the images glyph')
  iconRoot.unmount()
  iconHost.remove()
  const toggleHost = jsdomDocument.createElement('div')
  jsdomDocument.body.append(toggleHost)
  const toggleRoot = moduleStubs['react-dom/client'].createRoot(toggleHost)
  let toggleKey = 0
  const toggleStudio = async () => {
    const wasActive = jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active')
    toggleKey += 1
    toggleRoot.render(react.createElement(launcherPanel.component, { key: `toggle-${toggleKey}` }))
    assert.ok(await waitUntil(() => jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active') !== wasActive, 3000), 'launcher toggle ' + toggleKey + ' completed')
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  for (let i = 0; i < 3; i += 1) {
    await toggleStudio()
    await toggleStudio()
  }
  assert.equal(jsdomDocument.querySelectorAll('[data-dsh-imagegen-history-host] > [data-dsh-imagegen-history]').length, 1, 'toggling the studio reuses one history portal')
  // #46: modern Web shells keep the model content textual and forward UI meta.
  const rawImage = { attachment_id: 'issue-46-image', media_type: 'image/png', bytes: pngBytes.length, width: 1, height: 1, name: 'chat-result.png' }
  const toolBlock = { kind: 'tool-result', callId: 'call-image', isError: false, content: [{ type: 'text', text: JSON.stringify({ status: 'completed', message: 'done', images: [rawImage] }) }], meta: { images: [rawImage] } }
  const refsOf = exportsOf.imageRefsOf
  assert.equal(refsOf(toolBlock)[0].attachmentId, rawImage.attachment_id)
  assert.equal(refsOf({ ...toolBlock, meta: undefined }).length, 1, 'existing JSON-only tool results remain visible on replay')
  const directImage = { type: 'image', attachment: refsOf(toolBlock)[0] }
  assert.equal(refsOf({ ...toolBlock, content: [directImage, ...toolBlock.content] }).length, 1, 'content and metadata refs are deduplicated')
  assert.equal(refsOf({ ...toolBlock, isError: true }).length, 0)
  assert.equal(refsOf({ phase: 'start' }).length, 0)
  assert.equal(refsOf({ ...toolBlock, content: [], meta: { images: [{ ...rawImage, width: -1 }, null, {}] } }).length, 0)
  const chatResultHost = jsdomDocument.createElement('div')
  jsdomDocument.body.append(chatResultHost)
  const chatResultRoot = moduleStubs['react-dom/client'].createRoot(chatResultHost)
  for (const toolName of ['generate_image', 'edit_image', 'get_image_generation_task']) {
    const registration = registered.find(row => row.name === 'tool.call.toolview' && row.key === toolName)
    assert.ok(registration?.component, `${toolName} registers its real conversation renderer`)
    // Each iteration remounts by key, so wait for the NEW node: the previous
    // render already satisfies a value-based predicate and would leave the
    // click on a detached button.
    const previousThumbnail = chatResultHost.querySelector('[data-image-preview-trigger]')
    chatResultRoot.render(react.createElement(registration.component, { key: toolName, sessionId: 'issue-46-other', toolName, callId: 'call-image', block: toolBlock }))
    assert.ok(await waitUntil(() => {
      const node = chatResultHost.querySelector('[data-image-preview-trigger]')
      return node !== null && node !== previousThumbnail && node.querySelector('img')?.getAttribute('src') === 'blob:image-toolview-smoke'
    }), `${toolName} displays metadata-only generated images`)
    assert.equal(chatResultHost.querySelectorAll('img').length, 1)
    // #62: the desktop shell denies window.open for blob: URLs, so the result
    // image previews in place; an anchor there would be a silent no-op.
    assert.equal(chatResultHost.querySelector('a'), null, `${toolName} does not wrap the result in a new-window anchor`)
    const thumbnail = chatResultHost.querySelector('button[data-image-preview-trigger]')
    assert.ok(thumbnail, `${toolName} result thumbnail is previewable`)
    thumbnail.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    assert.ok(await waitUntil(() => jsdomDocument.querySelector('[data-image-lightbox]') !== null), `${toolName} opens the in-place preview`)
    const download = jsdomDocument.querySelector('[data-image-download]')
    assert.equal(download?.getAttribute('href'), 'blob:image-toolview-smoke', `${toolName} preview downloads the same object URL`)
    assert.equal(download?.getAttribute('download'), 'chat-result.png', `${toolName} download keeps the attachment name`)
    jsdomDocument.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    assert.ok(await waitUntil(() => jsdomDocument.querySelector('[data-image-lightbox]') === null), `${toolName} closes the preview on Escape`)
  }
  chatResultRoot.unmount()
  chatResultHost.remove()
  // In-app prompts must open Settings through its rendered dialog affordances
  // and select the image-generation section.
  const settingsTrigger = jsdomDocument.createElement('button')
  settingsTrigger.setAttribute('aria-haspopup', 'dialog')
  settingsTrigger.setAttribute('aria-label', '设置')
  const settingsNavButton = jsdomDocument.createElement('button')
  settingsNavButton.textContent = '生图配置'
  let settingsSectionClicks = 0
  settingsNavButton.addEventListener('click', () => { settingsSectionClicks += 1 })
  settingsTrigger.addEventListener('click', () => {
    const dialog = jsdomDocument.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const nav = jsdomDocument.createElement('nav')
    nav.append(settingsNavButton)
    dialog.append(nav)
    jsdomDocument.body.append(dialog)
  })
  jsdomDocument.body.append(settingsTrigger)
  jsdomWindow.dispatchEvent(new jsdomWindow.CustomEvent('dsh-imagegen:open-config'))
  assert.ok(await waitUntil(() => settingsSectionClicks === 1), 'in-app configure prompts select the settings.section entry')
  jsdomDocument.querySelector('[role="dialog"]')?.remove()
  settingsTrigger.remove()
  // Wait for the bridge fetch + scope settle + sidebar surfaces, then open the
  // studio the way the launcher does.
  await waitForSelector(jsdomDocument, '[data-dsh-imagegen-history-host] [data-dsh-imagegen-history]')
  await toggleStudio()
  await waitForSelectorCount(jsdomDocument, '[data-comparison]', 1)

  try {
    // Regression: the scope must settle (a scope that never loads leaves the
    // UI unmounted forever), and the launcher must be a registered panel rather
    // than a row injected into one sidebar implementation.
    assert.ok(registered.some(row => row.name === 'sidebar.panellist' && row.id === 'imagegen'), 'the launcher joined the global panel list')
    assert.equal(jsdomDocument.querySelector('[data-dsh-imagegen-panel-entry]'), null, 'no row is injected into the shell DOM')
    const view = jsdomDocument.querySelector('[data-dsh-imagegen-view]')
    assert.ok(view !== null, 'studio view container was mounted')
    assert.ok(view.isConnected, 'view container attached to the center column')
    assert.ok(jsdomDocument.querySelector('[data-dsh-imagegen-chat-resizer]') !== null, 'chat resizer was mounted')
    assert.ok(jsdomDocument.querySelector('[data-dsh-imagegen-history-host] [data-dsh-imagegen-history]') !== null, 'history moved into the sidebar region')
    assert.equal(view.querySelector('[data-dsh-imagegen-history]'), null, 'studio no longer owns the history column')
    assert.ok(jsdomDocument.querySelector('[data-history-new]') !== null, 'new creation button rendered')
    assert.ok(jsdomDocument.querySelector('[data-history-open-folder]') !== null, 'history folder button rendered')
    assert.ok(jsdomDocument.querySelector('[data-history-stats]') !== null, 'history stats button rendered')
    assert.equal(jsdomDocument.querySelector('[data-history-clear]'), null, 'history clear button removed')
    const historyHeaderActions = [...jsdomDocument.querySelectorAll('[data-history-new], [data-history-open-folder], [data-history-stats]')]
    assert.deepEqual(historyHeaderActions.map(button => button.getAttribute('data-history-new') !== null ? 'new' : button.getAttribute('data-history-open-folder') !== null ? 'folder' : 'stats'), ['new', 'folder', 'stats'], 'header order is new / folder / stats')
    const historyActionsToggle = jsdomDocument.querySelector('[data-history-actions-toggle]')
    assert.ok(historyActionsToggle !== null, 'history row exposes one overflow actions button')
    historyActionsToggle.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(jsdomDocument.querySelector('[data-history-add-conversation]') !== null, 'overflow menu includes add-to-conversation')
    assert.ok(jsdomDocument.querySelector('[data-history-add-gallery]') !== null, 'overflow menu includes add-to-gallery')
    assert.ok(jsdomDocument.querySelector('[data-history-add-canvas]') !== null, 'overflow menu includes add-to-canvas')
    const historyDelete = jsdomDocument.querySelector('[data-history-delete]')
    assert.ok(historyDelete !== null, 'history delete button rendered')
    historyDelete.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(confirmationCalls, 1, 'history delete asks for confirmation')
    // The panel header rendered.
    assert.ok(jsdomDocument.querySelector('[data-dsh-imagegen-view] h2') !== null, 'panel header rendered')
    const connectionStatus = jsdomDocument.querySelector('[data-dsh-imagegen-view] [data-connected]')
    assert.equal(connectionStatus?.getAttribute('data-connected'), 'false', 'missing key is shown as disconnected')
    assert.equal(jsdomDocument.querySelectorAll('[data-comparison]').length, 1, 'comparison history rows collapse into one item')
    assert.ok(jsdomDocument.querySelector('[data-comparison]')?.textContent?.includes('gpt-image-2'), 'comparison history shows its models')

    // Issue #19 regression: DSH 0.1.5+ seats the Conversation in the keyed
    // `main` slot instead of a `conversation` slot, whose anchors are
    // layout-neutral. The studio takeover must keep that slot (hiding it leaves
    // the chat pane blank) and must place the Conversation root inside the chat
    // track. jsdom's cascade cannot evaluate this selector shape (an
    // attribute-valued ancestor with a child combinator) and does not apply
    // `!important` sheet rules over inline styles, so the takeover is asserted
    // through selector matching and the placement through the shipped sheet's
    // own declarations.
    assert.ok(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), 'the image row opened the studio')
    const historyFilter = jsdomDocument.querySelector('button[data-dsh-select][aria-label="模型筛选"]')
    assert.ok(historyFilter !== null, 'history uses the shared rounded selector')
    historyFilter.click()
    await waitForSelector(jsdomDocument, '[data-dsh-select-menu]')
    const historyFilterMenu = jsdomDocument.querySelector('[data-dsh-select-menu]')
    assert.equal(historyFilterMenu.parentElement, jsdomDocument.body, 'the menu escapes sidebar clipping')
    assert.equal(jsdomWindow.getComputedStyle(historyFilterMenu).borderRadius, '12px', 'filters use the same rounded menu as channel selection')
    historyFilterMenu.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(historyFilterMenu.getAttribute('aria-activedescendant'), historyFilterMenu.querySelector('[role="option"]:last-child').id, 'End moves keyboard focus to the last option')
    historyFilterMenu.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.querySelector('[data-dsh-select-menu]'), null, 'Escape closes the menu')
    assert.equal(jsdomDocument.activeElement, historyFilter, 'closing the menu restores keyboard focus')
    assert.ok(historyFilter.textContent.includes('全部模型'), 'canceling preserves the current filter')
    const chatToggle = view.querySelector('button[data-open]')
    assert.ok(chatToggle !== null, 'chat toggle rendered in the panel header')
    chatToggle.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-chat-collapsed'), false, 'the chat toggle opens the chat track')
    const centreCol = jsdomDocument.querySelector('.smoke_centerCol')
    const mainSlot = centreCol.querySelector('[data-slot="main"]')
    const conversationRoot = centreCol.querySelector('[data-slot="main.conversation"] > [data-phase]')
    assert.ok(mainSlot !== null && conversationRoot !== null, 'the 0.1.5+ conversation fixture stays mounted')
    const takeoverSelector = "html[data-dsh-imagegen-active]:not([data-dsh-taskboard-active]):not([data-dsh-ssh-active]) [class*='centerCol'] > :not([data-dsh-imagegen-view]):not([data-slot='conversation']):not([data-slot='main']):not([data-dsh-imagegen-chat-resizer])"
    assert.equal(mainSlot.matches(takeoverSelector), false, 'the keyed main slot survives the studio takeover')
    assert.equal(centreCol.querySelector('[data-other-plugin-entry]').matches(takeoverSelector), true, 'unrelated center-column entries are still hidden')
    // #38: a shell global panel (the plugin market page) registers into the SAME
    // keyed `main` slot as the Conversation. The direct-child rule above let the
    // anchor through and therefore left that page rendering inside it, so the
    // studio ended up sharing the column with a live panel. Assert on computed
    // style, not selector matching: only the cascade proves the page is gone.
    const shellPanelSelector = "html[data-dsh-imagegen-active]:not([data-dsh-taskboard-active]):not([data-dsh-ssh-active]) [data-slot='main'] > :not([data-dsh-imagegen-view]):not([data-phase]):not([data-slot='main.conversation'])"
    const shellPanel = jsdomDocument.createElement('div')
    shellPanel.setAttribute('data-shell-panel', 'plugins')
    shellPanel.textContent = 'plugin market page'
    mainSlot.append(shellPanel)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(
      jsdomWindow.getComputedStyle(shellPanel).display,
      'none',
      'a shell panel rendered into the keyed main slot yields the column to the studio (#38)',
    )
    assert.equal(shellPanel.matches(shellPanelSelector), true, 'the shell-panel rule reaches entries nested inside the main anchor')
    assert.notEqual(
      jsdomWindow.getComputedStyle(conversationRoot).display,
      'none',
      'replacing the main entry never hides the conversation fixture itself',
    )
    shellPanel.remove()
    await new Promise(resolve => setTimeout(resolve, 20))
    const collapseSelector = "html[data-dsh-imagegen-chat-collapsed][data-dsh-imagegen-active]:not([data-dsh-taskboard-active]):not([data-dsh-ssh-active]) [data-slot='main.conversation'] > [data-phase]"
    assert.equal(conversationRoot.matches(collapseSelector), false, 'the open chat track keeps the conversation root')
    // The shipped sheet carries the chat-track placement and the stretch; the
    // minifier may fold the placement into the `grid-area` shorthand.
    const chatTrackDeclarations = [...jsdomDocument.styleSheets]
      .flatMap(sheet => [...sheet.cssRules])
      .filter(rule => typeof rule.selectorText === 'string' && rule.selectorText.includes('main\\.conversation') && rule.selectorText.includes('[data-phase]'))
      .map(rule => rule.style.cssText)
      .join(' ; ')
    assert.match(chatTrackDeclarations, /grid-area:\s*1\s*\/\s*3|grid-column:\s*3/, 'the conversation root is placed in the chat track')
    assert.match(chatTrackDeclarations, /width:\s*100%/, 'the conversation root stretches over the chat track')
    assert.match(chatTrackDeclarations, /max-width:\s*none/)
    assert.match(chatTrackDeclarations, /display:\s*none/, 'the collapsed chat track still hides the conversation root')
    chatToggle.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-chat-collapsed'), 'the chat toggle collapses the track again')
    assert.equal(conversationRoot.matches(collapseSelector), true, 'the collapsed chat track drops the conversation root')
    await toggleStudio()
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), false, 'the studio closes again')
    assert.equal(nativeNewSessionCalls, 0, 'closing the studio never starts a new session')

    // The native action must both create a session and close the studio, even
    // when the shell exposes no recognizable newSession CSS class.
    await toggleStudio()
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), true)
    nativeNewSession.className = ''
    nativeNewSession.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(nativeNewSessionCalls, 1, 'the native New Session handler still runs exactly once')
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), false, 'the native action returns from the studio to the conversation')
    nativeNewSession.className = 'newSession'

    // Leaving the studio has to be possible from the studio itself: the header
    // carries a return control, and any sidebar navigation click hands the
    // column back (row classes are not a contract — skins restyle them).
    await toggleStudio()
    assert.ok(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), 'the launcher opens the studio')
    const exitButton = jsdomDocument.querySelector('[data-imagegen-exit]')
    assert.ok(exitButton !== null, 'the studio header carries a return-to-conversation control')
    exitButton.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), false, 'the header control returns to the conversation')

    await toggleStudio()
    const sidebarColumn = jsdomDocument.querySelector('[data-pane="sidebar"]')
    const workspaceButton = jsdomDocument.createElement('button')
    workspaceButton.type = 'button'
    workspaceButton.textContent = '工作区'
    sidebarColumn.append(workspaceButton)
    workspaceButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), false, 'a sidebar navigation click returns to the conversation')
    workspaceButton.remove()

    await toggleStudio()
    const historySurface = jsdomDocument.querySelector('[data-dsh-imagegen-history]')
    assert.ok(historySurface !== null, 'the history surface is mounted')
    historySurface.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), true, 'clicking inside the history surface keeps the studio')

    const launcherRow = jsdomDocument.createElement('button')
    launcherRow.type = 'button'
    launcherRow.innerHTML = '<span data-dsh-imagegen-panel-icon></span>'
    sidebarColumn.append(launcherRow)
    launcherRow.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), true, 'the launcher row is a toggle, not navigation')
    launcherRow.remove()
    await toggleStudio()
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), false, 'the launcher closes the studio again')

    // A skin's home control asks for the conversation through the activation
    // event (the studio is not a `main` panel, so selectPanel(null) is a no-op).
    await toggleStudio()
    jsdomDocument.dispatchEvent(new jsdomWindow.CustomEvent('dsh-panel-activate', { detail: null }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active'), false, 'a conversation activation returns to the conversation')
    // Reactivate before interacting with the studio. Hidden panels pause polling.
    await toggleStudio()

    const updateTrigger = [...view.querySelectorAll('button')].find(button => button.textContent?.includes('更新 v9.9.9'))
    assert.ok(updateTrigger, 'new release opens the update popover')
    updateTrigger.click()
    await new Promise(resolve => setTimeout(resolve, 30))
    ;[...view.querySelectorAll('button')].find(button => button.textContent === '在线更新').click()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.ok(view.textContent.includes('ERR_PNPM_UNEXPECTED_STORE'), 'update UI preserves the actual failure reason')
    assert.equal(updateApplyCalls, 1)
    updateInstallMode = 'host-managed'
    jsdomDocument.dispatchEvent(new dom.window.Event('visibilitychange'))
    await new Promise(resolve => setTimeout(resolve, 50))
    const managedUpdate = [...view.querySelectorAll('button')].find(button => button.textContent === '宿主缺少安装接口')
    assert.ok(managedUpdate?.disabled, 'desktop does not offer the impossible CLI install')
    assert.ok(view.textContent.includes('当前 DSH 桌面宿主未提供插件安装接口'), 'desktop explains the update procedure')
    managedUpdate.click()
    assert.equal(updateApplyCalls, 1, 'managed mode never sends an apply request')
    updateInstallMode = 'host'
    jsdomDocument.dispatchEvent(new dom.window.Event('visibilitychange'))
    await new Promise(resolve => setTimeout(resolve, 50))
    const nativeUpdate = [...view.querySelectorAll('button')].find(button => button.textContent === '在线更新')
    assert.ok(nativeUpdate && !nativeUpdate.disabled, 'native host capability restores the desktop update button')
    nativeUpdate.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(updateApplyCalls, 2)
    assert.ok(view.textContent.includes('已更新到 9.9.9'), 'native install success is shown with restart instructions')
    view.querySelector('[aria-label="关闭"][title="关闭"]')?.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(view.querySelector('[role="dialog"][aria-label="发现新版本"]'), null, 'update popover closes before other dialog regressions')

    // Gallery keeps the sidebar history visible, and selecting one history
    // group returns the center workspace to text-to-image.
    const tablistButtons = [...view.querySelectorAll('[role="tablist"] button')]
    assert.equal(tablistButtons.length, 7, 'top nav has five entries and the normal workspace shows two generation modes')
    const ecommerceSwitch = tablistButtons.find(button => button.textContent?.includes('电商模式'))
    assert.ok(ecommerceSwitch !== undefined, 'ecommerce top-nav entry is present')
    const normalSwitch = tablistButtons.find(button => button.textContent?.includes('普通生图'))
    assert.ok(normalSwitch !== undefined, 'normal top-nav entry is present')
    const canvasSwitch = tablistButtons.find(button => button.textContent?.includes('无限画布'))
    assert.ok(canvasSwitch !== undefined, 'infinite canvas top-nav entry is present')
    ecommerceSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    const ecommerceWorkspace = view.querySelector('[data-ecommerce-workspace]')
    assert.ok(ecommerceWorkspace !== null, 'ecommerce workspace is rendered')
    assert.equal(jsdomWindow.getComputedStyle(ecommerceWorkspace).fontSize, '12px', 'ecommerce UI inherits the compact panel type scale')
    assert.equal(view.querySelectorAll('[role="tablist"] button').length, 5, 'generation sub-modes hide in the ecommerce workspace')
    assert.equal([...view.querySelectorAll('textarea')].some(textarea => (textarea.getAttribute('placeholder') ?? '').includes('描述你想要的画面')), false, 'normal prompt card is hidden in ecommerce workspace')
    const ecommerceName = view.querySelector('input[placeholder="商品名称（必填）"]')
    assert.ok(ecommerceName !== null, 'ecommerce product form is rendered')
    // Fill the product name through the native value setter (React 18 +
    // jsdom), then open the local plan preview: this must not call the host.
    const nativeInputSetter = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLInputElement.prototype, 'value').set
    const nativeTextAreaSetter = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLTextAreaElement.prototype, 'value').set
    nativeInputSetter.call(ecommerceName, '测试保温杯')
    ecommerceName.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(view.querySelectorAll('input[placeholder="项目名称（可选）"]').length, 0, 'project name input was removed')
    const ecommerceLanguage = view.querySelector('button[data-dsh-select][aria-label="文案语言"]')
    assert.ok(ecommerceLanguage !== null, 'ecommerce copy language selector is rendered')
    ecommerceLanguage.click()
    await waitForSelector(jsdomDocument, '[data-dsh-select-menu]')
    const customLanguageOption = [...jsdomDocument.querySelectorAll('[data-dsh-select-menu] [role="option"]')].find(option => option.textContent === '自定义…')
    assert.ok(customLanguageOption !== undefined, 'the rounded language menu offers custom languages')
    customLanguageOption.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    const customLanguage = view.querySelector('input[placeholder*="语言名称"]')
    assert.ok(customLanguage !== null, 'custom language input is rendered')
    nativeInputSetter.call(customLanguage, 'Русский')
    customLanguage.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    // Upload one product asset through the multi-file input and mark the
    // scene slot as reference-free: the confirm flow must resolve each slot's
    // reference role into an edit or text request accordingly.
    const ecommerceUploadInput = view.querySelector('input[type="file"][multiple]')
    assert.ok(ecommerceUploadInput !== null, 'ecommerce multi-upload input is rendered')
    const assetFile = new jsdomWindow.File(['cup'], 'cup.png', { type: 'image/png' })
    Object.defineProperty(ecommerceUploadInput, 'files', { value: { 0: assetFile, length: 1 }, configurable: true })
    ecommerceUploadInput.dispatchEvent(new jsdomWindow.Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(view.querySelector('[data-ecommerce-asset]') !== null, 'uploaded product asset renders as a chip')
    const refToggle = [...view.querySelectorAll('button')].find(button => button.textContent?.includes('参考图设置'))
    assert.ok(refToggle !== undefined, 'reference-role settings toggle is rendered')
    refToggle.click()
    await new Promise(resolve => setTimeout(resolve, 30))
    const refSelects = [...view.querySelectorAll('button[data-ecommerce-ref-select]')]
    assert.equal(refSelects.length, 4, 'every enabled slot exposes a reference-role selector')
    refSelects[2].click()
    await waitForSelector(jsdomDocument, '[data-dsh-select-menu]')
    const noReferenceOption = [...jsdomDocument.querySelectorAll('[data-dsh-select-menu] [role="option"]')].find(option => option.textContent === '不使用参考图')
    assert.ok(noReferenceOption !== undefined, 'the rounded reference menu offers reference-free generation')
    noReferenceOption.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    const productInfo = view.querySelector('[data-ecommerce-workspace] textarea')
    nativeTextAreaSetter.call(productInfo, '保留商品瓶身和品牌标识')
    productInfo.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 25))
    view.querySelector('[data-template-library-trigger]').click()
    await waitForSelector(jsdomDocument, '[data-template-drawer]')
    await new Promise(resolve => setTimeout(resolve, 50))
    const productDrawer = jsdomDocument.querySelector('[data-template-drawer]')
    ;[...productDrawer.querySelectorAll('button')].find(button => button.textContent?.includes('Template poster')).click()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal([...productDrawer.querySelectorAll('button')].some(button => button.textContent?.includes('替换当前提示词')), false, 'ecommerce never replaces product requirements')
    ;[...productDrawer.querySelectorAll('button')].find(button => button.textContent?.includes('添加到风格要求')).click()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(view.querySelector('input[placeholder="商品名称（必填）"]').value, '测试保温杯', 'template retains product name')
    assert.equal(view.querySelector('[data-ecommerce-workspace] textarea').value, '保留商品瓶身和品牌标识\n\nA reusable template prompt', 'ecommerce template appends to product information')
    assert.ok(view.querySelector('[data-ecommerce-asset]'), 'template retains uploaded product reference')
    assert.equal(view.querySelectorAll('button[data-ecommerce-ref-select]').length, 4, 'template retains slot reference settings')
    const previewSet = [...view.querySelectorAll('button')].find(button => button.textContent?.includes('生成套图预览'))
    assert.ok(previewSet !== undefined, 'ecommerce preview action is rendered')
    previewSet.click()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.ok(view.textContent?.includes('预计生成'), 'ecommerce plan preview is shown')
    const ecommercePreviewTextareas = [...view.querySelectorAll('[data-ecommerce-preview] textarea')]
    assert.equal(ecommercePreviewTextareas.length, 6, 'every planned ecommerce image gets a preview prompt')
    assert.equal(new Set(ecommercePreviewTextareas.map(textarea => textarea.value)).size, 6, 'multi-image slots receive distinct automatic prompts')
    const polishButtons = [...view.querySelectorAll('[data-ecommerce-preview] button')].filter(button => button.textContent?.includes('AI 润色'))
    assert.equal(polishButtons.length, 6, 'every ecommerce preview prompt exposes AI polish')
    assert.equal(ecommerceSubmissions.length, 0, 'plan preview must not submit generation tasks')
    // Back to the normal workspace via the top nav: gallery works as before.
    normalSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(view.querySelectorAll('[role="tablist"] button').length, 7, 'generation sub-modes return in the normal workspace')
    const galleryPill = [...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent?.includes('素材库'))
    assert.ok(galleryPill !== undefined, '素材库入口存在')
    galleryPill.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    await waitForSelector(view, '[data-gallery-add-conversation]')
    assert.equal(view.querySelector('textarea[placeholder*="描述你想要的画面"]'), null, 'gallery hides normal generation prompt')
    assert.equal(view.querySelector('button[class*="generateButton"]'), null, 'gallery hides normal generation button')
    assert.equal(view.textContent?.includes('灵感案例'), false, 'gallery hides inspiration examples')
    assert.ok(view.querySelector('[data-gallery="true"]') !== null, 'gallery workspace is isolated')
    assert.equal(view.querySelector('button[class*="gallerySort"]').getAttribute('data-variant'), 'toolbar', 'gallery sorting uses a compact toolbar select, not a full-width form field')
    assert.ok(jsdomDocument.querySelector('[data-dsh-imagegen-history-host] [data-dsh-imagegen-history]') !== null, 'history remains visible in gallery mode')
    assert.equal(view.querySelectorAll('[data-gallery="true"]').length, 2, 'gallery mode is active')
    assert.ok(view.querySelector('[data-gallery="true"] [data-gallery-add-conversation]') !== null, 'gallery entries expose add-to-conversation action')
    assert.equal(view.querySelector('[data-gallery="true"] [data-generation-duration]')?.textContent, '耗时 2分5秒', '#66: gallery retains the saved duration')
    const galleryHistoryMain = jsdomDocument.querySelector('[data-dsh-imagegen-history-host] [data-dsh-imagegen-history-main]')
    assert.ok(galleryHistoryMain !== null, 'gallery mode exposes clickable history')
    galleryHistoryMain.click()
    await waitForSelector(view, '[data-count]')
    assert.equal(view.querySelectorAll('[data-gallery="true"]').length, 0, 'history click returns to text-to-image')
    assert.ok(view.querySelector('textarea[placeholder*="描述你想要的画面"]') !== null, 'normal prompt returns after gallery')
    assert.ok(view.querySelector('[class*="generateButton"]') !== null, 'normal generate button returns after gallery')
    assert.ok(view.querySelectorAll('[data-count]').length > 0, 'history result is visible before starting a new creation')
    assert.equal(view.querySelectorAll('[data-result-preview-grid] [data-generation-duration]').length, 1, '#66: legacy comparison images have no invented time')
    assert.equal(view.querySelector('[data-result-preview-grid] [data-generation-duration]')?.textContent, '耗时 1分2秒', '#66: history hydration preserves duration')
    jsdomDocument.querySelector('[data-history-new]')?.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(view.querySelectorAll('[data-count]').length, 0, 'new creation clears the image preview')
    assert.equal(view.querySelectorAll('[data-gallery="true"]').length, 0, 'new creation returns to text-to-image')

    const galleryTab = [...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent?.includes('素材库'))
    assert.ok(galleryTab !== undefined, '素材库入口仍存在')
    galleryTab.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(view.querySelector('[data-gallery-clear]') !== null, 'gallery clear button rendered')
    view.querySelector('[data-gallery-clear]')?.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(confirmationCalls, 2, 'gallery clear asks for confirmation')
    // The configuration entry registers exactly one Settings navigation section.
    const sectionRegistrations = registered.filter(item => item.name === 'settings.section')
    assert.equal(sectionRegistrations.length, 1)
    const sectionRegistration = sectionRegistrations[0]
    assert.equal(sectionRegistration?.id, 'dsh-imagegen')
    assert.equal(sectionRegistration?.order, 16)
    assert.equal(typeof sectionRegistration?.label, 'function')
    assert.equal(sectionRegistration?.label(), '生图配置')
    assert.equal(typeof sectionRegistration?.inject, 'function')
    assert.equal(registered.filter(item => item.name === 'main').length, 1, 'the launcher owns exactly one main key')
    assert.equal(registered.filter(item => item.name === 'sidebar.panellist').length, 1, 'the launcher is exactly one panel-list entry')

    // The asset library must not inherit the normal generation inspiration wall.
    assert.equal(jsdomDocument.querySelector('[aria-label="灵感案例"]'), null, 'asset library hides inspiration wall')
    normalSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    // Inspiration wall belongs to the empty normal-generation canvas only.
    const inspirationWall = jsdomDocument.querySelector('[aria-label="灵感案例"]')
    assert.ok(inspirationWall !== null, 'inspiration wall rendered on the empty canvas')
    const shuffleButton = [...inspirationWall.querySelectorAll('button')]
      .find(button => button.textContent?.includes('随机'))
    assert.ok(shuffleButton !== undefined, 'inspiration shuffle action rendered')
    const inspirationTile = [...inspirationWall.querySelectorAll('button')]
      .find(button => button.textContent?.includes('Template poster'))
    assert.ok(inspirationTile !== undefined, 'inspiration tile rendered')
    inspirationTile.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(jsdomDocument.querySelector('textarea')?.value, 'A reusable template prompt', 'inspiration tile filled the prompt')

    // Template-library regression: choose a card, use its prompt, and verify
    // the text editor receives it while the modal closes.
    const templateTrigger = [...jsdomDocument.querySelectorAll('button')]
      .find(button => button.hasAttribute('data-template-library-trigger'))
    assert.ok(templateTrigger !== undefined, 'template library trigger rendered')
    templateTrigger.click()
    await new Promise(resolve => setTimeout(resolve, 100))
    const libraryModal = jsdomDocument.querySelector('[role="dialog"][aria-label="提示词模板库"]')
    assert.ok(libraryModal !== null, 'template modal rendered')
    const templateCard = [...libraryModal.querySelectorAll('button')]
      .find(button => button.textContent?.includes('Template poster'))
    assert.ok(templateCard !== undefined, 'template card rendered')
    templateCard.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    const useTemplate = [...libraryModal.querySelectorAll('button')]
      .find(button => button.textContent?.includes('替换当前提示词'))
    assert.ok(useTemplate !== undefined, 'use-template action rendered')
    useTemplate.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(jsdomDocument.querySelector('textarea')?.value, 'A reusable template prompt')
    assert.equal(jsdomDocument.querySelector('[role="dialog"][aria-label="提示词模板库"]'), null, 'template modal closed after use')

    // The drawer remembers use, searches every source and appends without loss.
    templateTrigger.click()
    await new Promise(resolve => setTimeout(resolve, 80))
    const drawer = jsdomDocument.querySelector('[data-template-drawer]')
    assert.equal(drawer.querySelector('section').style.width, '75%', 'wide drawer defaults to 75%')
    const drawerButton = label => [...drawer.querySelectorAll('button')].find(button => button.textContent?.includes(label))
    drawerButton('最近使用').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(drawerButton('Template poster'), 'applied template appears in recents')
    drawerButton('全部模板').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    const scope = drawer.querySelector('select[aria-label="搜索范围"]')
    scope.value = 'all'
    scope.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(drawer.querySelectorAll('[role="tablist"]')[0].children.length, 5, 'all five template libraries retained')
    assert.equal(drawer.querySelectorAll('[role="tablist"]')[0].querySelector('[aria-selected="true"]'), null, 'cross-library scope does not mislabel active source')
    const fullscreen = drawer.querySelector('[aria-label="铺满工作区"]')
    fullscreen.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(drawer.querySelector('section').style.width, '100%', 'fullscreen fills the workspace')
    drawer.querySelector('[aria-label="恢复宽度"]').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    drawerButton('Template poster').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    drawerButton('追加到提示词').click()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(jsdomDocument.querySelector('textarea')?.value, 'A reusable template prompt\n\nA reusable template prompt', 'append preserves existing prompt')
    templateTrigger.click()
    await new Promise(resolve => setTimeout(resolve, 40))
    jsdomWindow.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(jsdomDocument.querySelector('[data-template-drawer]'), null, 'Escape closes drawer')


    const editMode = [...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent === '图生图')
    editMode.click()
    await new Promise(resolve => setTimeout(resolve, 40))
    let editUpload = view.querySelector('[data-edit-references] input[type="file"]')
    Object.defineProperty(editUpload, 'files', { value: { 0: new dom.window.File(['ref'], 'retained-reference.png', { type: 'image/png' }), length: 1 }, configurable: true })
    editUpload.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(view.querySelector('img[alt="retained-reference.png"]'), 'edit reference loaded')
    view.querySelector('[data-template-library-trigger]').click()
    await new Promise(resolve => setTimeout(resolve, 60))
    const editDrawer = jsdomDocument.querySelector('[data-template-drawer]')
    ;[...editDrawer.querySelectorAll('button')].find(button => button.textContent?.includes('Template poster')).click()
    await new Promise(resolve => setTimeout(resolve, 25))
    ;[...editDrawer.querySelectorAll('button')].find(button => button.textContent?.includes('替换当前提示词')).click()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.ok(view.querySelector('img[alt="retained-reference.png"]'), 'template retains edit mode and reference image')
    assert.equal(view.querySelector('textarea').value, 'A reusable template prompt', 'edit prompt receives template')
    assert.equal(editUpload.multiple, true, 'edit picker supports multiple files')
    editUpload = view.querySelector('[data-edit-references] input[type="file"]')
    const extraRefs = [new dom.window.File(['second'], 'second.png', { type: 'image/png' }), new dom.window.File(['third'], 'third.png', { type: 'image/png' })]
    Object.defineProperty(editUpload, 'files', { value: extraRefs, configurable: true })
    editUpload.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.ok(await waitUntil(() => view.querySelectorAll('[data-edit-reference] img').length === 3), 'reference uploads finish')
    assert.deepEqual([...view.querySelectorAll('[data-edit-reference] img')].map(image => image.alt), ['retained-reference.png', 'second.png', 'third.png'], 'multiple selections append in input order')
    view.querySelector('[data-edit-reference] button').click()
    await waitForSelector(jsdomDocument, '[data-edit-reference-preview]')
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(jsdomDocument.querySelector('[data-edit-reference-preview]'), null, 'reference preview closes with Escape')
    view.querySelector('[aria-label="删除图2：second.png"]').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual([...view.querySelectorAll('[data-edit-reference] img')].map(image => image.alt), ['retained-reference.png', 'third.png'], 'deleting one reference retains the others')

    normalSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 25))

    // --- save-flow regression: a secret field's save must report success ---
    // The redacted wire view never returns the key, so the form judges the
    // write by the secrets sidecar; a save that landed must not show failure
    // (this exact bug surfaced as "保存失败" while values were actually stored).
    const face = sectionRegistration.inject()
    const initialSettings = face.hooks.imageGenSettingsCard.getSnapshot()
    assert.equal(initialSettings.channels.defaultModel, 'gpt-image-2-alt', 'settings select shows the configured default model')
    assert.equal(initialSettings.channels.channels[0].apiUrlFull, false, 'existing channels default to base-URL mode')
    // #56: the Seedream watermark opt-out has to survive the settings round trip.
    assert.notEqual(initialSettings.channels.channels[0].watermark, false, 'existing channels keep the Seedream watermark on')
    assert.notEqual(initialSettings.channels.channels[0].promptExtend, false, 'existing channels keep upstream prompt expansion on')
    face.channels.setChannels(initialSettings.channels.channels.map(channel => ({ ...channel, watermark: false, promptExtend: false })))
    await face.channels.commit()
    assert.ok(
      mutateCalls.some(m => m.ops.some(o => o.path[0] === 'channels' && o.op === 'set' && o.value[0]?.watermark === false)),
      'watermark opt-out reaches the channel settings document (#56)',
    )
    assert.ok(mutateCalls.some(m => m.ops.some(o => o.path[0] === 'channels' && o.op === 'set' && o.value[0]?.promptExtend === false)), 'prompt expansion opt-out survives the settings round trip (#73)')
    face.channels.setChannels(initialSettings.channels.channels.map(channel => ({ ...channel, apiUrlFull: true })))
    await face.channels.commit()
    assert.ok(
      mutateCalls.some(m => m.ops.some(o => o.path[0] === 'channels' && o.op === 'set' && o.value[0]?.apiUrlFull === true)),
      'exact URL mode reaches the channel settings document (#26)',
    )
    face.channels.setChannels(initialSettings.channels.channels.map(channel => ({ ...channel, apiUrlFull: false })))
    await face.channels.commit()
    face.channels.setDefaultModel('gpt-image-2')
    await face.channels.commit()
    assert.ok(
      mutateCalls.some(m => m.ops.some(o => o.path[0] === 'defaultModel' && o.op === 'set' && o.value === 'gpt-image-2')),
      'default model write reaches the host bridge',
    )
    face.channels.setChannelKey('default', 'sk-new')
    await face.channels.commit()
    await new Promise(resolve => setTimeout(resolve, 100))
    const afterSave = face.hooks.imageGenSettingsCard.getSnapshot()
    assert.equal(afterSave.failed, false, 'save must not report failure for a secret write')
    assert.equal(afterSave.dirty, false, `staged drafts cleared after a landed save: ${JSON.stringify(afterSave)}`)
    assert.equal(keyState.set, true, 'key write reached the bridge')
    assert.ok(
      mutateCalls.some(m => m.ops.some(o => o.path[0] === 'channelSecrets' && o.path[1] === 'default' && o.op === 'set' && o.value === 'sk-new')),
      'channel key write sent with the typed value',
    )

    // A rejected host mutation must retain a staged channel key instead of
    // clearing the only copy from the settings form.
    face.channels.setChannelKey('default', 'sk-retry')
    rejectNextSettingsMutation = true
    await face.channels.commit()
    const afterRejectedSave = face.hooks.imageGenSettingsCard.getSnapshot()
    assert.equal(afterRejectedSave.channels.failed, true, 'a rejected batch is surfaced as a channel-save failure')
    assert.equal(afterRejectedSave.dirty, true, 'a rejected save keeps the form dirty for retry')
    assert.ok(mutateCalls.at(-1).ops.some(op => op.path[0] === 'channelSecrets' && op.value === 'sk-retry'), 'the rejected request carried the staged token')
    await face.channels.commit()
    const afterRetry = face.hooks.imageGenSettingsCard.getSnapshot()
    assert.equal(afterRetry.channels.failed, false, 'a successful retry clears the failure state')
    assert.equal(afterRetry.dirty, false, 'a successful retry clears staged edits')
    assert.ok(mutateCalls.at(-1).ops.some(op => op.path[0] === 'channelSecrets' && op.value === 'sk-retry'), 'retry resends the preserved token')

    // Ecommerce submission flow: with the channel key set, confirming the plan
    // fans out one queued task per planned image carrying the set metadata.
    const ecommerceTabAgain = [...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent?.includes('电商模式'))
    assert.ok(ecommerceTabAgain !== undefined, 'ecommerce switch still present for submission flow')
    ecommerceTabAgain.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    const confirmSet = [...view.querySelectorAll('button')].find(button => button.textContent?.includes('确认生成整套图片'))
    assert.ok(confirmSet !== undefined, 'ecommerce confirm action is rendered')
    confirmSet.click()
    await new Promise(resolve => setTimeout(resolve, 3500))
    assert.equal(ecommerceSubmissions.length, 6, 'anchor chain submits the main image first, then the remaining slots')
    assert.ok(ecommerceSubmissions.every(payload => payload.workflow === 'ecommerce' && typeof payload.projectId === 'string' && payload.projectId !== ''), 'submissions carry the ecommerce workflow and project id')
    assert.ok(ecommerceSubmissions.every(payload => typeof payload.slotLabel === 'string' && payload.slotLabel !== '' && typeof payload.slotKey === 'string' && payload.slotKey !== ''), 'submissions carry slot metadata')
    const mainPayload = ecommerceSubmissions.find(payload => payload.slotKey === 'main-1')
    assert.ok(mainPayload !== undefined && mainPayload.mode === 'edit' && mainPayload.refName === 'cup.png', 'main image uses the uploaded product asset')
    const anchored = ecommerceSubmissions.filter(payload => payload.slotKey !== 'main-1')
    assert.equal(anchored.length, 5, 'remaining slots are anchored after the main image')
    assert.ok(anchored.every(payload => payload.mode === 'edit' && payload.refName === 'set-main-anchor' && typeof payload.image === 'string' && payload.image.startsWith('data:')), 'anchored slots reference the generated main image')
    assert.ok(anchored.every(payload => payload.prompt.startsWith('商品套图一致性约束')), 'anchored prompts carry the consistency constraint')
    assert.ok(ecommerceSubmissions.every(payload => payload.projectName === '测试保温杯'), 'submissions carry the product name snapshot')
    const ecommerceResults = view.querySelector('[data-ecommerce-results]')
    assert.ok(ecommerceResults !== null, 'product set results section is rendered')
    assert.ok(ecommerceResults.textContent?.includes('1/6'), 'results header reports task progress')
    const mainGroup = ecommerceResults.querySelector('[data-ecommerce-group="主图"]')
    assert.ok(mainGroup !== null, 'results are grouped by slot label')
    assert.ok(mainGroup.querySelector('img') !== null, 'completed slot renders its image')
    let draftSnapshot = null
    try { draftSnapshot = jsdomWindow.localStorage.getItem('dsh-imagegen-ecommerce-draft') } catch { /* opaque origin: draft persistence is optional */ }
    if (draftSnapshot !== null) {
      assert.ok(draftSnapshot.includes('测试保温杯'), 'ecommerce draft persists to local storage')
    }

    // Restore one persisted product set from history: the sidebar collapses
    // its rows into one project entry, and clicking it rebuilds the grouped
    // results canvas from the stored entries.
    const ecommerceHistoryRow = [...jsdomDocument.querySelectorAll('[data-dsh-imagegen-history-main]')]
      .find(button => button.textContent?.includes('历史保温杯'))
    assert.ok(ecommerceHistoryRow !== undefined, 'ecommerce history rows collapse into one project entry')
    ecommerceHistoryRow.click()
    await new Promise(resolve => setTimeout(resolve, 100))
    const restoredResults = view.querySelector('[data-ecommerce-results]')
    assert.ok(restoredResults !== null, 'restored project keeps the ecommerce canvas')
    assert.ok(restoredResults.textContent?.includes('2/2'), 'restored results report history progress')
    assert.ok(restoredResults.querySelector('[data-ecommerce-group="卖点图"] img') !== null, 'restored groups render stored images')
    assert.equal(restoredResults.querySelector('[data-ecommerce-group="卖点图"] [data-generation-duration]')?.textContent, '耗时 2分5秒', '#66: restored product results retain duration')
    assert.equal(restoredResults.querySelector('[data-ecommerce-group="主图"] [data-generation-duration]'), null, '#66: old product results remain untimed')

    // The clear path: resetting the key stages an explicit clear and must
    // also report success.
    face.channels.setChannelKey('default', '')
    await face.channels.commit()
    await new Promise(resolve => setTimeout(resolve, 100))
    const afterClear = face.hooks.imageGenSettingsCard.getSnapshot()
    assert.equal(afterClear.failed, false, 'clearing a secret must not report failure')
    assert.equal(keyState.set, false, 'key clear reached the bridge')
    assert.equal(face.hooks.imageGenSettingsCard.getSnapshot().channels.keySet.default, false, 'key-set flag follows the clear')
    canvasSwitch.click()
    await waitForSelector(view, '[data-canvas-workspace]')
    assert.ok(view.querySelector('[data-canvas-workspace]') !== null, 'infinite canvas workspace is mounted')

    // --- canvas image tools: 标注 / 移除背景 / 图层拆分 / 模型选择 ---
    // The fixture below seeds an image -> config pair, so the whole pipeline can
    // run headless: draw a box, get a prompt card, generate a boxed edit, cut
    // out the background, and decompose the picture into layer nodes.
    canvasDocument.nodes = [
      { id: 'node-image', type: 'image', title: '图片节点', x: 0, y: 0, width: 240, height: 240, metadata: { asset: canvasImageAsset, status: 'success' } },
      { id: 'node-config', type: 'config', title: '生成配置', x: 640, y: 0, width: 320, height: 190, metadata: { status: 'idle' } },
    ]
    canvasDocument.connections = [{ id: 'edge-fixture', fromNodeId: 'node-image', toNodeId: 'node-config' }]
    // Leave and re-enter the workspace so it reads the seeded document.
    ecommerceSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 60))
    canvasSwitch.click()
    await waitForSelector(view, '[data-node-id="node-image"]')
    assert.ok(view.querySelector('[data-node-id="node-image"]') !== null, 'image node rendered from the fixture')

    async function waitUntil(predicate, timeout = 2500) {
      const deadline = Date.now() + timeout
      while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
      return predicate()
    }

    // Drawer keyboard events cannot reach canvas delete/undo shortcuts.
    view.querySelector('[data-node-id="node-image"]').dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
    dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(view.querySelector('[data-node-id="node-image"]').className.includes('nodeSelected'), 'canvas node is selected before drawer keyboard regression')
    view.querySelector('[data-canvas-workspace] [data-template-library-trigger]').click()
    await waitForSelector(jsdomDocument, '[data-template-drawer]')
    await new Promise(resolve => setTimeout(resolve, 60))
    const canvasDrawer = jsdomDocument.querySelector('[data-template-drawer]')
    const beforeDrawerNodes = view.querySelectorAll('[data-node-id]').length
    canvasDrawer.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    canvasDrawer.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(view.querySelectorAll('[data-node-id]').length, beforeDrawerNodes, 'drawer cannot delete or undo canvas nodes')
    canvasDrawer.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(jsdomDocument.querySelector('[data-template-drawer]'), null, 'canvas drawer closes independently')

    // Editable poster end-to-end: the source stays untouched, local overlays
    // survive the real save payload, and reopening edits the original recipe.
    const clickText = (root, text) => {
      const button = [...root.querySelectorAll('button')].find(button => button.textContent === text)
      assert.ok(button, `button exists: ${text}`)
      button.click()
    }
    view.querySelector('[data-node-id="node-image"] [title="海报编辑：文字 / Logo"]').click()
    await waitForSelector(jsdomDocument, '[data-poster-editor]')
    let posterDialog = jsdomDocument.querySelector('[data-poster-editor]')
    clickText(posterDialog, '添加文字')
    await waitForSelector(posterDialog, 'textarea')
    assert.equal(posterDialog.querySelector('textarea').value, '在这里输入标题')
    const beforePosterNodes = view.querySelectorAll('[data-node-id]').length
    posterDialog.querySelector('[role="dialog"]').dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(view.querySelectorAll('[data-node-id]').length, beforePosterNodes, 'poster keyboard input cannot delete canvas nodes')
    assert.ok(await waitUntil(() => ![...posterDialog.querySelectorAll('button')].find(button => button.textContent === '保存到画布').disabled))
    clickText(posterDialog, '保存到画布')
    assert.ok(await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.metadata?.poster !== undefined)), 'poster is persisted through the canvas save route')
    const savedPoster = canvasSaves.at(-1).nodes.find(node => node.metadata?.poster !== undefined)
    assert.equal(savedPoster.metadata.poster.layers.length, 1)
    assert.equal(savedPoster.metadata.poster.background.assetId, canvasImageAsset.assetId)
    assert.deepEqual(canvasSaves.at(-1).nodes.find(node => node.id === 'node-image').metadata, { asset: canvasImageAsset, status: 'success' }, 'poster does not modify the source')
    view.querySelector(`[data-node-id="${savedPoster.id}"] [title="海报编辑：文字 / Logo"]`).click()
    await waitForSelector(jsdomDocument, '[data-poster-editor]')
    posterDialog = jsdomDocument.querySelector('[data-poster-editor]')
    clickText(posterDialog, '在这里输入标题')
    await waitForSelector(posterDialog, 'textarea')
    assert.equal(posterDialog.querySelector('textarea').value, '在这里输入标题', 'reopen restores editable text instead of flattening it twice')
    clickText(posterDialog, '添加文字')
    await new Promise(resolve => setTimeout(resolve, 25))
    clickText(posterDialog, '撤销')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(posterDialog.querySelectorAll('[class*="layerHandle"]').length, 1, 'poster undo removes the added overlay')
    clickText(posterDialog, '重做')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(posterDialog.querySelectorAll('[class*="layerHandle"]').length, 2, 'poster redo restores the overlay')
    posterDialog.querySelector('[aria-label="关闭"]').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(jsdomDocument.querySelector('[data-poster-editor]'), 'dirty close requires explicit discard')
    clickText(posterDialog, '放弃修改')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(jsdomDocument.querySelector('[data-poster-editor]'), null)
    assert.equal(canvasSaves.at(-1).nodes.find(node => node.id === savedPoster.id).metadata.poster.layers.length, 1, 'discard leaves the saved recipe intact')
    view.querySelector(`[data-node-id="${savedPoster.id}"] [title="删除"]`).click()
    assert.ok(await waitUntil(() => !(canvasSaves.at(-1)?.nodes ?? []).some(node => node.id === savedPoster.id)), 'poster fixture is removed before the original canvas regressions')


    // Regression for the runaway Dock magnification (#27): a browser can give
    // requestAnimationFrame a timestamp older than performance.now(), which
    // used to produce a negative frame delta. Drive that exact case through the
    // mounted toolbar and require every tile to stay within its 34-50px range.
    const dockToolbar = view.querySelector('[data-canvas-workspace] [role="toolbar"]')
    assert.ok(dockToolbar !== null, 'canvas dock toolbar is mounted')
    // Let the dock's initial spring settle before replacing RAF so the stale
    // timestamp we inject cannot be ignored by an already-running loop.
    await new Promise(resolve => setTimeout(resolve, 100))
    const originalRequestAnimationFrame = jsdomWindow.requestAnimationFrame
    const queuedDockFrames = []
    jsdomWindow.requestAnimationFrame = callback => {
      queuedDockFrames.push(callback)
      return queuedDockFrames.length
    }
    const drainDockFrames = (count) => {
      for (let frame = 0; frame < count && queuedDockFrames.length > 0; frame += 1) queuedDockFrames.shift()(0)
    }
    dockToolbar.dispatchEvent(new jsdomWindow.MouseEvent('pointermove', { bubbles: true, clientX: 0, clientY: 0 }))
    drainDockFrames(12)
    const dockSizes = [...dockToolbar.querySelectorAll('[data-dock-item]')].map(item => Number.parseFloat(item.style.width))
    assert.ok(dockSizes.length > 0, 'dock tiles are present')
    assert.ok(
      dockSizes.every(size => Number.isFinite(size) && size >= 34 && size <= 50),
      `dock tiles stay bounded after a stale frame timestamp: ${dockSizes.join(',')}`,
    )
    dockToolbar.dispatchEvent(new jsdomWindow.MouseEvent('pointerleave', { bubbles: true }))
    drainDockFrames(12)
    jsdomWindow.requestAnimationFrame = originalRequestAnimationFrame

    // The background menu exposes an explicit performance-off action, and the
    // blank mode unmounts every animated background implementation (#27).
    const backgroundDockButton = view.querySelector('[data-dock-item][data-label="画布背景"] button')
    assert.ok(backgroundDockButton !== null, 'canvas background dock action is rendered')
    backgroundDockButton.click()
    await waitForSelector(view, '[role="menu"]')
    const backgroundMenu = view.querySelector('[role="menu"]')
    const disableBackground = [...backgroundMenu.querySelectorAll('button')]
      .find(button => button.textContent?.includes('关闭背景渲染'))
    assert.ok(disableBackground !== undefined, 'background menu has an explicit off action (#27)')
    disableBackground.click()
    assert.ok(await waitUntil(() => view.querySelector('[data-mode="blank"]') !== null), 'animated background is disabled')
    backgroundDockButton.click()
    await waitForSelector(view, '[role="menu"]')
    const restoredBackgroundMenu = view.querySelector('[role="menu"]')
    const dotsBackground = [...restoredBackgroundMenu.querySelectorAll('button')]
      .find(button => button.textContent?.trim() === '点阵')
    assert.ok(dotsBackground !== undefined, 'background menu still exposes visual modes')
    dotsBackground.click()
    assert.ok(await waitUntil(() => view.querySelector('[data-mode="dots"]') !== null), 'visual background mode can be restored')

    const nodeTool = (nodeId, label) => view.querySelector(`[data-node-id="${nodeId}"] [title^="${label}"]`)
    assert.ok(nodeTool('node-image', '标注') !== null, '标注 button rendered')
    assert.ok(nodeTool('node-image', '移除背景') !== null, '移除背景 button rendered')
    assert.ok(nodeTool('node-image', '图层拆分') !== null, '图层拆分 button rendered')
    assert.ok(view.querySelector('[data-node-id="node-image"] button[aria-label^="本节点使用的模型"]') !== null, 'node model selector rendered')

    // Enter annotation mode: the image body gains a drawing overlay.
    nodeTool('node-image', '标注').click()
    await waitForSelector(view, '[data-node-id="node-image"][data-annotating]')
    const overlay = view.querySelector('[data-node-id="node-image"] [title^="在图片上拖拽画框"]')
    assert.ok(overlay !== null, 'annotation overlay mounted')
    // The 64x64 image letterboxes into a 100x100 overlay: a drag from 10% to
    // 60% must land as a normalized 0.5 box.
    overlay.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
    const pointer = (type, x, y) => overlay.dispatchEvent(new jsdomWindow.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }))
    pointer('pointerdown', 10, 10)
    await new Promise(resolve => setTimeout(resolve, 20))
    pointer('pointermove', 60, 60)
    await new Promise(resolve => setTimeout(resolve, 20))
    pointer('pointerup', 60, 60)
    await waitForSelector(view, 'textarea[placeholder^="描述这个框里要改成什么"]')
    const cardArea = view.querySelector('textarea[placeholder^="描述这个框里要改成什么"]')
    assert.ok(cardArea !== null, 'releasing the box created a prompt card')
    assert.ok(view.querySelector('[data-node-id="node-image"][data-annotating]') !== null, 'annotation mode stays active for more boxes')
    // Delete inside an empty card removes the card itself (the key would look
    // broken otherwise, since a fresh card has nothing to erase).
    const firstCardId = cardArea.closest('[data-node-id]').getAttribute('data-node-id')
    // Make sure the card is on the canvas (a save carrying it landed) before
    // deleting it, so the assertion below cannot pass on a stale snapshot.
    assert.ok(await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.id === firstCardId)), 'the prompt card reached the document')
    cardArea.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    assert.ok(
      await waitUntil(() => view.querySelector(`[data-node-id="${firstCardId}"]`) === null),
      'Delete removes an empty text card',
    )
    // Draw the box that carries the real prompt.
    const overlay2 = view.querySelector('[data-node-id="node-image"] [title^="在图片上拖拽画框"]')
    overlay2.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
    const pointer2 = (type, x, y) => overlay2.dispatchEvent(new jsdomWindow.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }))
    pointer2('pointerdown', 10, 10)
    await new Promise(resolve => setTimeout(resolve, 20))
    pointer2('pointermove', 60, 60)
    await new Promise(resolve => setTimeout(resolve, 20))
    pointer2('pointerup', 60, 60)
    await waitForSelector(view, 'textarea[placeholder^="描述这个框里要改成什么"]')
    const cardArea2 = view.querySelector('textarea[placeholder^="描述这个框里要改成什么"]')
    assert.ok(cardArea2 !== null, 'a second box produced a new prompt card')
    // Type the box prompt; the debounced save carries it into the document.
    nativeTextAreaSetter.call(cardArea2, '把这里换成一只橘猫')
    cardArea2.dispatchEvent(new jsdomWindow.Event('input', { bubbles: true }))
    await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.metadata?.text === '把这里换成一只橘猫'))
    const savedAfterAnnotation = canvasSaves.at(-1)
    assert.ok(savedAfterAnnotation !== undefined, 'annotation edit was persisted')
    const annotationImage = savedAfterAnnotation.nodes.find(node => node.id === 'node-image')
    assert.equal(annotationImage.metadata.annotations.length, 1, `the box is recorded on the image node: ${JSON.stringify(annotationImage.metadata.annotations)}`)
    const recordedBox = annotationImage.metadata.annotations[0]
    assert.deepEqual(
      { x: recordedBox.x, y: recordedBox.y, width: recordedBox.width, height: recordedBox.height },
      { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
    )
    const cardNode = savedAfterAnnotation.nodes.find(node => node.id === recordedBox.nodeId)
    assert.ok(cardNode !== undefined, 'the box links to its prompt card')
    assert.equal(cardNode.metadata.text, '把这里换成一只橘猫')
    assert.deepEqual(
      savedAfterAnnotation.connections.map(connection => `${connection.fromNodeId}->${connection.toNodeId}`),
      ['node-image->node-config'],
      'annotation cards are attached, not wired into the graph',
    )
    const linkLayer = view.querySelector('[data-annotation-links]')
    assert.ok(linkLayer !== null, 'annotation leader lines render in their own layer')
    assert.ok(linkLayer.querySelector('[data-annotation-link]') !== null, 'the box has a leader line')
    assert.ok(linkLayer.querySelector('circle') !== null, 'the leader line starts with an anchor dot on the box')
    // The layer must paint above the nodes, otherwise the line hides under the
    // picture it points at.
    const imageElementForOrder = view.querySelector('[data-node-id="node-image"]')
    assert.equal(
      linkLayer.compareDocumentPosition(imageElementForOrder) & jsdomWindow.Node.DOCUMENT_POSITION_PRECEDING,
      jsdomWindow.Node.DOCUMENT_POSITION_PRECEDING,
      'the leader-line layer comes after the nodes in document order',
    )

    // Generate from the config node: the request must carry the boxed reference.
    // The earlier settings flow cleared the channel key, so restore it first —
    // the composer refuses to submit while the plugin reads as disconnected.
    face.channels.setChannelKey('default', 'sk-new')
    await face.channels.commit()
    await new Promise(resolve => setTimeout(resolve, 120))
    view.querySelector('[data-node-id="node-config"]').dispatchEvent(new jsdomWindow.MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 5, button: 0 }))
    await waitForSelector(view, '[aria-label="生成图片"]')
    const sendButton = view.querySelector('[aria-label="生成图片"]')
    // React refuses to invoke click handlers on a disabled control (mirroring
    // the browser), so wait for the composer to leave the disconnected state.
    assert.ok(await waitUntil(() => view.querySelector('[aria-label="生成图片"]')?.disabled === false), 'composer enabled after the key is restored')
    sendButton.dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true, cancelable: true }))
    if (!await waitUntil(() => canvasTasks.length > 0)) {
      const toast = [...view.querySelectorAll('[role="status"]')].map(element => element.textContent).join(' | ')
      throw new Error(`no task submitted; toast: ${toast}; requests: ${requestPaths.slice(-6).join(',')}`)
    }
    const boxed = canvasTasks[0]
    assert.equal(boxed.mode, 'edit', 'an annotated generation runs in edit mode')
    assert.equal(boxed.model, 'gpt-image-2', 'the configured model is used')
    assert.ok(String(boxed.image).startsWith('data:image/png;base64,'), 'the marked reference is uploaded as a data URL')
    assert.equal(boxed.refName, 'canvas-annotated.png')
    assert.ok(boxed.prompt.includes('【局部修改约束】'), 'the box constraint reaches the prompt')
    assert.ok(boxed.prompt.includes('把这里换成一只橘猫'), 'the card prompt reaches the prompt')
    assert.ok(boxed.prompt.includes('框 1（左 10%，上 10%，右 60%，下 60%）'), `box coordinates are described: ${boxed.prompt}`)
    assert.equal(boxed.canvas.sourceNodeId, 'node-image', 'the generation is anchored on the annotated image')
    assert.equal(boxed.canvas.parentNodeId, 'node-config')
    // The placeholder remembers the boxes so the finished image can be
    // composited back onto the clean original (the marker must not survive).
    assert.ok(
      await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.metadata?.annotationEdit !== undefined)),
      'the generated placeholder records the annotated boxes for compositing',
    )

    // 移除背景: local matting uploads a transparent PNG and adds a result node.
    nodeTool('node-image', '移除背景').click()
    assert.ok(
      await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.metadata?.transparent === true)),
      'a transparent cut-out node was created',
    )
    const savedAfterMatte = canvasSaves.at(-1)
    const matteNode = savedAfterMatte.nodes.find(node => node.metadata.transparent === true)
    assert.ok(
      savedAfterMatte.connections.some(connection => connection.fromNodeId === 'node-image' && connection.toNodeId === matteNode.id),
      'the cut-out is connected to its source',
    )

    // 图层拆分: the host plan becomes background / object / text nodes.
    nodeTool('node-image', '图层拆分').click()
    assert.ok(
      await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).filter(node => node.metadata?.layer !== undefined).length >= 3),
      'the planned layers became nodes',
    )
    const savedAfterLayers = canvasSaves.at(-1)
    const layerNodes = savedAfterLayers.nodes.filter(node => node.metadata.layer !== undefined)
    assert.deepEqual(layerNodes.map(node => node.metadata.layer.kind).sort(), ['background', 'object', 'text'], 'every planned layer became a node')
    const layerText = layerNodes.find(node => node.metadata.layer.kind === 'text')
    assert.equal(layerText.metadata.text, '夏日限定', 'the recognized text lands in an editable text node')
    assert.equal(layerText.metadata.color, '#ffee00')
    assert.ok(layerText.metadata.fontSize > 0, 'the text layer keeps an editable font size')
    const layerObject = layerNodes.find(node => node.metadata.layer.kind === 'object')
    assert.ok(String(layerObject.metadata.asset.url).startsWith('/api/dsh-imagegen/canvas/asset/'), 'the object layer was uploaded as its own asset')
    assert.ok(
      layerNodes.every(node => savedAfterLayers.connections.some(connection => connection.fromNodeId === 'node-image' && connection.toNodeId === node.id)),
      'every layer node is wired to the source image',
    )

    // Text cards expose font size, weight and color controls.
    const textNodeId = layerText.id
    assert.ok(view.querySelector(`[data-node-id="${textNodeId}"] [aria-label="放大字号"]`) !== null, 'font size controls rendered')
    assert.ok(view.querySelector(`[data-node-id="${textNodeId}"] [aria-label="加粗"]`) !== null, 'bold control rendered')
    assert.ok(view.querySelector(`[data-node-id="${textNodeId}"] [aria-label="文字颜色"]`) !== null, 'color control rendered')
    view.querySelector(`[data-node-id="${textNodeId}"] [aria-label="放大字号"]`).click()
    view.querySelector(`[data-node-id="${textNodeId}"] [aria-label="文字颜色"]`).click()
    await waitForSelector(view, `[data-node-id="${textNodeId}"] [title="#e03131"]`)
    view.querySelector(`[data-node-id="${textNodeId}"] [title="#e03131"]`).click()
    assert.ok(
      await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).some(node => node.id === textNodeId && node.metadata?.color === '#e03131')),
      'the palette writes the text color',
    )
    const savedText = canvasSaves.at(-1).nodes.find(node => node.id === textNodeId)
    assert.ok(savedText.metadata.fontSize > layerText.metadata.fontSize, 'the font size stepper writes metadata')

    // --- layout + interaction regressions ---
    // Image node chrome no longer covers the picture: no info chips inside the
    // body, a footer strip instead, and the toolbar hangs below the frame.
    const imageNode = view.querySelector('[data-node-id="node-image"]')
    assert.ok(imageNode.querySelector('[data-image-footer]') !== null, 'image node renders an info footer')
    assert.equal(imageNode.querySelector('[data-toolbar]').getAttribute('data-toolbar'), 'bottom', 'image node toolbar sits below the frame')
    assert.ok(imageNode.querySelector('[data-image-footer]').textContent.includes('64×64'), 'footer carries the asset size')
    // Layer nodes are laid out as a column, not stacked on one another.
    const layerBoxes = layerNodes.map(node => ({ y: node.y, height: node.height })).sort((a, b) => a.y - b.y)
    for (let index = 1; index < layerBoxes.length; index += 1) {
      assert.ok(layerBoxes[index].y >= layerBoxes[index - 1].y + layerBoxes[index - 1].height, `layer nodes overlap at index ${index}`)
    }
    // The composer survives the image-node tools (the config node stays selected).
    assert.ok(view.querySelector('[aria-label="生成图片"]') !== null, 'composer still visible after the image-node tools')
    // Ctrl-clicking another node keeps the config node in the selection, so the
    // generation bar does not vanish.
    imageNode.dispatchEvent(new jsdomWindow.MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 5, button: 0, ctrlKey: true }))
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.ok(view.querySelector('[aria-label="生成图片"]') !== null, 'composer survives a multi-selection containing the config node')

    // The hover toolbar acts on the node under the pointer, not on the
    // selection: deleting an unselected layer node removes exactly that node.
    view.querySelector(`[data-node-id="${layerObject.id}"] [title="删除"]`).dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    assert.ok(
      await waitUntil(() => (canvasSaves.at(-1)?.nodes ?? []).every(node => node.id !== layerObject.id)),
      'the hovered node was deleted',
    )
    const afterDelete = canvasSaves.at(-1)
    assert.ok(afterDelete.nodes.some(node => node.id === 'node-image'), 'other nodes survive a targeted delete')
    assert.ok(afterDelete.nodes.some(node => node.id === 'node-config'), 'the config node survives a targeted delete')
    assert.equal(
      afterDelete.connections.some(connection => connection.fromNodeId === layerObject.id || connection.toNodeId === layerObject.id),
      false,
      'its connections are cleaned up',
    )

    // --- image node ergonomics: attached cards follow, four corner grips ---
    const beforeDrag = canvasSaves.at(-1)
    const imageBefore = beforeDrag.nodes.find(node => node.id === 'node-image')
    const cardBefore = beforeDrag.nodes.find(node => node.id === cardNode.id)
    const imageElement = view.querySelector('[data-node-id="node-image"]')
    imageElement.dispatchEvent(new jsdomWindow.MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10, button: 0 }))
    jsdomWindow.dispatchEvent(new jsdomWindow.MouseEvent('pointermove', { bubbles: true, clientX: 110, clientY: 60, button: 0 }))
    await new Promise(resolve => setTimeout(resolve, 40))
    jsdomWindow.dispatchEvent(new jsdomWindow.MouseEvent('pointerup', { bubbles: true, clientX: 110, clientY: 60, button: 0 }))
    assert.ok(
      await waitUntil(() => {
        const moved = (canvasSaves.at(-1)?.nodes ?? []).find(node => node.id === 'node-image')
        return moved !== undefined && moved.x === imageBefore.x + 100 && moved.y === imageBefore.y + 50
      }),
      'the image node moved with the pointer',
    )
    const afterDrag = canvasSaves.at(-1)
    const cardAfter = afterDrag.nodes.find(node => node.id === cardNode.id)
    assert.equal(cardAfter.x, cardBefore.x + 100, 'the attached prompt card follows its image node horizontally')
    assert.equal(cardAfter.y, cardBefore.y + 50, 'the attached prompt card follows its image node vertically')

    // Four corner grips, and dragging one resizes (images keep their ratio).
    const grips = [...view.querySelectorAll('[data-node-id="node-image"] [data-corner]')].map(element => element.getAttribute('data-corner')).sort()
    assert.deepEqual(grips, ['ne', 'nw', 'se', 'sw'], 'all four resize corners are rendered')
    const grip = view.querySelector('[data-node-id="node-image"] [data-corner="se"]')
    grip.dispatchEvent(new jsdomWindow.MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10, button: 0 }))
    jsdomWindow.dispatchEvent(new jsdomWindow.MouseEvent('pointermove', { bubbles: true, clientX: 90, clientY: 40, button: 0 }))
    await new Promise(resolve => setTimeout(resolve, 40))
    jsdomWindow.dispatchEvent(new jsdomWindow.MouseEvent('pointerup', { bubbles: true, clientX: 90, clientY: 40, button: 0 }))
    assert.ok(
      await waitUntil(() => {
        const resized = (canvasSaves.at(-1)?.nodes ?? []).find(node => node.id === 'node-image')
        return resized !== undefined && resized.width > imageBefore.width + 40
      }),
      'dragging a corner grip grows the node',
    )
    const resizedImage = canvasSaves.at(-1).nodes.find(node => node.id === 'node-image')
    assert.equal(resizedImage.height, Math.round(resizedImage.width), 'the image keeps its aspect ratio while resizing')
    assert.equal(resizedImage.x, imageBefore.x + 100, 'the anchored corner stays put')

    // --- file nodes read their content instead of showing a download hint ---
    canvasDocument.nodes = [
      ...canvasDocument.nodes,
      { id: 'node-file', type: 'file', title: 'notes.txt', x: 0, y: 640, width: 300, height: 170, metadata: { asset: canvasFileAsset, fileKind: 'text', status: 'success' } },
    ]
    ecommerceSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 60))
    canvasSwitch.click()
    await waitForSelector(view, '[data-node-id="node-file"]')
    assert.ok(await waitUntil(() => previewRequests.some(request => request.assetId === canvasFileAsset.assetId)), 'the node asked the host to decode the file')
    assert.ok(
      await waitUntil(() => (view.querySelector('[data-node-id="node-file"] pre')?.textContent ?? '').includes('文件预览正文')),
      'the node body renders the decoded text',
    )
    // The reader opens from the node toolbar and shows the same content larger.
    const fileNode = view.querySelector('[data-node-id="node-file"]')
    assert.ok(fileNode.querySelector('[data-file-footer]').textContent.includes('notes.txt'), 'the file footer carries the name')
    fileNode.querySelector('[title="放大预览"]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await waitForSelector(view, '[role="dialog"]')
    const reader = view.querySelector('[role="dialog"]')
    assert.ok(reader.textContent.includes('notes.txt'), 'the reader header carries the file name')
    assert.ok(reader.querySelector('pre').textContent.includes('second line'), 'the reader shows the full decoded text')
    jsdomWindow.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    assert.ok(await waitUntil(() => view.querySelector('[role="dialog"]') === null), 'Escape closes the reader')

    // A PDF needs no host payload: the browser renders it from the inline URL,
    // in the node body and in the reader alike.
    canvasDocument.nodes = [
      ...canvasDocument.nodes,
      { id: 'node-pdf', type: 'file', title: 'paper.pdf', x: 0, y: 900, width: 300, height: 170, metadata: { asset: canvasPdfAsset, fileKind: 'pdf', status: 'success' } },
    ]
    ecommerceSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 60))
    canvasSwitch.click()
    await waitForSelector(view, '[data-node-id="node-pdf"] object[type="application/pdf"]')
    const pdfBody = view.querySelector('[data-node-id="node-pdf"] object[type="application/pdf"]')
    assert.match(pdfBody.getAttribute('data'), /\?inline=1$/, 'the node embeds the inline URL')
    view.querySelector('[data-node-id="node-pdf"] [title="放大预览"]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await waitForSelector(view, '[role="dialog"] object[type="application/pdf"]')
    assert.ok(view.querySelector('[role="dialog"]').textContent.includes('paper.pdf'), 'the reader names the PDF')
    view.querySelector('[role="dialog"] [title="关闭预览"]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    assert.ok(await waitUntil(() => view.querySelector('[role="dialog"]') === null), 'the close button dismisses the reader')

    // The actual normal-generation form forwards primary + extras, then keeps
    // the legacy single-image request shape when only one reference remains.
    face.channels.setChannelKey('default', 'sk-multi-reference')
    await face.channels.commit()
    normalSwitch.click()
    await new Promise(resolve => setTimeout(resolve, 50))
    ;[...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent === '图生图').click()
    await new Promise(resolve => setTimeout(resolve, 40))
    const finalUpload = view.querySelector('[data-edit-references] input[type="file"]')
    const clearReferences = [...view.querySelectorAll('[data-edit-references] button')].find(button => button.textContent === '清空')
    clearReferences.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    const finalRefs = [new dom.window.File(['one'], 'one.png', { type: 'image/png' }), new dom.window.File(['two'], 'two.png', { type: 'image/png' }), new dom.window.File(['three'], 'three.png', { type: 'image/png' })]
    Object.defineProperty(finalUpload, 'files', { value: finalRefs, configurable: true })
    finalUpload.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 60))
    const finalPrompt = view.querySelector('textarea')
    nativeTextAreaSetter.call(finalPrompt, 'Combine the three references in order')
    finalPrompt.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 25))
    // #68: restoring a comparison record can leave compare mode on; this form
    // submits exactly one task, so the test states the mode it exercises.
    view.querySelector('[data-compare-open]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await waitForSelector(dom.window.document, '[data-compare-drawer]')
    const compareEnabledToggle = dom.window.document.querySelector('[data-compare-drawer] input[type="checkbox"]')
    if (compareEnabledToggle.checked) {
      compareEnabledToggle.click()
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    dom.window.document.querySelector('[data-compare-close]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await waitUntil(() => dom.window.document.querySelector('[data-compare-drawer]') === null)
    const beforeMultiSubmit = ecommerceSubmissions.length
    view.querySelector('button[class*="generateButton"]').click()
    assert.ok(await waitUntil(() => ecommerceSubmissions.length === beforeMultiSubmit + 1), 'multi-reference form submits a task')
    const multiRequest = ecommerceSubmissions.at(-1)
    assert.equal(multiRequest.image, 'data:image/png;base64,b25l')
    assert.deepEqual(multiRequest.images, ['data:image/png;base64,dHdv', 'data:image/png;base64,dGhyZWU='])
    assert.equal(multiRequest.refName, 'one.png、two.png、three.png')
    await waitForSelector(view, '[data-generation-state="queued"] [data-generation-animation]')
    assert.equal(view.querySelector('[data-generation-animation] svg').getAttribute('aria-hidden'), 'true', 'decorative dots are hidden from assistive technology')
    assert.ok(!view.querySelector('[data-generation-animation]').textContent.includes('%'), 'indeterminate generation never invents a percentage')
    ;[...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent === '文生图').click()
    assert.ok(await waitUntil(() => view.querySelector('[data-edit-references]') === null), 'text mode leaves the edit uploader')
    assert.equal(view.querySelector('[data-studio-mode=edit]'), null, '#70: edit results and pending cards stay in their own mode')
    ;[...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent === '图生图').click()
    await waitForSelector(view, '[data-edit-references]')
    await new Promise(resolve => setTimeout(resolve, 40))
    view.querySelector('[aria-label="删除图3：three.png"]').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    view.querySelector('[aria-label="删除图2：two.png"]').click()
    await new Promise(resolve => setTimeout(resolve, 25))
    view.querySelector('button[class*="generateButton"]').click()
    assert.ok(await waitUntil(() => ecommerceSubmissions.length === beforeMultiSubmit + 2), 'single-reference form still submits')
    assert.equal(ecommerceSubmissions.at(-1).images, undefined, 'single reference retains legacy wire format')
    assert.equal(ecommerceSubmissions.at(-1).image, 'data:image/png;base64,b25l')
    jsdomDocument.querySelector('[data-history-new]').click()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(view.querySelectorAll('[data-edit-reference]').length, 0, 'new creation clears all edit references')
    completeGenerationTasks = true
    assert.ok(await waitUntil(() => view.querySelector('[data-generation-animation]') === null, 5000), 'the animation unmounts when host tasks complete')
    const copyPrompt = view.querySelector('textarea')
    nativeTextAreaSetter.call(copyPrompt, 'Copy verification')
    copyPrompt.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 25))
    view.querySelector('button[class*="generateButton"]').click()
    await waitForSelector(view, '[data-result-preview-grid] img', 5000)
    assert.match(view.querySelector('[data-result-preview-grid] [data-generation-duration]')?.textContent ?? '', /^耗时 \d+分\d+秒$/, '#66: completed single-model results retain duration')
    await toggleStudio() // close and reopen to verify result persistence
    await toggleStudio()
    assert.ok(await waitUntil(() => jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active')))
    await new Promise(resolve => setTimeout(resolve, 30))

    // #59: right-click and the visible action copy actual image bytes; denied
    // clipboard permissions surface an error instead of a false success.
    const resultImage = view.querySelector('[data-result-preview-grid] img')
    const menuEvent = new jsdomWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 80 })
    resultImage.dispatchEvent(menuEvent)
    assert.equal(menuEvent.defaultPrevented, true)
    await waitForSelector(jsdomDocument, '[data-image-action-menu] [data-menu-action="copy"]')
    jsdomDocument.querySelector('[data-image-action-menu] [data-menu-action="copy"]').click()
    assert.ok(await waitUntil(() => copiedImages.length === 1), 'the context menu writes an image to the clipboard')
    assert.deepEqual(copiedImages[0], Buffer.from(resultImage.getAttribute('src').split(',')[1], 'base64'))
    rejectImageCopy = true
    resultImage.dispatchEvent(new jsdomWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 80 }))
    await waitForSelector(jsdomDocument, '[data-image-action-menu] [data-menu-action="copy"]')
    jsdomDocument.querySelector('[data-image-action-menu] [data-menu-action="copy"]').click()
    assert.ok(await waitUntil(() => jsdomDocument.querySelector('[role="alert"]')?.textContent.includes('复制图片失败')), 'clipboard errors are visible')
    rejectImageCopy = false

    // #60: hiding covers normal results and the portaled history and preview;
    // the shortcut restores the exact same image without changing the task.
    const privacy = view.querySelector('[data-privacy-toggle]')
    privacy.click()
    assert.ok(await waitUntil(() => privacy.getAttribute('aria-pressed') === 'true'))
    assert.equal(jsdomWindow.getComputedStyle(resultImage).visibility, 'hidden')
    const historyImage = jsdomDocument.querySelector('[data-dsh-imagegen-history] img')
    if (historyImage) assert.equal(jsdomWindow.getComputedStyle(historyImage).visibility, 'hidden')
    resultImage.closest('button').click()
    await waitForSelector(jsdomDocument, '[role="dialog"][data-imagegen-private="true"] img')
    assert.equal(jsdomWindow.getComputedStyle(jsdomDocument.querySelector('[role="dialog"][data-imagegen-private="true"] img')).visibility, 'hidden')
    jsdomWindow.dispatchEvent(new jsdomWindow.KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'KeyH', key: 'H', altKey: true, shiftKey: true }))
    assert.ok(await waitUntil(() => privacy.getAttribute('aria-pressed') === 'false'))
    assert.notEqual(jsdomWindow.getComputedStyle(resultImage).visibility, 'hidden')
    jsdomDocument.querySelector('[role="dialog"][aria-label="图片预览"] [aria-label="关闭"]').click()

    // Exercise real comparison submissions in BOTH modes, not only the shared
    // decorative component. Each pending slot must retain its own animation.
    for (const mode of ['文生图', '图生图']) {
      jsdomDocument.querySelector('[data-history-new]').click()
      await new Promise(resolve => setTimeout(resolve, 40))
      ;[...view.querySelectorAll('[role="tablist"] button')].find(button => button.textContent === mode).click()
      await new Promise(resolve => setTimeout(resolve, 40))
      if (mode === '图生图') {
        const upload = view.querySelector('[data-edit-references] input[type="file"]')
        Object.defineProperty(upload, 'files', { value: [new dom.window.File(['ref'], 'compare.png', { type: 'image/png' })], configurable: true })
        upload.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
        await waitForSelector(view, '[data-edit-reference]')
      }
      view.querySelector('[data-compare-open]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
      await waitForSelector(dom.window.document, '[data-compare-drawer]')
      const toggle = dom.window.document.querySelector('[data-compare-drawer] input[type="checkbox"]')
      if (!toggle.checked) toggle.click()
      await new Promise(resolve => setTimeout(resolve, 30))
      const models = [...dom.window.document.querySelectorAll('[data-compare-drawer] [data-compare-model] input')]
      assert.ok(models.length >= 2, 'comparison fixture offers two models')
      for (let index = 0; index < models.length; index++) if (models[index].checked !== (index < 2)) models[index].click()
      dom.window.document.querySelector('[data-compare-close]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
      await waitUntil(() => dom.window.document.querySelector('[data-compare-drawer]') === null)
      const promptField = view.querySelector('textarea')
      nativeTextAreaSetter.call(promptField, 'Comparison animation regression')
      promptField.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 30))
      const before = ecommerceSubmissions.length
      view.querySelector('button[class*="generateButton"]').click()
      assert.ok(await waitUntil(() => view.querySelectorAll('[data-comparison-task] [data-generation-animation]').length === 2), `${mode}: both queued models animate`)
      assert.equal(ecommerceSubmissions.length, before + 2)
      assert.ok(ecommerceSubmissions.slice(before).every(request => request.mode === (mode === '图生图' ? 'edit' : 'text')))
      const ids = [...view.querySelectorAll('[data-comparison-task]')].map(el => el.getAttribute('data-comparison-task'))
      const slot = index => view.querySelector(`[data-comparison-task="${ids[index]}"]`)
      comparisonTaskStates.set(ids[0], 'completed')
      comparisonTaskStates.set(ids[1], 'running')
      assert.ok(await waitUntil(() => slot(0)?.querySelector('img') && slot(1)?.getAttribute('data-task-status') === 'running', 5000), 'a completed result is visible beside the still-running model')
      assert.equal(view.querySelectorAll('[data-comparison-task] [data-generation-animation]').length, 1)
      assert.ok(!slot(1).textContent.includes('%'), 'comparison has no fake percentage')
      const firstDuration = slot(0).querySelector('[data-generation-duration]')?.textContent
      assert.match(firstDuration ?? '', /^耗时 \d+分\d+秒$/, '#66: completed comparison result shows minutes and seconds')
      assert.equal(slot(1).querySelector('[data-generation-duration]'), null, '#66: a running model has no completed clock')
      comparisonTaskStates.set(ids[1], 'failed')
      assert.ok(await waitUntil(() => slot(1)?.getAttribute('data-task-status') === 'failed', 5000))
      assert.equal(slot(1).querySelector('[data-generation-animation]'), null, 'failure stops only that slot animation')
      assert.ok(slot(0).querySelector('img'), 'another model failure does not hide completed images')
      comparisonTaskStates.set(ids[1], 'cancelled')
      jsdomDocument.dispatchEvent(new jsdomWindow.Event('dsh-imagegen:task-activity'))
      assert.ok(await waitUntil(() => slot(1)?.textContent.includes('已取消'), 5000))
      assert.equal(slot(1).querySelector('[data-generation-animation]'), null)
      comparisonTaskStates.set(ids[1], 'completed')
      jsdomDocument.dispatchEvent(new jsdomWindow.Event('dsh-imagegen:task-activity'))
      assert.ok(await waitUntil(() => view.querySelectorAll('[data-comparison-task] img').length === 2, 5000))
      assert.equal(view.querySelectorAll('[data-comparison-task] [data-generation-animation]').length, 0, 'all animations unmount when all models finish')
      assert.equal(slot(0).querySelector('[data-generation-duration]')?.textContent, firstDuration, '#66: earlier duration stays fixed while other models finish')
      assert.notEqual(slot(1).querySelector('[data-generation-duration]')?.textContent, firstDuration, '#66: models display independent durations')
      // No fullscreen toggle: results are viewed through the preview lightbox,
      // and the card menu carries the actions.
      assert.equal([...view.querySelectorAll('button')].some(button => button.textContent === '全屏对比'), false)
    }

    // Earlier native-new-session coverage closed the studio; reopen it first.
    if (!jsdomDocument.documentElement.hasAttribute('data-dsh-imagegen-active')) await toggleStudio()
    await new Promise(resolve => setTimeout(resolve, 40))
    // The prompt-reverse entry sits in the result card's right-click menu:
    // it opens the dialog with that image, stages it as a canvas asset, posts
    // the reverse request and hands the answer back to the composer.
    const reverseImage = view.querySelector('[data-comparison-task] [data-result-open] img')
    reverseImage.dispatchEvent(new jsdomWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 90 }))
    await waitForSelector(jsdomDocument, '[data-image-action-menu] [data-menu-action="reverse"]')
    jsdomDocument.querySelector('[data-image-action-menu] [data-menu-action="reverse"]').click()
    await waitForSelector(jsdomDocument, '[data-workspace=reverse] [data-reverse-workspace]')
    const reverseDialog = jsdomDocument.querySelector('[data-reverse-workspace]')
    const reverseResult = reverseDialog.querySelector('[data-reverse-result]')
    assert.equal(reverseResult.value, '', 'the result field starts empty')
    assert.equal(uploadedAssets.length, 0, 'opening the dialog uploads nothing')
    reverseDialog.querySelector('[data-reverse-run]').click()
    assert.ok(await waitUntil(() => reversePromptRequests.length === 1), 'the run button posts the reverse request')
    assert.equal(uploadedAssets.length, 1, 'the generated image travels as a canvas asset')
    assert.equal(uploadedAssets[0].name, 'dsh-image-1.png')
    assert.equal(reversePromptRequests[0].images[0].assetId, uploadedAssets[0].assetId, 'the request points at the uploaded asset')
    assert.equal(reversePromptRequests[0].detail, 'standard', 'the detail selector defaults to standard')
    assert.equal(reversePromptRequests[0].output, 'follow', 'the output selector follows the UI language by default')
    assert.equal(reversePromptRequests[0].language, 'zh', 'the request carries the panel language')
    assert.ok(await waitUntil(() => reverseResult.value === 'a cinematic portrait, 85mm, f/1.8', 5000), 'the returned prompt fills the result field')
    const useReverse = [...reverseDialog.querySelectorAll('button')].find(button => button.textContent === '填入提示词')
    assert.ok(useReverse !== undefined, 'the dialog offers the prompt to the composer')
    useReverse.click()
    assert.ok(await waitUntil(() => jsdomDocument.querySelector('[data-workspace=normal]') !== null), 'using the prompt returns to generation')
    assert.equal(view.querySelector('textarea[placeholder*="描述你想要的画面"]').value, 'a cinematic portrait, 85mm, f/1.8', 'the prompt lands in the generation composer')
    const retainedReferenceCount = view.querySelectorAll('[data-edit-reference]').length
    const clearPrompt = view.querySelector('[data-clear-prompt]')
    assert.ok(clearPrompt && !clearPrompt.disabled, 'normal generation offers a clear-prompt action')
    clearPrompt.click()
    assert.ok(await waitUntil(() => view.querySelector('textarea').value === ''), 'clear prompt empties the controlled field')
    assert.equal(view.querySelectorAll('[data-edit-reference]').length, retainedReferenceCount, 'clearing the prompt preserves reference images')
    assert.equal(jsdomDocument.activeElement, view.querySelector('textarea'), 'clearing returns focus to the prompt')
    assert.equal(view.querySelector('[data-clear-prompt]').disabled, true, 'empty prompt disables the clear action')
    assert.equal([...view.querySelectorAll('[role="tablist"] button')].some(button => button.textContent?.includes('PPT')), false, 'the PPT top-nav entry is gone')
    assert.ok(view.querySelector('button[class*="generateButton"]'), 'normal generation remains available')

    // #68: the composer's corner button opens the full-window prompt editor —
    // a narrow column can never show a long prompt, so the editor is how it is
    // read and written. Edits stream back into the composer and Escape closes.
    const composerPrompt = view.querySelector('textarea[placeholder*="描述你想要的画面"]')
    nativeTextAreaSetter.call(composerPrompt, '一条需要整段阅读的很长很长的提示词')
    composerPrompt.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const expandButton = view.querySelector('[data-prompt-expand]')
    assert.ok(expandButton !== null, '#68: the prompt field exposes an expand button')
    expandButton.click()
    await waitForSelector(jsdomDocument, '[data-prompt-editor]')
    const promptDialog = jsdomDocument.querySelector('[data-prompt-editor]')
    assert.ok(promptDialog !== null, '#68: the expand button opens the full-window editor')
    assert.equal(promptDialog.querySelector('[role="dialog"]')?.getAttribute('aria-label'), '提示词', 'the editor is a labelled dialog')
    const promptDialogField = promptDialog.querySelector('[data-prompt-editor-field]')
    assert.equal(promptDialogField.value, '一条需要整段阅读的很长很长的提示词', 'the editor opens with the composer text')
    nativeTextAreaSetter.call(promptDialogField, '一条需要整段阅读的很长很长的提示词，补上光线和材质')
    promptDialogField.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    assert.ok(await waitUntil(() => composerPrompt.value === '一条需要整段阅读的很长很长的提示词，补上光线和材质'), 'edits in the editor sync back to the composer')
    promptDialogField.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    assert.ok(await waitUntil(() => jsdomDocument.querySelector('[data-prompt-editor]') === null), 'Escape closes the editor')
    assert.equal(composerPrompt.value, '一条需要整段阅读的很长很长的提示词，补上光线和材质', 'closing the editor keeps the edited prompt')

    // #68: a history row now loads its prompt and parameters, so 开始生成
    // reproduces that run instead of a highlight that changes nothing.
    const historyRow = jsdomDocument.querySelector('[data-dsh-imagegen-history-host] [data-dsh-imagegen-history-main]')
    historyRow.click()
    assert.ok(await waitUntil(() => view.querySelector('textarea[placeholder*="描述你想要的画面"]')?.value === 'compare prompt'), 'history restores the record prompt')
    assert.ok(historyRow.closest('[data-active]') !== null, 'the restored history row is the active one')
    assert.equal(historyRow.getAttribute('aria-current'), 'true', 'the active row is exposed as current')
    assert.equal(jsdomDocument.querySelectorAll('[data-dsh-imagegen-history] [class*="historyItem"][data-active]').length, 1, 'only one history row is active at a time')
    view.querySelector('[data-compare-open]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await waitForSelector(dom.window.document, '[data-compare-drawer]')
    assert.equal(dom.window.document.querySelector('[data-compare-drawer] input[type="checkbox"]').checked, true, 'a comparison record restores its comparison mode')
    dom.window.document.querySelector('[data-compare-close]').dispatchEvent(new jsdomWindow.MouseEvent('click', { bubbles: true }))
    await waitUntil(() => dom.window.document.querySelector('[data-compare-drawer]') === null)
    assert.ok(await waitUntil(() => {
      try { return JSON.parse(jsdomWindow.localStorage.getItem('dsh-imagegen:generation-settings')).size === '1:1' } catch { return false }
    }), '#68: the restored size is remembered for the next launch')
    const storedSettings = JSON.parse(jsdomWindow.localStorage.getItem('dsh-imagegen:generation-settings'))
    assert.equal(storedSettings.quality, '4k', '#68: the restored quality is remembered for the next launch')
    assert.ok(typeof storedSettings.model === 'string' && storedSettings.model !== '', '#68: the restored model is remembered for the next launch')

    // Re-applying the client module to the same document must retire the
    // previous React root before it portals history into the reused host.
    const previousDescribeResponses = settingsDescribeResponses
    exportsOf.apply(ctx)
    assert.ok(await waitUntil(() => settingsDescribeResponses > previousDescribeResponses), 'the re-applied client loaded its settings scope')
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(jsdomDocument.querySelectorAll('[data-dsh-imagegen-view]').length, 1, 're-applying the client does not leave multiple studio roots')
    assert.equal(jsdomDocument.querySelectorAll('[data-dsh-imagegen-history-host] [data-dsh-imagegen-history]').length, 1, 're-applying the client does not duplicate the history portal')

  } catch (error) {
    console.error('Client regression:', error)
    throw error
  } finally {
    await new Promise(resolve => setTimeout(resolve, 100))
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

await new Promise(resolve => upstream.close(resolve))

// ------------------------------------------------------------------ summary
console.log(results.join('\n'))
console.log(process.exitCode === 1 ? '\nSMOKE TEST FAILED' : '\nSMOKE TEST OK')
process.exit(process.exitCode === 1 ? 1 : 0)
