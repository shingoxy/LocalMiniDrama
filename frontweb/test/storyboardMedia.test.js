import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveSbFirstImageRecord } from '../src/utils/storyboardMedia.js'

test('resolveSbFirstImageRecord prefers bound id, then storyboard_first, then untyped fallback, never last frame', () => {
  const firstBound = { id: 10, status: 'completed', frame_type: 'storyboard_first', image_url: '/static/bound.png' }
  const firstTyped = { id: 11, status: 'completed', frame_type: 'storyboard_first', image_url: '/static/typed.png' }
  const untyped = { id: 12, status: 'completed', frame_type: null, image_url: '/static/untyped.png' }
  const lastOnly = { id: 13, status: 'completed', frame_type: 'storyboard_last', image_url: '/static/last.png' }

  assert.equal(
    resolveSbFirstImageRecord({ id: 1, first_frame_image_id: 10 }, { 1: [lastOnly, untyped, firstTyped, firstBound] }),
    firstBound
  )
  assert.equal(
    resolveSbFirstImageRecord({ id: 1, first_frame_image_id: null }, { 1: [lastOnly, untyped, firstTyped] }),
    firstTyped
  )
  assert.equal(
    resolveSbFirstImageRecord({ id: 1, first_frame_image_id: null }, { 1: [lastOnly, untyped] }),
    untyped
  )
  assert.equal(
    resolveSbFirstImageRecord({ id: 1, first_frame_image_id: null }, { 1: [lastOnly] }),
    null
  )
})
