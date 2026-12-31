import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// 验证全剧角色提取任务使用 drama 级作用域键（episodeId=0/resourceId=0），切集不丢 loading
const source = readFileSync(new URL('../src/composables/useGenerationTaskSync.js', import.meta.url), 'utf8')
  .replace(/^import .*\r?\n/gm, '')
  .replace(/^export /gm, '')
const helpers = vm.runInNewContext(
  `${source}\n({ buildExtractTaskMeta, isEpisodeExtractRunning, isDramaExtractRunning })`,
  { GEN_RESOURCE: { EXTRACT_CHARACTERS: 'extract_characters' } }
)

test('whole-drama character extraction meta uses drama scope and full-drama label', () => {
  const store = {
    drama: { title: '陈皮皮的斗争', episodes: [{ id: 9, episode_number: 1 }] },
    currentEpisode: { id: 9, episode_number: 1 },
  }
  const meta = helpers.buildExtractTaskMeta(store, 8, null, 'extract_characters', '提取角色')
  assert.equal(meta.dramaId, 8)
  assert.equal(meta.episodeId, 0)
  assert.equal(meta.resourceId, 0)
  assert.equal(meta.scope, 'drama')
  assert.equal(meta.label, '陈皮皮的斗争 · 全剧 提取角色')
  assert.equal(meta.label.includes('第'), false)
})

test('episode meta remains unchanged for other per-episode extraction tasks', () => {
  const store = { drama: { title: 'Demo', episodes: [{ id: 9, episode_number: 1 }] }, currentEpisode: { id: 9, episode_number: 1 } }
  const meta = helpers.buildExtractTaskMeta(store, 8, 9, 'extract_scenes', '提取场景')
  assert.equal(meta.episodeId, 9)
  assert.equal(meta.resourceId, 9)
  assert.equal(meta.scope, 'episode')
  assert.equal(meta.label, 'Demo · 第1集 提取场景')
})

test('drama extraction running check survives episode switching; episode check stays isolated', () => {
  const calls = []
  const genStore = {
    isRunning(q) { calls.push(q); return q.episodeId === 0 && q.resourceId === 0 },
  }
  assert.equal(helpers.isDramaExtractRunning(genStore, 8, 'extract_characters'), true)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { dramaId: 8, episodeId: 0, resourceType: 'extract_characters', resourceId: 0 })
  assert.equal(helpers.isEpisodeExtractRunning(genStore, 8, 9, 'extract_characters'), false)
})
