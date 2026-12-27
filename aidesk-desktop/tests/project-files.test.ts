import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listProjectFiles, readProjectFile, createProjectEntry } from '../src/main/project-files'
import { PREVIEW_LIMIT } from '../src/shared/project-files'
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
test('new project entries stay within the selected directory and never overwrite existing content locally', async () => {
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
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
