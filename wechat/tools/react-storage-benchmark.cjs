const fs = require('node:fs')
const path = require('node:path')
const { minify } = require('terser')

const workspace = path.resolve(__dirname, '../..')
const results = path.join(workspace, 'test-results')
const route = 'pages/storage-locations/index.js'
const benchmarkRoot = path.join(results, 'react-storage-benchmark')
const variants = {
  native: ['react-storage-pre-opt', 'local'],
  before: ['react-storage-pre-opt', 'local-react-pilot'],
  after: ['local-builds', 'local-react-pilot'],
}

async function prepare(label, privateConfig) {
  const variant = variants[label]
  if (!variant || !Object.hasOwn(variants, label) || !privateConfig) {
    throw Error('Usage: node wechat/tools/react-storage-benchmark.cjs native|before|after <private project.config.json>')
  }
  const { appid } = JSON.parse(fs.readFileSync(privateConfig))
  if (!/^wx[a-f0-9]{16}$/.test(appid)) throw Error('Use a private DevTools configuration with a valid test AppID')
  const target = fs.mkdtempSync(path.join(benchmarkRoot, label + '-'))
  fs.cpSync(path.join(results, ...variant), target, { recursive: true })
  const configFile = path.join(target, 'project.config.json')
  const config = JSON.parse(fs.readFileSync(configFile))
  Object.assign(config, { appid, projectname: 'Catpaw-Bench-' + label })
  fs.writeFileSync(configFile, JSON.stringify(config))

  const fileAdapter = path.join(target, 'local-core/wx-files.js')
  const adapter = fs.readFileSync(fileAdapter, 'utf8')
  const rootFolder = "wxApi.env.USER_DATA_PATH+'/'+folder"
  if (!adapter.includes(rootFolder)) throw Error('Local test storage namespace could not be isolated')
  const namespace = path.basename(target).toLowerCase()
  fs.writeFileSync(fileAdapter, adapter.replace(rootFolder, "wxApi.env.USER_DATA_PATH+'/" + namespace + "-'+folder"))

  const page = path.join(target, route)
  const pageSource = fs.readFileSync(page, 'utf8')
  fs.writeFileSync(page, `(function(Page) {
${pageSource}
})(function(definition) {
 const original = definition.onLoad;
 definition.onLoad = function(options) {
   const job = getApp()._storageBenchmark;
   if (job && job.sample) {
     const setData = this.setData;
     this.setData = function(patch, callback) {
       const phase = job.sample && job.sample.phases[job.phase];
       if (phase) {
         phase.updates++;
         phase.bytes += encodeURIComponent(JSON.stringify(patch)).replace(/%[0-9A-F]{2}/g, 'x').length;
       }
       return setData.call(this, patch, callback);
     };
   }
   return original.call(this, options);
 };
 Page(definition);
});`)

  const code = fs.readFileSync(path.join(__dirname, 'react-storage-benchmark-simulator.js'), 'utf8')
  const png = fs.readFileSync(path.join(target, 'assets/purchase-entry/storage.png')).toString('base64')
  const expression = `(function () {return (${code})(${JSON.stringify(png)}, ${JSON.stringify(label)}, ${JSON.stringify(namespace)});})`
  const result = await minify(expression, { compress: false, mangle: false, format: { quote_style: 1 } })
  if (!result.code.startsWith('(') || !result.code.endsWith(');')) throw Error('Benchmark function was not generated')
  const entry = path.join(benchmarkRoot, namespace + '.js')
  fs.writeFileSync(entry, result.code.slice(1, -2))
  return { target, entry }
}

fs.mkdirSync(benchmarkRoot, { recursive: true })
prepare(process.argv[2], process.argv[3]).then(result => console.log(JSON.stringify(result)), error => {
  console.error(error.message)
  process.exitCode = 1
})
