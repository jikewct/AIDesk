// Keep production service modules independent, including grouped Rust imports.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const src = join(root, 'src')
const services = readdirSync(src).filter(name => name.endsWith('_service'))
const errors = []
for (const service of services) {
  const dir = join(src, service)
  const forbidden = new Set([
    ...services.filter(name => name !== service),
    'RuntimeApi', 'RuntimeClient', 'Host', 'rusqlite'
  ])
  if (service !== 'remote_service') forbidden.add('aidesk_rc')
  for (const file of readdirSync(dir, { recursive: true })) {
    if (!file.endsWith('.rs') || file === 'tests.rs') continue
    const source = readFileSync(join(dir, file), 'utf8').replace(/"(?:\\.|[^"\\])*"|\/\/.*$/gm, '')
    const names = new Set(source.match(/\b\w+\b/g))
    for (const name of forbidden) {
      if (names.has(name)) errors.push(`${service}/${file} references ${name}`)
    }
    if (/\b(?:crate|super)::(?:\s*\{[^}]*?)?\bruntime\b/.test(source)) {
      errors.push(`${service}/${file} imports Runtime`)
    }
  }
}
const { packages } = JSON.parse(execFileSync('cargo',
  ['metadata', '--locked', '--no-deps', '--format-version', '1'], { cwd: root }))
for (const pkg of packages) {
  if (!pkg.manifest_path.startsWith(join(root, 'crates'))) continue
  if (pkg.dependencies.some(dep => dep.name === 'aidesk-runtime')) {
    errors.push(`${pkg.name} depends on the application`)
  }
}
if (errors.length) throw Error(errors.join('\n'))
console.log('Runtime service boundaries verified:', services.join(', '))
