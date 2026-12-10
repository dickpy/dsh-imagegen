import assert from 'node:assert/strict'
import test from 'node:test'
import { generateImage } from '../src/engine.ts'
import { clearDiagnostics, listDiagnostics } from '../src/diagnostics-store.ts'
import { describeModel, imageRatiosFor, isLikelyImageModelId } from '../src/model-catalog.ts'
import { DEFAULT_IMAGE_MODELS } from '../src/image-models.ts'
import { EDIT_REFERENCE_TOTAL_BYTES, MAX_EDIT_REFERENCES } from '../src/edit-reference-policy.ts'

const relay = { apiUrl: 'https://relay.example/v1', apiKey: 'test-key' }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const image = `data:image/png;base64,${png}`
const request = { mode: 'text', model: 'my-alias', upstream: 'google/gemini-nano-banana-2.1', prompt: 'a cat', size: '9:16', quality: '2k', n: 1, detail: '' }

function capture(t) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, body: init.body instanceof FormData ? init.body : JSON.parse(init.body) })
    return Response.json({ data: [{ b64_json: png }] })
  })
  return calls
}

test('relay names, aliases and pinned variants select a family without changing the wire model ID', async t => {
  const calls = capture(t)
  const nano = ['nano-banana-2.1', 'nano-banana-2.1:white', 'google/gemini-nano-banana-2.1#pin', 'providers/google/gemini-3.1-flash-image-preview']
  for (const id of nano) {
    assert.equal(describeModel(id).family, 'nanobanana', id)
    assert.equal(isLikelyImageModelId(id), true, id)
    assert.equal(imageRatiosFor(id).length, 14, id)
    for (const [size, quality] of [['9:16', '2k'], ['4:3', '1k'], ['21:9', '1k'], ['1:8', '4k']]) {
      await generateImage(relay, { ...request, upstream: id, size, quality })
      assert.deepEqual(calls.at(-1).body, {
        model: id, prompt: request.prompt, aspect_ratio: size, image_size: quality.toUpperCase(), response_format: 'b64_json',
      })
    }
  }
  assert.ok(!imageRatiosFor('google/gemini-3-pro-image').includes('1:8'))
  assert.ok(imageRatiosFor('google/gemini-3-pro-image').includes('4:5'))
  assert.ok(!imageRatiosFor('openai/gpt-image-2.6-flare').includes('4:5'))
  assert.equal(isLikelyImageModelId('google/gemini-3.1-pro'), false)

  for (const [id, family, field, value] of [
    ['openai/gpt-image-2.6-flare:pin', 'gpt-image', 'size', '1440x2560'],
    ['bytedance-seed/doubao-seedream-5-5', 'seedream', 'response_format', 'url'],
    ['x-ai/grok-imagine-image-2.0', 'grok', 'resolution', '2k'],
  ]) {
    assert.equal(describeModel(id).family, family)
    await generateImage(relay, { ...request, upstream: id })
    assert.equal(calls.at(-1).body.model, id)
    assert.equal(calls.at(-1).body[field], value)
  }
})

test('Nano Banana 3 aliases expose 14 ratios, 8K and keep the wire model ID', async t => {
  const calls = capture(t)
  const ids = [
    'nanobanana3',
    'nano-banana-3',
    'gemini-nano-banana-3',
    'google/gemini-nano-banana-3',
    'runware/google-gemini-nano-banana-3',
    'google-gemini-nano-banana-3-preview',
  ]
  for (const id of ids) {
    const entry = describeModel(id)
    assert.equal(entry.family, 'nanobanana', id)
    assert.equal(entry.label, 'Nano Banana 3', id)
    assert.deepEqual(entry.qualityTiers, ['1K', '2K', '4K', '8K'], id)
    assert.equal(imageRatiosFor(id).length, 14, id)
    assert.ok(imageRatiosFor(id).includes('8:1'), id)
    for (const [size, quality] of [['8:1', '8k'], ['4:5', '4k'], ['21:9', '2k']]) {
      await generateImage(relay, { ...request, upstream: id, size, quality })
      assert.deepEqual(calls.at(-1).body, {
        model: id, prompt: request.prompt, aspect_ratio: size, image_size: quality.toUpperCase(), response_format: 'b64_json',
      })
    }
  }
  // Older Nano Banana models cap the new tier at the highest tier they document.
  await generateImage(relay, { ...request, upstream: 'nanobanana2', quality: '8k' })
  assert.equal(calls.at(-1).body.image_size, '4K')
  assert.ok(DEFAULT_IMAGE_MODELS.includes('nanobanana3'))
})

test('Nano Banana 3 edits order up to 14 references and reject a fifteenth', async t => {
  const calls = capture(t)
  const refs = Array.from({ length: 14 }, () => image)
  await generateImage(relay, {
    ...request, upstream: 'google/gemini-nano-banana-3', mode: 'edit', image: refs[0], images: refs.slice(1), size: '4:5', quality: '8k',
  })
  const { url, body } = calls.at(-1)
  assert.equal(url, 'https://relay.example/v1/images/edits')
  assert.equal(body.getAll('image[]').length, 14)
  assert.deepEqual(body.getAll('image[]').map(file => file.name).slice(0, 2), ['reference-0.png', 'reference-1.png'])
  assert.equal(body.get('aspect_ratio'), '4:5')
  assert.equal(body.get('image_size'), '8K')
  await assert.rejects(generateImage(relay, {
    ...request, upstream: 'google/gemini-nano-banana-3', mode: 'edit', image: refs[0], images: [...refs.slice(1), image],
  }), { code: 'edit-too-many-references' })
  await assert.rejects(generateImage(relay, {
    ...request, upstream: 'nanobanana2', mode: 'edit', image: refs[0], images: [image],
  }), { code: 'edit-too-many-references' })
  assert.equal(calls.length, 1, 'over-limit references never reach the provider')
})

test('edit references allow a 30 MiB total and up to 14 model references', () => {
  assert.equal(EDIT_REFERENCE_TOTAL_BYTES, 30 * 1024 * 1024)
  assert.equal(MAX_EDIT_REFERENCES, 14)
})

test('the generic Images relay uses distinct pixel sizes for distinct ratios', async t => {
  const calls = capture(t)
  for (const ratio of ['1:1', '3:4', '4:3', '9:16', '2:3', '3:2', '16:9', '21:9']) {
    await generateImage(relay, { ...request, upstream: 'relay/unclassified-model', size: ratio })
    const [width, height] = calls.at(-1).body.size.split('x').map(Number)
    const [x, y] = ratio.split(':').map(Number)
    assert.equal(width * y, height * x, ratio)
  }
  await generateImage(relay, { ...request, upstream: 'alibaba/qwen-image-3.0' })
  assert.equal(calls.at(-1).url, 'https://relay.example/v1/images/generations')
})

test('channel extraBody applies to JSON and multipart, and explicit tool fields take precedence', async t => {
  const calls = capture(t)
  const extraBody = { resolution: '2K', image_size: null, aspect_ratio: '4:5', watermark: false, options: { flags: [true, false] } }
  const channel = { ...relay, extraBody }

  await generateImage(channel, request)
  assert.deepEqual(calls.at(-1).body, {
    model: request.upstream, prompt: request.prompt, aspect_ratio: '4:5', resolution: '2K', response_format: 'b64_json', watermark: false, options: { flags: [true, false] },
  })
  await generateImage(channel, { ...request, mode: 'edit', image })
  const { body: form, url } = calls.at(-1)
  assert.equal(url, 'https://relay.example/v1/images/edits')
  assert.ok(form instanceof FormData)
  assert.equal(form.get('model'), request.upstream)
  assert.equal(form.get('image_size'), null)
  assert.deepEqual(Buffer.from(await form.get('image').arrayBuffer()), Buffer.from(png, 'base64'))
  assert.deepEqual(form.getAll('aspect_ratio'), ['4:5'])
  assert.equal(form.get('resolution'), '2K')
  assert.equal(form.get('watermark'), 'false')
  assert.deepEqual(JSON.parse(form.get('options')), { flags: [true, false] })

  await generateImage(channel, { ...request, quality: '4k', toolOverrides: ['size', 'quality'] })
  assert.equal(calls.at(-1).body.aspect_ratio, '9:16')
  assert.equal(calls.at(-1).body.image_size, '4K')
  for (const extraBody of [{ model: 'different' }, { image: 'other' }, { n: 10 }, { 'image[]': 'other' }, JSON.parse('{"options":{"__proto__":{}}}')]) {
    await assert.rejects(generateImage({ ...relay, extraBody }, request), { code: 'invalid-extra-image-body' })
  }
  assert.equal(calls.length, 3)
})

test('an upstream error echoing custom fields keeps their values out of errors and diagnostics', async t => {
  const value = 'PRIVATE-RELAY-OPTION'
  clearDiagnostics()
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: `Invalid: ${value}` } }, { status: 400 }))
  await assert.rejects(generateImage({ ...relay, extraBody: { routing: value } }, request), error => {
    assert.equal(error.code, 'upstream-rejected')
    assert.equal(error.status, 400)
    assert.ok(!error.message.includes(value))
    return true
  })
  assert.equal(listDiagnostics().length, 1)
  assert.ok(!JSON.stringify(listDiagnostics()).includes(value))
})

test('generic multipart edit sends ten ordered references and blocks an eleventh without upstream calls', async t => {
  const calls = capture(t)
  const edit = { ...request, upstream: 'gpt-image-2', mode: 'edit', image, images: Array(9).fill(image), mask: image }
  await generateImage(relay, edit)
  const { url, body } = calls.at(-1)
  assert.equal(url, 'https://relay.example/v1/images/edits')
  assert.deepEqual(body.getAll('image[]').map(file => file.name), Array.from({ length: 10 }, (_, i) => `reference-${i}.png`))
  assert.equal(body.get('mask').name, 'mask.png')
  await assert.rejects(generateImage(relay, { ...edit, images: Array(10).fill(image) }), { code: 'edit-too-many-references' })
  await assert.rejects(generateImage(relay, { ...edit, upstream: 'grok-imagine-image', images: [image], mask: undefined }), { code: 'edit-too-many-references' })
  assert.equal(calls.length, 1)
})

test('opt-in #117 edit calls generations with owned JSON image and configurable provider fields', async t => {
  const calls = capture(t)
  const upstream = { ...relay, editViaGenerations: true }
  const edit = { ...request, upstream: 'relay/custom-image', mode: 'edit', image, size: '1:1' }
  await generateImage(upstream, edit)
  assert.deepEqual(calls.at(-1), { url: 'https://relay.example/v1/images/generations', body: {
    model: edit.upstream, prompt: edit.prompt, image, image_size: '1024x1024', num_inference_steps: 20, guidance_scale: 7.5,
  } })
  await generateImage({ ...upstream, apiUrl: 'https://relay.example/custom/image', apiUrlFull: true,
    extraBody: { image_size: 'square_hd', num_inference_steps: 30, guidance_scale: null } }, edit)
  assert.deepEqual(calls.at(-1), { url: 'https://relay.example/custom/image', body: {
    model: edit.upstream, prompt: edit.prompt, image, image_size: 'square_hd', num_inference_steps: 30,
  } })
  await assert.rejects(generateImage(upstream, { ...edit, mask: image }), { code: 'mask-unsupported' })
  await assert.rejects(generateImage(upstream, { ...edit, images: [image] }), { code: 'edit-too-many-references' })
  assert.equal(calls.length, 2, 'unsupported masks and image counts never reach the provider')
  await generateImage(upstream, { ...edit, mode: 'text', image: undefined })
  assert.equal(calls.at(-1).body.image, undefined)
  assert.equal(calls.at(-1).body.num_inference_steps, undefined, 'JSON edits do not change normal generation defaults')
})
