function createThumbnailBatch(cache, update, current) {
  const visible = new Map()
  const completed = new Map()
  let timer

  function flush() {
    timer = undefined
    const patch = {}
    for (const [id, result] of completed) {
      if (visible.get(id) === result.owner) patch['photoPaths.' + id] = result.path
    }
    completed.clear()
    if (current() && Object.keys(patch).length) update(patch)
  }

  function show(items, state) {
    const wanted = new Map(items.filter(item => item.photo_url && item.cover_mode !== 'icon').map(item => [item.id, item]))
    let removed = false
    for (const [id, owner] of visible) {
      const row = wanted.get(id)
      if (row && row.photo_version === owner.version) continue
      visible.delete(id)
      completed.delete(id)
      cache.release(owner)
      removed = true
    }
    if (removed) {
      const keep = value => Object.fromEntries(Object.entries(value).filter(([id]) => visible.has(Number(id))))
      update({ photoPaths: keep(state.photoPaths), photoErrors: keep(state.photoErrors) })
    }
    for (const [id, item] of wanted) {
      if (visible.has(id)) continue
      const owner = { version: item.photo_version }
      visible.set(id, owner)
      cache.load(item, owner, 'thumb').then(path => {
        if (!path || !current() || visible.get(id) !== owner) return
        completed.set(id, { owner, path })
        if (timer === undefined) timer = setTimeout(flush, 16)
      }).catch(() => { /* The category icon remains available. */ })
    }
  }

  function clear() {
    clearTimeout(timer)
    timer = undefined
    for (const owner of visible.values()) cache.release(owner)
    visible.clear()
    completed.clear()
  }

  return { show, clear }
}

module.exports = { createThumbnailBatch }
