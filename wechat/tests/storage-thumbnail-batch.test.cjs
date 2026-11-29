const test = require('node:test')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { createThumbnailBatch } = require('../miniprogram/pages/storage-locations/thumbnail-batch')

test('thumbnail batch retains matching rows and rejects old jobs after filtering or version changes', async () => {
  const pending = [], patches = [], released = []
  const cache = {
    load(item, owner) { return new Promise(resolve => pending.push({ item, owner, resolve })) },
    release(owner) { released.push(owner) },
  }
  const state = { photoPaths: {}, photoErrors: {} }
  const batch = createThumbnailBatch(cache, patch => {
    patches.push(patch)
    if (patch.photoPaths) state.photoPaths = patch.photoPaths
    if (patch.photoErrors) state.photoErrors = patch.photoErrors
    for (const [key, value] of Object.entries(patch)) {
      if (key.startsWith('photoPaths.')) state.photoPaths[key.split('.')[1]] = value
    }
  }, () => true)
  const photo = (id, photo_version = 'v1') => ({ id, photo_version, photo_url: '/photo' })
  batch.show([photo(1), photo(2), photo(3)], state)
  pending[1].resolve('/two')
  pending[2].resolve('/three')
  await delay(35)
  assert.deepEqual(patches, [{ 'photoPaths.2': '/two', 'photoPaths.3': '/three' }])
  batch.show([photo(1, 'v2'), photo(2)], state)
  assert.equal(pending.length, 4)
  assert.deepEqual(state.photoPaths, { 2: '/two' })
  assert.ok(released.includes(pending[0].owner))
  pending[0].resolve('/old')
  pending[3].resolve('/new')
  await delay(35)
  assert.deepEqual(state.photoPaths, { 1: '/new', 2: '/two' })
  batch.clear()
  assert.ok(released.includes(pending[1].owner))
})
