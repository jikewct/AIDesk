// npm can strip the executable bit from node-pty's macOS prebuilt helper.
const fs = require('node:fs')
const path = require('node:path')
if (process.platform === 'darwin') {
  const file = path.join(
    path.dirname(require.resolve('node-pty/package.json')),
    'prebuilds',
    'darwin-' + process.arch,
    'spawn-helper'
  )
  if (fs.existsSync(file)) fs.chmodSync(file, 0o755)
}
