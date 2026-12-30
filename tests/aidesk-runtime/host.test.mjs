import { startDeviceServer } from './device-server.mjs'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { AIDeskClient } from '@aidesk/runtime-sdk'

const executable = process.env.AIDESK_RUNTIME_BIN
test(
  'isolated Rust Host: account, project, AI V2 history and recovery, restart',
  { timeout: 45000 },
  async (t) => {
    const filter = process.env.RUST_LOG
    t.after(() => {
      if (filter === undefined) delete process.env.RUST_LOG
      else process.env.RUST_LOG = filter
    })
    process.env.RUST_LOG = 'trace'
    assert.ok(executable, 'Run npm run test:host from the repository root')
    const dataDir = await mkdtemp(join(tmpdir(), 'aidesk sdk-'))
    const user = {
      id: '1',
      username: 'sdk_test',
      role: 'user',
      status: 'active',
      created_at: '2026-01-01'
    }
    const device = {
      id: '2',
      name: 'Office',
      platform: 'windows',
      runtime_version: '0.1',
      created_at: '2026-01-01',
      device_code: '0123456789',
      endpoint_id: 'a'.repeat(64),
      extends: { device_online: true, account_logged_in: true }
    }
    let rejectLogin = true
    const server = await startDeviceServer((req, res) => {
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/api/v1/auth/login' && rejectLogin) {
        rejectLogin = false
        res.statusCode = 401
        res.end(JSON.stringify({ error: { code: 'unauthorized' } }))
      } else if (req.url === '/api/v1/auth/login')
        res.end(
          JSON.stringify({
            user,
            access_token: 'f'.repeat(64),
            token_type: 'Bearer',
            expires_in: 3600
          })
        )
      else if (req.url === '/api/v1/auth/me' || req.url === '/api/v1/auth/register')
        res.end(JSON.stringify(user))
      else if (req.url === '/api/v1/auth/logout') {
        res.statusCode = 204
        res.end()
      } else if (req.url === '/api/v1/devices?limit=100')
        res.end(JSON.stringify({ devices: [device], next_cursor: null }))
      else if (req.url === '/api/v1/devices/0123456789') res.end(JSON.stringify(device))
      else {
        res.statusCode = 503
        res.end(JSON.stringify({ error: { code: 'unavailable' } }))
      }
    })
    const options = {
      executable,
      dataDir,
      server: server.url,
      noProxy: true,
      timeoutMs: 5000
    }
    const client = new AIDeskClient({ ...options, autoStart: true })
    const peer = new AIDeskClient(options)
    const stop = () =>
      execFileSync(executable, ['--data-dir', dataDir, 'host-stop'], { stdio: 'ignore' })
    try {
      await Promise.all([client.connect(), client.connect()])
      const info = await client.runtime.info()
      assert.ok(info.methods.includes('device.list'))
      assert.deepEqual(await client.devices.connections(), [])
      await peer.connect()
      client.disconnect()
      assert.equal((await peer.runtime.status()).endpointId, info.endpointId)
      assert.equal((await client.devices.identity()).endpointId, info.endpointId)
      assert.deepEqual(await client.auth.restore(), { authenticated: false, user: null })
      const invite = await client.assistance.issue()
      assert.ok(invite.startsWith("rc1"))
      await assert.rejects(client.assistance.join(invite + "\tbad"), { code: "invalid_params" })
      await client.assistance.cancel()
      await assert.rejects(client.devices.list(), { code: 'not_authenticated' })
      const projects = client.projects()
      const project = await projects.open(dataDir)
      assert.equal((await projects.get(project.id)).path, project.path)
      await projects.rename(project.id, '示例项目')
      assert.equal((await projects.open(dataDir)).name, '示例项目')
      const sessions = projects.sessions
      assert.deepEqual(await sessions.list(project.id), [])
      const session = await sessions.create(project.id, '测试会话')
      assert.equal((await sessions.get(project.id, session.id)).projectId, project.id)
      await sessions.rename(project.id, session.id, '继续对话')
      await projects.remove(project.id)
      assert.deepEqual(await projects.list(), [])
      assert.equal((await projects.open(dataDir)).id, project.id)
      assert.equal((await sessions.list(project.id))[0].title, '继续对话')
      await sessions.remove(project.id, session.id)
      assert.deepEqual(await sessions.list(project.id), [])
      await verifyAI(client, project.id, dataDir)
      await client.devices.heartbeatStatus()
      const credentials = { username: user.username, password: 'test-only-password' }
      assert.equal((await client.auth.register(credentials)).username, user.username)
      await assert.rejects(client.auth.login(credentials), { code: 'not_authenticated' })
      const login = await client.auth.login(credentials)
      assert.equal(login.deviceBound, false)
      assert.ok(login.bindingError)
      assert.equal((await client.auth.me()).username, user.username)
      assert.equal((await client.devices.list())[0].deviceCode, device.device_code)
      assert.equal((await client.devices.get(device.device_code)).endpointId, device.endpoint_id)
      assert.equal((await client.devices.directory()).devices.length, 1)
      stop()
      await verifyLogs(dataDir, [
        credentials.password, user.username, 'f'.repeat(64), info.endpointId,
        device.device_code, device.endpoint_id, dataDir, project.id, session.id,
        '示例项目', '长会话', '你好世界'
      ])
      assert.equal((await client.runtime.status()).endpointId, info.endpointId)
      assert.equal((await projects.list())[0].name, '示例项目')
      assert.equal((await client.auth.restore()).authenticated, true)
      await client.auth.logout()
      await client.runtime.stop()
      const log = await readFile(join(dataDir, 'logs', 'runtime.log'), 'utf8')
      assert.match(log, /"message":"auth.restored"/)
      assert.match(log, /"message":"auth.logged_out"/)
      const starts = log.trim().split('\n').map(line => JSON.parse(line).fields)
        .filter(fields => fields.message === 'host.starting')
      assert.equal(starts.length, 2)
      assert.ok(starts.every(fields => Number.isInteger(fields.pid)))
    } finally {
      client.disconnect()
      peer.disconnect()
      server.close()
      stop()
      await rm(dataDir, { recursive: true, force: true })
    }
  }
)

async function verifyLogs(root, secrets) {
  const dir = join(root, 'logs')
  const files = await readdir(dir)
  assert.ok(files.length)
  const lines = await Promise.all(files.map((f) => readFile(join(dir, f), 'utf8')))
  const text = lines.join('')
  for (const secret of secrets) assert.ok(!text.includes(secret), 'private value reached logs')
  const events = text.trim().split('\n').map((line) => JSON.parse(line))
  const find = (name) => events.find((event) => event.fields.message === name)
  assert.match(find('host.ready').timestamp, /[.]\d{3}[+-]\d{2}:\d{2}$/)
  assert.deepEqual(files, ['runtime.log'])
  assert.equal(find('auth.registered').level, 'INFO')
  assert.equal(find('auth.login_failed').fields.error_code, 'not_authenticated')
  const success = find('auth.login_succeeded')
  assert.equal(success.level, 'INFO')
  assert.equal(success.fields.device_bound, false)
  assert.ok(events.some(e => e.fields.message === 'auth.login_started' &&
    e.span.request_id === success.span.request_id))
  assert.ok(find('ipc.completed'))
  assert.ok(events.every((e) => /^aidesk_(runtime|agent|storage|device)(::|$)/.test(e.target)))
  assert.ok(find('storage.opened'))
  assert.ok(find('ipc.failed').span.request_id)
  assert.ok(find('ai.request_failed').fields.error_code)
  const sub = find('ai.subscribed')
  assert.ok(sub.span.request_id)
  assert.ok(sub.spans.some((s) => s.connection_id))
}

async function verifyAI(client, project, root) {
  const ai = client.ai()
  const s = await ai.create(project, { title: '长会话', config: { model: 'test' } })
  assert.equal(s.provider, 'codex')
  assert.ok(Math.abs(s.created_at - Date.now()) < 60000)
  const chat = ai.session(s.session_id)
  const other = await ai.create(project, { title: '另一会话' })
  const list = await ai.list({ project_id: project, limit: 1 })
  const next = await ai.list({ project_id: project, before: list.page.before_cursor, limit: 1 })
  assert.notEqual(next.sessions[0].session_id, list.sessions[0].session_id)
  await assert.rejects(ai.list({ keyword: '另一', before: list.page.before_cursor }), {
    code: 'invalid_cursor'
  })
  await assert.rejects(chat.update({ patch: {} }), { code: 'invalid_params' })
  await assert.rejects(chat.update({ title: '不应生效', config: { model: '--bad' } }), {
    code: 'invalid_params'
  })
  assert.equal((await chat.get()).title, s.title)
  const records = []
  const long = '你好世界'.repeat(900)
  for (let n = 1; n <= 1000; n++) {
    const turn_id = randomUUID()
    const emit = (type, text) =>
      records.push(JSON.stringify({ v: 1, turn_id, type, text, ts: 500, seq: records.length + 1 }))
    emit('turn.accepted', 'Question ' + n)
    emit('assistant.delta', n === 1000 ? long : 'reply')
    emit('turn.completed')
  }
  await writeFile(join(root, '.ai', 'sessions', s.session_id + '.jsonl'), records.join('\n') + '\n')
  const tail = await chat.history()
  assert.equal(tail.turns.length, 10)
  assert.equal(tail.turns[0].turn_no, 991)
  assert.equal(tail.turns.at(-1).turn_no, 1000)
  await assert.rejects(ai.session(other.session_id).history({ before: tail.page.before_cursor }), {
    code: 'invalid_cursor'
  })
  await ai.session(other.session_id).remove()
  const older = await chat.history({ before: tail.page.before_cursor })
  assert.equal(older.turns[0].turn_no, 981)
  assert.equal(older.sync_cursor, null)
  assert.deepEqual(
    await chat.history({ after: older.page.after_cursor }).then((p) => p.turns),
    tail.turns
  )
  await assert.rejects(chat.history({ after: tail.page.before_cursor }), { code: 'invalid_cursor' })
  await assert.rejects(chat.history({ before: tail.sync_cursor }), { code: 'invalid_cursor' })
  await assert.rejects(chat.history({ limit: 51 }), { code: 'invalid_params' })
  const last = tail.turns.at(-1),
    item = last.items.at(-1)
  assert.equal(item.has_detail, true)
  const one = await chat.history({ turn_id: last.turn_id, item_limit: 1 })
  assert.equal(one.turns[0].items.length, 1)
  const earlier = await chat.history({ items_before: one.turns[0].items_page.before_cursor })
  assert.equal(earlier.turns[0].items[0].content.text, 'Question 1000')
  assert.equal((await chat.history({ around_item: item.item_id, limit: 1 })).turns[0].turn_no, 1000)
  const { detail } = await chat.item(item.item_id, { include_detail: true, limit: 7 })
  assert.equal(detail.text, '你好')
  assert.equal(detail.next_offset, 6)
  await assert.rejects(
    chat.item(item.item_id, { include_detail: true, offset: 1, revision: item.revision }),
    { code: 'invalid_params' }
  )
  await assert.rejects(chat.item(item.item_id, { revision: 99 }), { code: 'conflict' })
  const watch = (options) => {
    const messages = [],
      readers = []
    const feed = chat.subscribe(
      (msg) => {
        if (readers.length) readers.shift()(msg)
        else messages.push(msg)
      },
      (e) => {
        if (readers.length) readers.shift()(Promise.reject(e))
        else messages.push(Promise.reject(e))
      },
      options
    )
    return {
      ...feed,
      next: () =>
        messages.length ? messages.shift() : new Promise((resolve) => readers.push(resolve))
    }
  }
  const sub = watch({ initial_turns: 3 })
  try {
    const first = await sub.next()
    assert.equal(first.snapshot.turns.length, 3)
    assert.equal(first.cursor, tail.sync_cursor)
    const changed = await chat.update({ title: '更新', config: { model: null } })
    assert.equal(changed.config.model, null)
    const batch = await sub.next()
    assert.equal(batch.from_cursor, first.cursor)
    assert.equal(batch.data.changes.at(-1).fields.title, '更新')
    const resumed = watch({ resume_cursor: first.cursor })
    try {
      assert.equal((await resumed.next()).mode, 'resume')
      assert.equal((await resumed.next()).cursor, batch.cursor)
    } finally {
      resumed.stop()
    }
    sub.reset()
    const reset = await sub.next()
    assert.equal(reset.mode, 'reset')
    assert.equal(reset.reason, 'client_requested')
    assert.equal(reset.snapshot.session.title, '更新')
    await writeFile(
      join(root, '.ai', 'sessions', s.session_id + '.jsonl'),
      records.slice(0, 3).join('\n') + '\n'
    )
    const replacement = await sub.next()
    assert.equal(replacement.kind, 'reset')
    assert.equal(replacement.data.reason, 'generation_changed')
    assert.equal(replacement.data.snapshot.turns.length, 1)
    await assert.rejects(chat.history({ before: tail.page.before_cursor }), {
      code: 'invalid_cursor'
    })
    assert.equal((await ai.list({ project_id: project, keyword: '更新' })).sessions.length, 1)
  } finally {
    sub.stop()
  }
  await chat.remove()
  await assert.rejects(chat.history(), { code: 'not_found' })
}

test('config show reads a live snapshot, preview is offline and logs redact the data directory', { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aidesk-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    ...process.env,
    AIDESK_DATA_DIR: dir,
    AIDESK_SERVER_URL: 'http://127.0.0.1:1',
    AIDESK_CODEX_BIN: join(dir, 'hidden-launcher'),
    AIDESK_LOG_STDERR: '0',
    RUST_LOG: 'info'
  }
  delete env.AIDESK_RELAY_URL
  const run = (...args) => execFileSync(executable, args, {
    env, encoding: 'utf8', timeout: 20000, input: '', stdio: 'pipe'
  })
  const preview = (...args) => JSON.parse(run('config', 'preview', ...args))
  const show = () => JSON.parse(run('config', 'show'))
  assert.throws(show, /config preview/)
  const client = new AIDeskClient({ executable, dataDir: dir, autoStart: true })
  await assert.rejects(client.runtime.config(), { code: 'host_unavailable' })
  const initial = preview()
  for (const field of ['allow_count', 'allow_projects_count', 'allow_ai_count'])
    assert.equal(Object.hasOwn(initial.security, field), false)
  const pin = '438cuf4ppB1EkzSvQ2S6NgL4ietKacHa1o8LWMRqzAdW'
  assert.deepEqual(initial.network.relay_urls, {value: ['https://47.122.109.66:7843/?rc-cert=' + pin], from: 'builtin'})
  for (const group of Object.values(initial))
    for (const field of Object.values(group)) assert.deepEqual(Object.keys(field).sort(), ['from','value'])
  assert.equal(initial.server.url.from, 'env')
  assert.deepEqual(initial.host.data_dir, {value: dir, from: 'env'})
  assert.equal(initial.agent.codex_bin.from, 'env')
  assert.deepEqual(await readdir(dir), [])
  const file = join(dir, 'settings.txt')
  const saved = 'relay=https://127.0.0.1:8801/\nrelay_primary=1\npublic_relays=0\n'
  await writeFile(file, saved)
  assert.equal(preview().network.relay_urls.from, 'local')
  assert.equal(preview().network.relay_primary.value, true)
  env.AIDESK_RELAY_URL = 'https://127.0.0.1:8802/'
  assert.equal(preview().network.relay_urls.from, 'env')
  const server = await startDeviceServer()
  t.after(server.close)
  const args = ['--managed', '--relay', 'https://127.0.0.1:8803/?rc-cert=' + pin, '--no-proxy', '--server', server.url]
  const expected = preview(...args)
  assert.equal(expected.network.relay_urls.from, 'cli')
  assert.deepEqual(expected.network.relay_urls.value, ['https://127.0.0.1:8803/?rc-cert=' + pin])
  assert.equal(expected.network.public_fallback.from, 'local')
  assert.equal(expected.network.public_fallback.value, false)
  assert.equal(expected.server.url.from, 'cli')
  assert.equal(expected.server.proxy_env.value, false)
  assert.throws(() => preview('--relay', 'https://example.org/?rc-cert=invalid'))
  assert.throws(() => preview('--server', 'https://user:secret@host/'))
  assert.deepEqual(await readdir(dir), ['settings.txt'])
  const child = spawn(executable, ['host', ...args], {env, stdio: ['pipe', 'pipe', 'ignore']})
  const stopped = once(child, 'exit')
  try {
    const lines = createInterface({input: child.stdout})
    let ready = false
    for await (const line of lines) {
      if (line === '@host-ready') {
        ready = true
        break
      }
    }
    assert.ok(ready, 'Host exited before readiness')
    env.AIDESK_RELAY_URL = 'invalid-in-client-environment'
    env.AIDESK_SERVER_URL = 'http://127.0.0.1:9'
    assert.throws(() => preview(), /invalid relay URL/)
    assert.deepEqual(show(), expected)
    assert.deepEqual(await client.runtime.config(), expected)
    assert.throws(() => run('config', 'show', '--server', env.AIDESK_SERVER_URL), /config preview/)
  } finally {
    client.disconnect()
    child.stdin.end()
    assert.equal((await stopped)[0], 0)
  }
  assert.throws(show, /config preview/)
  const raw = await readFile(join(dir, 'logs', 'runtime.log'), 'utf8')
  const events = raw.trim().split('\n').map(line => JSON.parse(line).fields)
  const configs = events.filter(e => e.message === 'config.loaded')
  const dataDirId = createHash('sha256').update(dir).digest('hex').slice(0, 16)
  const {data_dir, ...host} = expected.host
  assert.deepEqual(configs, [{message: 'config.loaded', ...expected,
    host: {...host, data_dir_id: {value: dataDirId, from: data_dir.from}}}])
  assert.equal(events.find(e => e.message === 'relay.configured').relay, expected.network.relay_urls.value[0])
  assert.ok(!raw.includes(dir) && !raw.includes('hidden-launcher'))
  assert.equal(await readFile(file, 'utf8'), saved)
})
