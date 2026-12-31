import test from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveSbFirstImageRecord,
  hasStoryboardVideo,
  resolveSbVideoRecord,
  videoRecordUrl,
} from '../src/utils/storyboardMedia.js'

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

test('a storyboard image alone must not skip canvas video generation', () => {
  const sb = { id: 2, local_path: 'images/first.png' }
  assert.equal(hasStoryboardVideo(sb, {}), false)
  assert.equal(resolveSbVideoRecord(sb, {}), null)
})

test('an image path cannot shadow a playable video URL', () => {
  const sb = { id: 2, local_path: 'images/first.png', video_url: 'https://example.org/clip.mp4' }
  assert.equal(videoRecordUrl(resolveSbVideoRecord(sb, {})), sb.video_url)
})

test('keeps legacy local video paths and completed video history', () => {
  const sb = { id: 2, local_path: 'videos/clip.MP4' }
  assert.equal(videoRecordUrl(resolveSbVideoRecord(sb, {})), '/static/videos/clip.MP4')
  const record = { status: 'completed', local_path: 'videos/latest.webm' }
  assert.equal(resolveSbVideoRecord(sb, { 2: [record] }), record)
})
