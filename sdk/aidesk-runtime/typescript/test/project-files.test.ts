import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  projectFileScript,
  parseProjectListing,
  parseProjectFile,
  parseCreatedEntry
} from '../src/project-files'
function run(script: string) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      '/bin/sh',
      [],
      { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    )
    child.stdin!.end(script)
  })
}
test('remote POSIX project scripts preserve literal paths, bound previews and reject escaping symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), "aidesk-tree ' $-"))
  try {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', "a ' $ [test].ts"), 'export const 中文 = true\n')
    await writeFile(join(root, '.hidden'), 'hidden')
    const listing = parseProjectListing(
      'posix',
      await run(projectFileScript('posix', 'list', root, ''))
    )
    assert.deepEqual(
      listing.entries.map((e) => e.name),
      ['src']
    )
    const nested = parseProjectListing(
      'posix',
      await run(projectFileScript('posix', 'list', root, 'src'))
    )
    assert.equal(nested.entries[0].relativePath, "src/a ' $ [test].ts")
    assert.equal(
      parseProjectFile(
        'posix',
        await run(projectFileScript('posix', 'read', root, nested.entries[0].relativePath))
      ).content,
      'export const 中文 = true\n'
    )
    assert.ok(
      parseProjectListing(
        'posix',
        await run(projectFileScript('posix', 'list', root, '', true))
      ).entries.some((e) => e.name === '.hidden')
    )
    await symlink(tmpdir(), join(root, 'outside'))
    await assert.rejects(run(projectFileScript('posix', 'list', root, 'outside')))
    await assert.rejects(run(projectFileScript('posix', 'read', root, 'outside/file')))
    assert.throws(() => projectFileScript('windows', 'list', 'C:\\project', '../outside'))
    assert.throws(() => parseProjectListing('posix', 'partial response'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('remote POSIX creation preserves names and rejects overwrites', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aidesk-create-'))
  try {
    await mkdir(join(root, "folder ' $"))
    for (const [operation, name, kind] of [
      ['createFile', "remote ' $.txt", 'file'],
      ['createDirectory', 'remote-dir', 'directory']
    ] as const) {
      const result = parseCreatedEntry(
        'posix',
        await run(projectFileScript('posix', operation, root, "folder ' $", false, name))
      )
      assert.equal(result.relativePath, "folder ' $/" + name)
      assert.equal(result.kind, kind)
      await assert.rejects(
        run(projectFileScript('posix', operation, root, "folder ' $", false, name))
      )
    }
    assert.throws(() => projectFileScript('windows', 'createFile', 'C:\\project', '', false, 'CON'))
    assert.throws(() => projectFileScript('windows', 'createFile', 'C:\\project', '', false, 'a/b'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

import { entryScript } from '../src/device-entries'
test('设备文件元数据、复制、重命名和删除按字面路径执行', async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aidesk-entries ' $-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, "a ' $.txt"),
    target = join(root, 'target')
  await writeFile(source, 'hello')
  const listing = parseProjectListing(
    'posix',
    await run(projectFileScript('posix', 'list', root, '', true, undefined, true))
  )
  assert.equal(listing.entries[0].size, 5)
  assert.ok(listing.entries[0].modified)
  await run(entryScript('posix', 'copy', source, target))
  assert.equal((await run(entryScript('posix', 'measure', root))).trim(), '10 3\ntrue')
  const snapshots = (await run(entryScript('posix', 'progress', root))).split('\0')
  assert(snapshots.includes('5'))
  assert(snapshots.includes(source.slice(root.length + 1)))
  assert(snapshots.includes(target.slice(root.length + 1)))
  await run(entryScript('posix', 'rename', target, target + '2'))
  await run(entryScript('posix', 'remove', target + '2'))
  assert.equal((await run(entryScript('posix', 'measure', root))).trim(), '5 2\ntrue')
  await symlink(source, target)
  await assert.rejects(run(entryScript('posix', 'measure', root)))
})
