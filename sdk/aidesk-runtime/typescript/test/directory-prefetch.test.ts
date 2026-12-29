import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parsePrefetch, prefetchScript } from '../src/directory-prefetch'

test(
  '一次预取两层，跳过符号链接和超限目录，进入子层后继续向下',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "preload ' $-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const child = join(root, '文件 夹'),
      nested = join(child, 'nested'),
      third = join(nested, 'third')
    await mkdir(third, { recursive: true })
    await mkdir(join(root, '.private'))
    await mkdir(join(root, 'empty'))
    await symlink(child, join(root, 'alias'))
    await writeFile(join(child, "a ' $.txt"), 'x')
    await writeFile(join(third, 'deep'), 'test')
    async function read(dir: string, hidden = false) {
      const { stdout } = await promisify(execFile)('/bin/sh', [
        '-c',
        prefetchScript('posix', dir, hidden)
      ])
      return new Map(parsePrefetch('posix', dir, stdout).map((item) => [item.path, item.entries]))
    }
    const initial = await read(root)
    assert.deepEqual(initial.get(join(root, 'empty')), [])
    assert.deepEqual(initial.get(nested), [{ name: 'third', kind: 'directory' }])
    assert(initial.get(child)?.some((e) => e.name === "a ' $.txt" && e.kind === 'file'))
    assert(
      !initial.has(third) &&
        !initial.has(join(root, 'alias')) &&
        !initial.has(join(root, '.private'))
    )
    assert((await read(root, true)).has(join(root, '.private')))
    assert.deepEqual((await read(child)).get(third), [{ name: 'deep', kind: 'file' }])
    await Promise.all(
      Array.from({ length: 251 }, (_, i) => writeFile(join(root, 'empty', String(i)), ''))
    )
    assert(!(await read(root)).has(join(root, 'empty')))
  }
)
test('Windows 预取结果限制在请求目录下两层', () => {
  const root = 'C:\\Users\\test'
  const parse = (relative: string) =>
    parsePrefetch('windows', root, JSON.stringify([{ relative, entries: [] }]))
  assert.equal(parse('a/b')[0].path, root + '\\a\\b')
  assert.throws(() => parse('../bad'))
  assert.throws(() => parse('a/b/c'))
  assert.throws(() => parse('a\\b'))
  assert.match(prefetchScript('windows', root, false), /ReparsePoint/)
  assert.match(prefetchScript('windows', root, false), /FileAttributes.*Hidden/)
})
