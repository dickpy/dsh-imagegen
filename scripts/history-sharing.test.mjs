import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { makeRoutes } from '../lib/index.js'
import { historyHeatmap, historyStats } from '../src/client/history-stats.ts'
import { SHARE_PROBE_IMAGE } from '../src/image-share.ts'

test('stats count saved outputs in local calendar buckets across month boundaries', () => {
  const record = (month, day, count, hour = 12) => ({
    createdAt: new Date(2026, month, day, hour).getTime(), images: Array(count).fill({ mime: 'image/png' }), n: 100,
  })
  const today = new Date(2026, 10, 3, 13)
  const entries = [record(9, 27, 8), record(9, 28, 1), record(10, 1, 3), record(10, 1, 2), record(10, 3, 2), record(10, 3, 7, 20)]
  const week = historyStats(entries, 'week', today)
  const month = historyStats(entries, 'month', today)
  assert.deepEqual(week.days.map(day => day.date.getDate()), [28, 29, 30, 31, 1, 2, 3])
  assert.deepEqual(week.days.map(day => day.count), [1, 0, 0, 0, 5, 0, 2])
  assert.deepEqual([week.total, week.activeDays, week.peak], [8, 3, 5])
  assert.deepEqual(month.days.map(day => day.count), [5, 0, 2])
  assert.deepEqual([month.total, month.activeDays, month.peak], [7, 2, 5])
  assert.deepEqual(historyStats([], 'week', today).days.map(day => day.count), Array(7).fill(0))
})

test('heatmap spans 12 Monday-to-Sunday weeks and buckets images by local day', () => {
  const record = (month, day, count) => ({ createdAt: new Date(2026, month, day, 12).getTime(), images: Array(count).fill({ mime: 'image/png' }) })
  const today = new Date(2026, 10, 29, 13)
  const heatmap = historyHeatmap([record(10, 29, 3), record(10, 28, 2), record(8, 1, 1)], today)
  assert.equal(heatmap.weeks.length, 12)
  assert.equal(heatmap.weeks.flat().length, 84)
  assert.equal(heatmap.weeks[11][6].date.getDate(), 29)
  assert.equal(heatmap.weeks[11][6].count, 3)
  assert.equal(heatmap.weeks[11][5].count, 2)
  assert.equal(heatmap.total, 5, 'entries outside the 12-week window are ignored')
  assert.equal(heatmap.peak, 3)
})

test('sharing only sends the selected raster, keeps the key off the wire response, and uses the configured expiry', async t => {
  let key = 'fixture-key'
  let viewer = 'https://ibb.co/test'
  const outbound = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    outbound.push({ url, options })
    return Response.json({ success: true, data: { url_viewer: viewer, delete_url: 'https://ibb.co/delete/secret' } })
  })
  const routes = makeRoutes({
    settings: { describe: () => [], mutate: async () => {} },
    resolve: () => ({ apiUrl: '', apiKey: '' }),
    resolveShareKey: () => key,
  })
  const invoke = async (operation, data = SHARE_PROBE_IMAGE, headers = {}) => {
    const route = routes.find(row => row.path.endsWith(`/share/${operation}`))
    const request = Object.assign(Readable.from([data]), {
      headers: { host: 'localhost:3000', 'content-type': 'image/png', ...headers },
      socket: { remoteAddress: '127.0.0.1' }, method: 'POST',
    })
    let status, body
    await route.handler(request, { writeHead(value) { status = value }, end(value) { body = JSON.parse(value) } })
    return { status, body }
  }

  assert.equal((await invoke('upload', Buffer.from('not an image'))).status, 415)
  assert.equal((await invoke('upload', SHARE_PROBE_IMAGE, { origin: 'https://other.example' })).status, 403)
  assert.equal(outbound.length, 0)
  assert.deepEqual(await invoke('upload'), { status: 200, body: { ok: true, link: viewer } })
  assert.equal(outbound[0].url.origin, 'https://api.imgbb.com')
  assert.equal(outbound[0].url.searchParams.get('key'), key)
  assert.equal(outbound[0].url.searchParams.get('expiration'), '86400')
  assert.deepEqual([...outbound[0].options.body.keys()], ['image'])
  assert.deepEqual(Buffer.from(await outbound[0].options.body.get('image').arrayBuffer()), SHARE_PROBE_IMAGE)
  assert.deepEqual(await invoke('test'), { status: 200, body: { ok: true } })
  assert.equal(outbound[1].url.searchParams.get('expiration'), '60')

  viewer = 'http://untrusted.example/redirect'
  const failure = await invoke('upload')
  assert.equal(failure.status, 502)
  assert.equal(failure.body.code, 'share-upload-failed')
  assert.ok(!JSON.stringify(failure).includes(key))
  key = ''
  assert.equal((await invoke('upload')).body.code, 'share-key-missing')
  assert.equal(outbound.length, 3)
})
