function runStorageBenchmark(png, label, namespace) {
  const app = getApp()
  const job = { label, groups: [], networkRequests: 0 }
  app._storageBenchmark = job
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const appPage = () => getCurrentPages().slice(-1)[0]
  const raw = page => page.state ? page.state() : page.data
  const rect = (scope, selector) => new Promise(resolve => {
    wx.createSelectorQuery().in(scope).select(selector).boundingClientRect(resolve).exec()
  })
  const call = (method, args) => new Promise((resolve, reject) => wx[method]({ ...args, success: resolve, fail: reject }))
  async function until(poll, description) {
    const deadline = Date.now() + 12000
    do {
      const result = await poll()
      if (result) return result
      await pause(12)
    } while (Date.now() < deadline)
    throw Error('Timeout: ' + description)
  }

  async function seed(runtime, count) {
    const db = await runtime.open()
    await db.io.write('photos/react-bench.png', new Uint8Array(wx.base64ToArrayBuffer(png)))
    const locations = [{ id: 1, name: '合成收纳位置' }, { id: 2, name: '合成移动目标' }]
    const items = Array.from({ length: count }, (_, index) => ({
      id: index + 1, revision: 1, name: '合成物品 ' + String(index + 1).padStart(3, '0'),
      category: '日用品', icon_type: 'other', purchase_date: '2026-01-01', purchase_cents: 100,
      notes: '', status: 'active', storage_location_id: 1, cover_mode: index < 6 ? 'photo' : 'icon',
      photo_key: index < 6 ? 'react-bench.png' : null,
      thumb_key: index < 6 ? 'react-bench.png' : null,
    }))
    await db.store.transaction(tx => {
      tx.set('storage_locations', locations)
      tx.set('items', items)
    })
  }

  const phase = () => ({ updates: 0, bytes: 0, queries: [] })
  async function sample(runtime, count, first) {
    const row = { first, phases: { open: phase(), photo: phase(), search: phase(), move: phase() } }
    job.sample = row
    job.phase = 'open'
    const started = Date.now()
    await call('navigateTo', { url: '/pages/storage-locations/index?locationId=1' })
    const page = appPage()
    const react = label !== 'native'
    const component = () => react ? page.selectComponent('#storage-react') : page
    await until(() => react ? component()?.data?.root?.cn?.length : page, 'component mount')
    row.mountMs = Date.now() - started
    const model = () => react ? page.data.storageReactProps.model : raw(page)
    const rows = count ? (react ? '.sl-row' : '.stored-item') : (react ? '.sl-empty' : '.empty')
    await until(() => model().ready && !model().loading && model().shownItems.length === count &&
      rect(component(), rows), 'first visible list')
    row.firstListMs = Date.now() - started
    row.thumbnailMs = null
    if (count) {
      job.phase = 'photo'
      const src = await until(() => raw(page).photoPaths[1], 'thumbnail file')
      await call('getImageInfo', { src })
      await until(() => rect(component(), react ? '.sl-photo' : '.stored-photo'), 'thumbnail layout')
      row.thumbnailMs = Date.now() - started
    }

    function emit(type, fields = {}) {
      if (react) return page.data.storageReactProps.onIntent({ version: 1, viewEpoch: model().viewEpoch, type, ...fields })
      if (type === 'search-items') return page.searchItems({ detail: { value: fields.value } })
      if (type === 'start-selection') return page.beginSelect()
      if (type === 'tap-item') return page.tapItem({ currentTarget: { dataset: { id: fields.id } } })
      if (type === 'clear-selected') return page.clearSelected()
    }
    job.phase = 'search'
    const searchStarted = Date.now()
    await emit('search-items', { value: '合成物品 001' })
    await until(() => model().itemQuery && model().shownItems.length === (count ? 1 : 0) &&
      rect(component(), rows), 'search render')
    row.searchMs = Date.now() - searchStarted

    row.moveMs = null
    if (count) {
      job.phase = 'move'
      const moveStarted = Date.now()
      await emit('start-selection')
      await until(() => model().selecting, 'selection view')
      await emit('tap-item', { id: 1 })
      await until(() => model().chosenCount === 1, 'selected row')
      await emit('clear-selected')
      await until(() => model().ready && !model().busy && model().shownItems.length === 0, 'moved row')
      row.moveMs = Date.now() - moveStarted
      job.sample = null
      const latest = await runtime.request('/items/1')
      if (latest.storage_location_id !== null) throw Error('The move did not reach local storage')
      await runtime.request('/storage-locations/assign', {
        method: 'POST', data: { storage_location_id: 1, items: [{ id: 1, revision: latest.revision }] },
      })
    }
    job.sample = null
    await call('navigateBack', { delta: 1 })
    return row
  }

  async function measure() {
    await app.ensureSession()
    const runtime = app._localRuntime
    const db = await runtime.open()
    if (!/^(native|before|after)-[a-z0-9]+$/.test(namespace) ||
        !db.io.root.startsWith(wx.env.USER_DATA_PATH + '/' + namespace + '-catpaw-data-')) {
      throw Error('The simulator does not use the isolated benchmark data directory')
    }
    const original = runtime.request
    const originalModal = wx.showModal
    const blocked = ['request', 'login', 'uploadFile', 'downloadFile', 'requestPayment', 'requestVirtualPayment']
    const transport = blocked.map(name => wx[name])
    blocked.forEach(name => { wx[name] = options => {
      job.networkRequests++
      options?.fail?.({ errMsg: 'Benchmark runs offline' })
    } })
    wx.showModal = options => setTimeout(() => options.success({ confirm: true }), 0)
    runtime.request = function (route, options) {
      const request = original(route, options)
      const stamp = job.sample?.phases[job.phase]
      if (stamp && (route === '/storage-locations' || /^\/items(?:\/\d+)?$/.test(route))) {
        const start = Date.now()
        const report = () => stamp.queries.push({ route: route.replace(/\/\d+$/, '/:id'), ms: Date.now() - start })
        request.then(report, report)
      }
      return request
    }
    try {
      for (const count of [0, 60, 300]) {
        await seed(runtime, count)
        const group = { count, samples: [] }
        job.groups.push(group)
        for (let run = 0; run <= 10; run++) {
          group.samples.push(await sample(runtime, count, run === 0))
        }
      }
      job.complete = true
    } finally {
      runtime.request = original
      wx.showModal = originalModal
      blocked.forEach((name, index) => { wx[name] = transport[index] })
      job.sample = null
    }
  }

  measure().catch(error => { job.error = String(error?.errMsg || error?.message || error) })
  return { started: true, label }
}
