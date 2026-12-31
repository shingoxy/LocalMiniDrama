import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveEpisodeScriptText } from '../src/utils/episodeScriptText.js'

test('description 非空时优先于 script_content', () => {
  assert.equal(
    resolveEpisodeScriptText({ description: '新的正文', script_content: '旧正文' }),
    '新的正文'
  )
})

test('description 为空白时回退到 script_content', () => {
  assert.equal(
    resolveEpisodeScriptText({ description: '  \n ', script_content: '旧正文' }),
    '旧正文'
  )
})

test('两个字段都为空或剧集为空时返回空字符串', () => {
  assert.equal(resolveEpisodeScriptText({ description: null, script_content: null }), '')
  assert.equal(resolveEpisodeScriptText(null), '')
})
