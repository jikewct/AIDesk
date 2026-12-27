#!/usr/bin/env node
const machines = ['GPU-01', 'MacBook Pro', 'Windows-PC'].map((name, i) => ({
  name,
  id: 'abc'[i].repeat(64),
  status: i === 2 ? 'unreachable' : 'online'
}))
const [flag, dir, action, code] = process.argv.slice(2)
if (flag === '__rc-view') {
  const fs = require('node:fs')
  const log = process.env.AIDESK_TEST_HOST + '.viewer'
  fs.writeFileSync(log, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))
  console.log('@status connected')
  process.stdin.on('data', () => process.exit(2))
  process.stdin.once('end', () => fs.writeFileSync(log + '-eof', String(process.pid)))
  return
}
if (flag !== '--data-dir' || dir !== process.env.AIDESK_DATA_DIR || !/^000000000[234]$/.test(code))
  process.exit(2)
const arg = machines[Number(code) - 2].id
const fs = require('node:fs'),
  paths = require('node:path')
const host = process.env.AIDESK_TEST_HOST
const windows = arg !== 'b'.repeat(64)
const path = windows ? paths.win32 : paths.posix
const home = windows ? 'C:\\Users\\fixture' : '/home/fixture'
function directories() {
  try {
    return JSON.parse(fs.readFileSync(host + '.dirs', 'utf8'))
  } catch {
    return Object.fromEntries(
      machines.map((m) => {
        const win = m.id !== 'b'.repeat(64),
          p = win ? paths.win32 : paths.posix,
          h = win ? 'C:\\Users\\fixture' : '/home/fixture'
        return [
          m.id,
          [
            win ? 'C:\\' : '/',
            h,
            p.join(h, 'Projects'),
            p.join(h, 'Projects', "AIDesk ' $ [test]"),
            p.join(h, 'Denied')
          ]
        ]
      })
    )
  }
}
const decode = (text) => Buffer.from(text, 'base64').toString()
const literal = (value) => value.slice(1, -1).replaceAll("'\\''", "'")
function projectFiles(script) {
  let root, relative
  const creating =
    script.includes('AIDESK_CREATED_V1') || script.includes('$name = [Text.Encoding]')
  let saved = []
  try {
    saved = JSON.parse(fs.readFileSync(host + '.files', 'utf8'))
  } catch {}
  const reading = script.includes('AIDESK_FILE_V1') || script.includes('$buffer = New-Object')
  if (windows) {
    root = decode(script.match(/\$root = .*FromBase64String\('([^']*)'\)/)[1])
    relative = decode(script.match(/\$relative = .*FromBase64String\('([^']*)'\)/)[1])
  } else {
    root = literal(script.match(/^cd -P ('.*')$/m)[1])
    if (creating) {
      relative = literal([...script.matchAll(/^cd -P ('.*')$/gm)][1][1]).slice(2)
      if (relative === '.') relative = ''
    } else if (reading) {
      const parent = literal([...script.matchAll(/^cd -P ('.*')$/gm)][1][1]).slice(2)
      const file = literal(script.match(/^file=('.*')$/m)[1])
      relative = parent === '.' || !parent ? file : parent + '/' + file
    } else relative = literal(script.match(/relative=('.*')"\$name"/)[1]).replace(/\/$/, '')
  }
  if (!directories()[arg].includes(root)) throw Error('项目目录不存在。')
  if (creating) {
    const name = windows
      ? decode(script.match(/\$name = .*FromBase64String\('([^']*)'\)/)[1])
      : literal(script.match(/^name=('.*')$/m)[1])
    const relativePath = relative ? relative + '/' + name : name
    if (
      saved.some((e) => e.machine === arg && e.root === root && e.relativePath === relativePath) ||
      ['README.md', 'package.json', 'src', 'src/main.ts'].includes(relativePath)
    )
      throw Error('同名文件或文件夹已存在。')
    const kind =
      script.includes('FileMode]::CreateNew') || script.includes('set -C;') ? 'file' : 'directory'
    const entry = { name, relativePath, kind }
    saved.push({ ...entry, machine: arg, root })
    fs.writeFileSync(host + '.files', JSON.stringify(saved))
    return windows
      ? JSON.stringify(entry)
      : ['AIDESK_CREATED_V1', name, relativePath, kind, ''].join('\0')
  }
  if (reading) {
    const contents = {
      'README.md': '# Remote project\n远程文件预览正常\n',
      'package.json': '{"name":"remote-project"}\n',
      'src/main.ts': 'export const remote = true\n',
      '.hidden.json': '{}\n'
    }
    for (const entry of saved.filter(
      (e) => e.machine === arg && e.root === root && e.kind === 'file'
    ))
      contents[entry.relativePath] = ''
    if (!(relative in contents)) throw Error('文件不存在。')
    const bytes = Buffer.from(contents[relative])
    return windows
      ? JSON.stringify({ size: bytes.length, base64: bytes.toString('base64') })
      : 'AIDESK_FILE_V1\n' + bytes.length + '\n' + bytes.toString('base64')
  }
  const names =
    relative === ''
      ? [
          ['src', 'directory'],
          ['README.md', 'file'],
          ['package.json', 'file']
        ]
      : relative === 'src'
        ? [['main.ts', 'file']]
        : []
  if (
    relative === '' &&
    (windows ? !script.includes("$_.Name.StartsWith('.')") : script.includes('/.[!.]*'))
  )
    names.push(['.hidden.json', 'file'])
  for (const entry of saved.filter(
    (e) =>
      e.machine === arg &&
      e.root === root &&
      paths.posix.dirname(e.relativePath) === (relative || '.')
  ))
    names.push([entry.name, entry.kind])
  const entries = names.map(([name, kind]) => ({
    name,
    relativePath: relative ? relative + '/' + name : name,
    kind
  }))
  return windows
    ? JSON.stringify({ entries, truncated: false })
    : [
        'AIDESK_TREE_V1',
        ...entries.flatMap((e) => [e.name, e.relativePath, e.kind]),
        'AIDESK_END',
        '0',
        ''
      ].join('\0')
}
if (action === 'exec' && process.argv.includes('--stdin') && process.argv.includes('--json')) {
  let script = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    script += chunk
  })
  process.stdin.on('end', () => {
    fs.appendFileSync(
      host + '.execs',
      JSON.stringify({ machine: arg, args: process.argv.slice(2), script }) + '\n'
    )
    let stdout = '',
      stderr = '',
      code = 0
    try {
      if (script.includes('echo AIDESK_PLATFORM_%OS%'))
        stdout = 'AIDESK_PLATFORM_' + (windows ? 'Windows_NT' : '%OS%') + '\n'
      else if (
        script.includes('AIDESK_CREATED_V1') ||
        script.includes('AIDESK_TREE_V1') ||
        script.includes('AIDESK_FILE_V1') ||
        script.includes('$target = [IO.Path]::GetFullPath')
      )
        stdout = projectFiles(script)
      else {
        let target = home
        if (windows) {
          const match = script.match(/\$path = .*FromBase64String\('([^']*)'\)/)
          if (match) target = decode(match[1])
        } else {
          const match = script.match(/^cd -P ('.*')$/m)
          if (match) target = literal(match[1])
        }
        const all = directories(),
          dirs = all[arg]
        if (!dirs.includes(target)) throw Error('项目目录不存在。')
        if (target.endsWith('Denied')) throw Error('没有权限访问远程目录。')
        let newName
        if (windows && script.includes('$child ='))
          newName = decode(script.match(/\$child = .*FromBase64String\('([^']*)'\)/)[1])
        if (!windows && script.includes('\nmkdir '))
          newName = literal(script.match(/^mkdir ('.*')$/m)[1]).slice(2)
        if (newName !== undefined) {
          const child = path.join(target, newName)
          if (dirs.includes(child)) throw Error('同名文件或文件夹已存在。')
          dirs.push(child)
          fs.writeFileSync(host + '.dirs', JSON.stringify(all))
          target = child
        }
        const list = windows ? script.includes('$items =') : script.includes('for item in')
        const entries = list
          ? dirs
              .filter((d) => d !== target && path.dirname(d) === target)
              .map((d) => ({ name: path.basename(d), path: d }))
          : []
        const value = {
          path: target,
          name: path.basename(target) || target,
          parentPath: path.dirname(target) === target ? null : path.dirname(target),
          homePath: home,
          roots: [{ name: windows ? 'C:' : '/', path: windows ? 'C:\\' : '/' }],
          entries,
          truncated: false
        }
        stdout = windows
          ? JSON.stringify(value)
          : [
              'AIDESK_DIR_V1',
              target,
              value.name,
              value.parentPath || '',
              home,
              ...entries.flatMap((e) => [e.name, e.path]),
              'AIDESK_END',
              '0',
              ''
            ].join('\0')
      }
    } catch (error) {
      code = 1
      stderr = error.message
    }
    console.log(
      JSON.stringify({
        exit_code: code,
        timed_out: false,
        duration_ms: 1,
        stdout,
        stderr,
        truncated: false
      })
    )
    process.exitCode = code
  })
} else if (action === 'shell' && process.stdin.isTTY) {
  const machine = machines.find((m) => m.id === arg)
  let cwd = home,
    input = ''
  const size = () => console.log('size=' + process.stdout.columns + 'x' + process.stdout.rows)
  process.stdin.setRawMode(true)
  console.log('\x1b]0;fixture remote\x07Connecting to ' + machine.name + '...')
  console.log('fixture@' + machine.name)
  size()
  process.stdout.on('resize', size)
  process.stdin.on('data', (data) => {
    const text = data.toString()
    if (text.includes('\x04')) process.exit()
    input += text
    if (input.includes('aidesk-')) {
      if (!input.includes('\r')) return
      const marker = input.match(/777;(aidesk-[^;]+);OK/)[1]
      const encoded = input.match(/FromBase64String\('([^']*)'\)/)
      cwd = encoded ? decode(encoded[1]) : literal(input.match(/^cd ('.*') && printf/)[1])
      fs.appendFileSync(
        host + '.shells',
        JSON.stringify({ machine: arg, cwd, command: input }) + '\n'
      )
      process.stdout.write(input)
      const ack = '\x1b]777;' + marker + (cwd.endsWith('BadShell') ? ';FAIL\x07' : ';OK\x07')
      process.stdout.write(ack.slice(0, 10))
      setTimeout(() => process.stdout.write(ack.slice(10) + '\r\nfixture-cwd=' + cwd + '\r\n'), 5)
      input = ''
      return
    }
    process.stdout.write(text)
    if (input.includes('\r')) {
      if (/pwd|Get-Location/.test(input)) process.stdout.write('\r\n' + cwd + '\r\n')
      input = ''
    }
  })
} else process.exit(1)
