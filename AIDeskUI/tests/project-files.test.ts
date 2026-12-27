import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listProjectFiles, readProjectFile, createProjectEntry } from '../src/main/project-files'
import {
  projectFileScript,
  parseProjectListing,
  parseProjectFile,
  parseCreatedEntry
} from '../packages/runtime-sdk/src/project-files'
import { PREVIEW_LIMIT } from '../src/shared/project-files'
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
test('project files list lazily, include folders/files, filter hidden and safely preview bounded UTF-8 text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aidesk-files-'))
  try {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, "README ' $ [test].md"), '# 项目预览\n')
    await writeFile(join(root, '.hidden'), 'hidden')
    await writeFile(join(root, 'image.bin'), Buffer.from([0, 255, 4]))
    await writeFile(join(root, 'large.txt'), 'a'.repeat(PREVIEW_LIMIT + 100))
    const listing = await listProjectFiles(root, '')
    assert.equal(listing.entries[0].kind, 'directory')
    assert.ok(!listing.entries.some((e) => e.name === '.hidden'))
    assert.ok((await listProjectFiles(root, '', true)).entries.some((e) => e.name === '.hidden'))
    assert.equal((await readProjectFile(root, "README ' $ [test].md")).content, '# 项目预览\n')
    assert.equal((await readProjectFile(root, 'image.bin')).kind, 'binary')
    const large = await readProjectFile(root, 'large.txt')
    assert.equal(large.truncated, true)
    assert.equal(large.content.length, PREVIEW_LIMIT)
    await assert.rejects(readProjectFile(root, '../outside'), /路径无效/)
    await symlink(tmpdir(), join(root, 'outside'))
    assert.equal(
      (await listProjectFiles(root, '')).entries.find((e) => e.name === 'outside')?.kind,
      'symlink'
    )
    await assert.rejects(listProjectFiles(root, 'outside'), /目录之外/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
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

test('new project entries stay within the selected directory and never overwrite existing content, locally and through POSIX exec', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aidesk-create-'))
  try {
    await createProjectEntry(root, '', "folder ' $", 'directory')
    const file = await createProjectEntry(root, "folder ' $", 'new.ts', 'file')
    assert.equal(file.relativePath, "folder ' $/new.ts")
    await writeFile(join(root, file.relativePath), 'keep')
    await assert.rejects(createProjectEntry(root, "folder ' $", 'new.ts', 'file'), /已存在/)
    assert.equal((await readProjectFile(root, file.relativePath)).content, 'keep')
    await assert.rejects(createProjectEntry(root, '', '../escape', 'file'))
    await symlink(tmpdir(), join(root, 'outside'))
    await assert.rejects(createProjectEntry(root, 'outside', 'escape', 'file'))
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
