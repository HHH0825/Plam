'use strict'
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { Store } = require('../miniprogram/local-core/store')
const { Business } = require('../miniprogram/local-core/business')
const { snapshot, readSnapshot } = require('../miniprogram/pages/local-data/lib/snapshot')
const { exportBackup, inspectBackup } = require('../miniprogram/pages/local-data/lib/backup')
const { check, measure } = require('./package-sizes.cjs')

const root = path.resolve(__dirname, '../..')
const builds = path.join(root, 'test-results/local-builds')
const pageConfig = 'pages/storage-locations/index.json'
const seedName = 'catpaw-android-fixture.zip'
const invalidName = 'catpaw-android-invalid.zip'
const sampleMonth = '2026-11'
const sampleDay = `${sampleMonth}-15`
const clock = () => Date.parse(`${sampleDay}T12:00:00Z`)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const readJson = async name => JSON.parse(await fs.readFile(name, 'utf8'))
const writeJson = (name, value) => fs.writeFile(name, JSON.stringify(value, null, 2) + '\n')

async function prepareProject(output, label, variant, title) {
  const directory = path.join(output, label)
  const manifest = await readJson(path.join(builds, `${variant}-manifest.json`))
  const files = []
  for (const row of manifest.files) {
    const bytes = await fs.readFile(path.join(builds, variant, row.name))
    assert.equal(hash(bytes), row.sha256, `${variant}/${row.name}`)
    const destination = path.join(directory, row.name)
    await fs.mkdir(path.dirname(destination), { recursive: true })
    let final = bytes
    if (row.name === pageConfig) {
      final = Buffer.from(JSON.stringify({ ...JSON.parse(bytes), navigationBarTitleText: title }))
    }
    await fs.writeFile(destination, final)
    files.push({ name: row.name, bytes: final.length, sha256: hash(final) })
  }
  assert.equal((await readJson(path.join(directory, 'project.config.json'))).appid, 'touristappid')
  const app = await readJson(path.join(directory, 'app.json'))
  const packages = measure(files, app)
  check(packages)
  return { directory: label, title, variant, pages: manifest.pages, packages, files }
}

function memoryFiles() {
  const files = new Map()
  return {
    async mkdir() {},
    async list() { return [...files.keys()].filter(name => !name.includes('/')) },
    async read(name) { return files.get(name)?.slice() ?? null },
    async readRange(name, offset, length) { return files.get(name).slice(offset, offset + length) },
    async size(name) { return files.get(name).length },
    async write(name, bytes) { files.set(name, new Uint8Array(bytes)) },
    async append(name, bytes) { files.set(name, Buffer.concat([files.get(name), bytes])) },
    async rename(from, to) { files.set(to, files.get(from)); files.delete(from) },
  }
}

async function prepareFixture(output) {
  const io = memoryFiles()
  let serial = 0
  const store = await new Store(io, { clock, id: () => `fixture-${++serial}` }).open()
  await store.transaction(tx => tx.set('settings', [{
    id: 'current', user: { id: 1, username: '合成测试用户', avatar_key: 'sprout' },
    created_at: new Date(clock()).toISOString(), ledger_enabled: false,
    appearance: { revision: 0, theme: 'default', template: 'default', sticker: '' },
  }]))
  const api = new Business(store, { clock })
  const post = (route, data, revision) => api.request(route, { method: 'POST', data, revision })
  const drawer = await post('/storage-locations', { name: '合成书桌抽屉' })
  const cabinet = await post('/storage-locations', { name: '合成收纳柜' })
  for (let index = 1; index <= 60; index++) {
    await post('/items', {
      name: `合成物品 ${String(index).padStart(3, '0')}`, category: '日用品', purchase_date: sampleDay,
      purchase_price: '10.00', icon_type: 'other',
      storage_location_id: index <= 50 ? drawer.id : index <= 55 ? cabinet.id : null,
    })
  }
  const photoNames = ['photo-android-a.png', 'photo-android-b.png']
  const assets = ['brand/paw-ledger-mark.png', 'purchase-entry/storage.png']
  for (const [index, name] of photoNames.entries()) {
    await io.write(`photos/${name}`, await fs.readFile(path.join(__dirname, '../miniprogram/assets', assets[index])))
  }
  await store.transaction(async tx => {
    const items = await tx.get('items')
    for (const [index, name] of photoNames.entries()) {
      Object.assign(items[index], { cover_mode: 'photo', photo_key: name, thumb_key: name })
    }
    tx.set('items', items)
  })
  await post('/ledger/settings', {})
  const expense = await post('/ledger/entries', {
    kind: 'expense', amount: '48.00', occurred_on: sampleDay, category: 'food', name: '合成餐饮',
  })
  await post('/ledger/entries', {
    kind: 'income', amount: '100.00', occurred_on: sampleDay, category: 'other', name: '合成收入',
  })
  await post(`/ledger/entries/${expense.id}/refunds`, {
    amount: '8.00', occurred_on: sampleDay, name: '合成退款',
  }, expense.revision)

  const snap = await snapshot(store, io)
  const manifest = await exportBackup(io, seedName, snap.files, { createdAt: new Date(clock()).toISOString() })
  const restoredIO = memoryFiles()
  const restored = await readSnapshot(await inspectBackup(io, seedName), restoredIO)
  const recovered = await new Store(restoredIO, { clock, id: () => 'restored' }).open()
  await recovered.transaction(tx => {
    for (const [table, rows] of Object.entries(restored.tables)) tx.set(table, rows)
  })
  const restoredApi = new Business(recovered, { clock })
  const groups = await api.request('/storage-locations')
  const ledgerRoute = `/ledger/entries?month=${sampleMonth}`
  const { summary, entries } = await api.request(ledgerRoute)
  assert.equal(restored.index.counts.items, 60)
  assert.deepEqual(groups.locations.map(location => location.count), [50, 5])
  assert.equal(groups.unassigned_count, 5)
  assert.equal(entries.length, 3)
  assert.equal(restored.index.photos, 2)
  assert.deepEqual(await restoredApi.request('/storage-locations'), groups)
  assert.deepEqual(await restoredApi.request(ledgerRoute), await api.request(ledgerRoute))
  assert.deepEqual(await restoredApi.request('/stats'), await api.request('/stats'))
  const photos = manifest.files.filter(file => file.name.startsWith('photos/'))
  for (const photo of photos) assert.equal(hash(await restoredIO.read(photo.name)), photo.sha256)

  const valid = await io.read(seedName)
  const invalid = valid.slice(0, valid.length - 22)
  await io.write(invalidName, invalid)
  await assert.rejects(inspectBackup(io, invalidName), { code: 'INVALID_BACKUP' })
  await fs.writeFile(path.join(output, seedName), valid)
  await fs.writeFile(path.join(output, invalidName), invalid)
  return { files: [seedName, invalidName], month: sampleMonth, counts: restored.index.counts,
    locations: groups.locations.map(({ name, count }) => ({ name, count })),
    unassigned: groups.unassigned_count, photos, visibleEntries: entries.length, summary }
}

async function main() {
  const parent = path.join(root, 'test-results', 'android-react-storage')
  await fs.mkdir(parent, { recursive: true })
  const output = await fs.mkdtemp(path.join(parent, 'qa-'))
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const native = await prepareProject(output, 'A-native', 'local', 'A 原生｜收纳位置')
  const pilot = await prepareProject(output, 'B-react', 'local-react-pilot', 'B React｜收纳位置')
  const fixture = await prepareFixture(output)
  await writeJson(path.join(output, 'evidence.json'), { sourceCommit, native, pilot, fixture })
  const lines = await Promise.all(fixture.files.concat('evidence.json').map(async name => (
    `${hash(await fs.readFile(path.join(output, name)))}  ${name}`
  )))
  await fs.writeFile(path.join(output, 'SHA256.txt'), lines.join('\n') + '\n')
  console.log(output)
}

main().catch(error => { console.error(error); process.exitCode = 1 })
