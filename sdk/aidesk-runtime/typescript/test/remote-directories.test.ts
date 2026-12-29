import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  directoryScript,
  parseDirectoryOutput,
  changeDirectoryCommand
} from '../src/directories'
import { withWorkingDirectory } from '../src/terminal-cwd'
import type { TerminalSession } from '../src/remote'

async function run(script: string) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('/bin/sh', [], { encoding: 'utf8' }, (error, stdout) =>
      error ? reject(error) : resolve(stdout)
    )
    child.stdin!.end(script)
  })
}
test('POSIX directory scripts list/create real folders and preserve literal names', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aidesk-dirs-')))
  try {
    const parent = join(root, "space ' dollar $ [project]")
    await mkdir(parent)
    await mkdir(join(parent, '.hidden'))
    const initial = parseDirectoryOutput(
      'posix',
      await run(directoryScript('posix', 'list', parent))
    )
    const visible = parseDirectoryOutput(
      'posix',
      await run(directoryScript('posix', 'list', parent, undefined, false))
    )
    assert.deepEqual(visible.entries, [])
    assert.equal(initial.path, parent)
    assert.deepEqual(
      initial.entries.map((e) => e.name),
      ['.hidden']
    )
    const name = "-new ' $ ` directory"
    const created = parseDirectoryOutput(
      'posix',
      await run(directoryScript('posix', 'create', parent, name))
    )
    assert.equal(created.path, join(parent, name))
    await assert.rejects(run(directoryScript('posix', 'create', parent, name)))
    assert.equal(
      parseDirectoryOutput('posix', await run(directoryScript('posix', 'inspect', created.path)))
        .path,
      created.path
    )
    const rootListing = parseDirectoryOutput(
      'posix',
      await run(directoryScript('posix', 'inspect', '/'))
    )
    assert.equal(rootListing.parentPath, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('remote paths and new folder names reject traversal and control characters', () => {
  for (const name of ['..', '.', '../outside', 'a/b', 'a\\b', 'a\ncommand', ''])
    assert.throws(() => directoryScript('posix', 'create', '/tmp', name))
  for (const name of ['CON', 'NUL.txt', 'folder.', 'x:y'])
    assert.throws(() => directoryScript('windows', 'create', 'C:\\work', name))
  assert.throws(() => directoryScript('posix', 'inspect', 'relative'))
  assert.throws(() => directoryScript('windows', 'inspect', 'C:\\work\ncommand'))
  const path = "C:\\project ' $([danger])"
  const script = directoryScript('windows', 'inspect', path)
  assert.ok(script.includes(Buffer.from(path).toString('base64')))
  assert.ok(!script.includes(path))
  assert.throws(() => parseDirectoryOutput('posix', 'truncated'))
})
function fakePty() {
  const data = new Set<(data: string) => void>()
  const exit = new Set<() => void>()
  const writes: string[] = []
  let killed = false
  return {
    writes,
    data: (value: string) => {
      for (const listener of data) listener(value)
    },
    exit: () => {
      for (const listener of [...exit]) listener()
    },
    get killed() {
      return killed
    },
    pty: {
      write: (value: string) => writes.push(value),
      resize: () => {},
      kill: () => {
        killed = true
      },
      onData: (listener: (value: string) => void) => {
        data.add(listener)
        return { dispose: () => data.delete(listener) }
      },
      onExit: (listener: () => void) => {
        exit.add(listener)
        return { dispose: () => exit.delete(listener) }
      }
    } as unknown as TerminalSession
  }
}
test('remote cwd waits for raw-mode connection notice and a real split acknowledgement', async () => {
  const fake = fakePty()
  const session = withWorkingDirectory(fake.pty, 'windows', "C:\\with ' quotes")
  const output: string[] = []
  session.onData((data) => output.push(data))
  fake.data('Connect')
  assert.equal(fake.writes.length, 0)
  fake.data('ing to device...')
  assert.equal(fake.writes.length, 1)
  const command = fake.writes[0]
  const marker = command.match(/777;(aidesk-[^;]+);OK/)![1]
  let ready = false
  void session.ready!.then(() => {
    ready = true
  })
  fake.data(command) // Echoed command text is not proof of cd success.
  await Promise.resolve()
  assert.equal(ready, false)
  const ack = `\x1b]777;${marker};OK\x07`
  fake.data(ack.slice(0, 12))
  fake.data(ack.slice(12) + 'PS C:\\project> ')
  await session.ready
  assert.ok(output.join('').includes('工作目录'))
  assert.ok(!output.join('').includes('FromBase64String'))
  fake.exit()
})
test('failed cd and early disconnect reject readiness instead of using the wrong cwd', async () => {
  for (const mode of ['failure', 'exit']) {
    const fake = fakePty()
    const session = withWorkingDirectory(fake.pty, 'posix', '/project')
    fake.data('\x1b]0;remote terminal\x07')
    if (mode === 'exit') fake.exit()
    else {
      const marker = fake.writes[0].match(/777;(aidesk-[^;]+);OK/)![1]
      fake.data(`\x1b]777;${marker};FAIL\x07`)
    }
    await assert.rejects(session.ready!)
    if (mode === 'failure') assert.equal(fake.killed, true)
  }
  assert.ok(changeDirectoryCommand('posix', "/a ' quoted", 'id').startsWith("cd '/a '\\'' quoted'"))
})

test('Windows directory tree filters hidden attributes before limiting entries', () => {
  const script = directoryScript('windows', 'list', undefined, undefined, false)
  assert.match(script, /StartsWith.*FileAttributes.*Hidden.*Select-Object -First 1001/)
  assert.doesNotMatch(directoryScript('windows', 'list'), /FileAttributes.*Hidden/)
})
