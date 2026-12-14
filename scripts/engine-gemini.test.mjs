import assert from 'node:assert/strict'
import test from 'node:test'
import { generateImage } from '../src/engine.ts'
import { isGeminiGenerateContentUrl, resolveChannelProtocol } from '../src/protocol.ts'
import { upstreamEditReferenceLimit } from '../src/edit-reference-policy.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const image = `data:image/png;base64,${png}`
const upstream = { apiUrl: 'https://relay.example/v1beta', apiKey: 'test-key', protocol: 'gemini' }
const request = { mode: 'text', model: 'gemini-nano-banana-3', prompt: 'a cat', size: '16:9', quality: '4k', detail: '', n: 1 }

function capture(t, payload = { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png } }] } }] }) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return Response.json(payload)
  })
  return calls
}

test('auto protocol recognizes native Gemini URLs without changing legacy Images', () => {
  assert.equal(resolveChannelProtocol('https://api.dacall.ai/v1beta', 'auto'), 'gemini')
  assert.equal(resolveChannelProtocol('https://api.dacall.ai/v1beta/models/gemini-nano-banana-3:generateContent', 'auto'), 'gemini')
  assert.equal(resolveChannelProtocol('https://api.dacall.ai/v1beta/models', 'auto'), 'gemini')
  assert.equal(resolveChannelProtocol('https://generativelanguage.googleapis.com/v1beta/openai', 'auto'), 'images')
  assert.equal(resolveChannelProtocol('https://generativelanguage.googleapis.com/v1beta/openai/images/generations', 'auto'), 'images')
  assert.equal(resolveChannelProtocol('https://generativelanguage.googleapis.com', 'auto'), 'images')
  assert.equal(resolveChannelProtocol('https://api.dacall.ai/v1', 'auto'), 'images')
  assert.equal(resolveChannelProtocol('https://relay.example/v1/chat/completions', 'auto'), 'chat-completions')
  assert.equal(resolveChannelProtocol('https://relay.example/v1', 'images'), 'images')
  assert.equal(isGeminiGenerateContentUrl('https://relay.example/v1beta'), true)
  assert.equal(isGeminiGenerateContentUrl('https://relay.example/v1beta/models'), true)
  assert.equal(isGeminiGenerateContentUrl('https://relay.example/v1beta/openai'), false)
  assert.equal(isGeminiGenerateContentUrl('https://relay.example/v1beta/openai/images/generations'), false)
  assert.equal(isGeminiGenerateContentUrl('https://relay.example/v1'), false)
})

test('Gemini native text requests map aspect ratio and clarity into imageConfig', async t => {
  const calls = capture(t)
  const result = await generateImage(upstream, request)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://relay.example/v1beta/models/gemini-nano-banana-3:generateContent')
  assert.equal(calls[0].headers.authorization, 'Bearer test-key')
  assert.deepEqual(calls[0].body.contents, [{ role: 'user', parts: [{ text: 'a cat' }] }])
  assert.deepEqual(calls[0].body.generationConfig, {
    responseModalities: ['TEXT', 'IMAGE'],
    imageConfig: { aspectRatio: '16:9', imageSize: '4K' },
  })
  assert.equal(calls[0].body.model, undefined)
  assert.equal(result.images[0].b64, png)
  assert.equal(result.images[0].mime, 'image/png')
})

test('Gemini native normalizes /v1 roots, honors auto size/quality, and clamps per-model tiers', async t => {
  const calls = capture(t)
  await generateImage({ ...upstream, apiUrl: 'https://relay.example/v1' }, { ...request, size: 'auto', quality: 'auto' })
  assert.equal(calls.at(-1).url, 'https://relay.example/v1beta/models/gemini-nano-banana-3:generateContent')
  assert.deepEqual(calls.at(-1).body.generationConfig, { responseModalities: ['TEXT', 'IMAGE'] })
  await generateImage(upstream, { ...request, quality: '8k' })
  assert.equal(calls.at(-1).body.generationConfig.imageConfig.imageSize, '8K')
  // 2.5 Flash Image is 1K only; a relay asking for 8K must not receive 4K.
  await generateImage(upstream, { ...request, model: 'gemini-2.5-flash-image', quality: '8k' })
  assert.equal(calls.at(-1).body.generationConfig.imageConfig.imageSize, '1K')
  await generateImage(upstream, { ...request, model: 'gemini-3.1-flash-lite-image', quality: '4k' })
  assert.equal(calls.at(-1).body.generationConfig.imageConfig.imageSize, '1K')
  await generateImage(upstream, { ...request, model: 'gemini-3-pro-image', quality: '8k' })
  assert.equal(calls.at(-1).body.generationConfig.imageConfig.imageSize, '4K')
  await generateImage(upstream, { ...request, quality: '4K' })
  assert.equal(calls.at(-1).body.generationConfig.imageConfig.imageSize, '4K')
})

test('Gemini native official endpoints authenticate with x-goog-api-key', async t => {
  const calls = capture(t)
  await generateImage({ ...upstream, apiUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'official-key' }, request)
  assert.equal(calls[0].headers['x-goog-api-key'], 'official-key')
  assert.equal(calls[0].headers.authorization, undefined)
  await generateImage(upstream, request)
  assert.equal(calls.at(-1).headers.authorization, 'Bearer test-key')
  assert.equal(calls.at(-1).headers['x-goog-api-key'], undefined)
})

test('Gemini native edits send every reference as inlineData and fan out by count', async t => {
  const calls = capture(t)
  const result = await generateImage(upstream, { ...request, mode: 'edit', image, images: [image], n: 2 })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].body.contents[0].parts, [
    { text: 'a cat' },
    { inlineData: { mimeType: 'image/png', data: png } },
    { inlineData: { mimeType: 'image/png', data: png } },
  ])
  assert.equal(result.images.length, 2)
})

test('Gemini native reference limits follow the native model capability', () => {
  const channel = { apiUrl: 'https://relay.example/v1beta', protocol: 'gemini' }
  assert.equal(upstreamEditReferenceLimit('gemini-nano-banana-3', channel), 14)
  assert.equal(upstreamEditReferenceLimit('gemini-nano-banana-2.1', channel), 14)
  assert.equal(upstreamEditReferenceLimit('gemini-3-pro-image', channel), 14)
  assert.equal(upstreamEditReferenceLimit('gemini-2.5-flash-image', channel), 3)
  const fifteen = Array.from({ length: 14 }, () => image)
  assert.doesNotThrow(() => upstreamEditReferenceLimit('gemini-nano-banana-3', channel))
  return assert.rejects(
    generateImage(upstream, { ...request, mode: 'edit', image, images: fifteen }),
    error => error.code === 'edit-too-many-references',
  )
})

test('Gemini native reports block reasons and rejects masks', async t => {
  capture(t, { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] })
  await assert.rejects(
    generateImage(upstream, { ...request, prompt: 'x' }),
    error => error.code === 'upstream-empty' && error.message.includes('SAFETY'),
  )
  await assert.rejects(
    generateImage(upstream, { ...request, mode: 'edit', image, mask: image }),
    error => error.code === 'mask-unsupported',
  )
})

test('Chat protocol forwards Gemini image_config while other chat models keep the old body', async t => {
  const calls = capture(t, { choices: [{ message: { content: `![image](data:image/png;base64,${png})` } }] })
  const chat = { apiUrl: 'https://relay.example/v1', apiKey: 'test-key', protocol: 'chat-completions' }
  await generateImage(chat, { ...request, model: 'gemini-nano-banana-3', size: '16:9', quality: '2k' })
  assert.deepEqual(calls.at(-1).body.image_config, { aspect_ratio: '16:9', image_size: '2K' })
  await generateImage(chat, { ...request, model: 'gemini-nano-banana-3', size: 'auto', quality: 'auto' })
  assert.equal(calls.at(-1).body.image_config, undefined)
  await generateImage(chat, { ...request, model: 'gpt-image-2', size: '16:9', quality: '2k' })
  assert.equal(calls.at(-1).body.image_config, undefined)
})

test('Gemini native honours exact URLs and channel extras with explicit values winning', async t => {
  const calls = capture(t)
  await generateImage({ ...upstream, apiUrl: 'https://relay.example/v1beta/models/gemini-nano-banana-3:generateContent', apiUrlFull: true }, request)
  assert.equal(calls.at(-1).url, 'https://relay.example/v1beta/models/gemini-nano-banana-3:generateContent')
  await generateImage({
    ...upstream,
    extraBody: { thinking_level: 'high', imageConfig: { aspectRatio: '21:9', imageSize: '2K' } },
  }, { ...request, size: '16:9', quality: '4k' })
  assert.equal(calls.at(-1).body.thinking_level, 'high')
  assert.deepEqual(calls.at(-1).body.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '4K' })
  // A nested generationConfig.imageConfig keeps its sibling fields; explicit
  // request values replace only the same keys.
  await generateImage({
    ...upstream,
    extraBody: { generationConfig: { imageConfig: { aspectRatio: '21:9', imageSize: '2K', personGeneration: 'ALLOW_ADULT' } } },
  }, { ...request, size: '16:9', quality: '4k' })
  assert.deepEqual(calls.at(-1).body.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '4K', personGeneration: 'ALLOW_ADULT' })
})

test('Gemini native strips a models/ prefix from a catalog alias', async t => {
  const calls = capture(t)
  await generateImage(upstream, { ...request, model: 'models/gemini-nano-banana-3' })
  assert.equal(calls.at(-1).url, 'https://relay.example/v1beta/models/gemini-nano-banana-3:generateContent')
})
