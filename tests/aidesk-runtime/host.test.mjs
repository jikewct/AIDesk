import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { AIDeskClient } from '@aidesk/runtime-sdk'

const executable = process.env.AIDESK_RUNTIME_BIN
test(
  'isolated Rust Host: start, attach, restore, query devices, stop and reconnect',
  async () => {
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
      online: true
    }
    const server = createServer((req, res) => {
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/api/v1/auth/login')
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
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const options = {
      executable,
      dataDir,
      server: 'http://127.0.0.1:' + server.address().port,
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
      await peer.connect()
      client.disconnect()
      assert.equal((await peer.runtime.status()).endpointId, info.endpointId)
      assert.equal((await client.devices.identity()).endpointId, info.endpointId)
      assert.deepEqual(await client.auth.restore(), { authenticated: false, user: null })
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
      await client.devices.heartbeatStatus()
      const credentials = { username: user.username, password: 'test-only-password' }
      assert.equal((await client.auth.register(credentials)).username, user.username)
      const login = await client.auth.login(credentials)
      assert.equal(login.deviceBound, false)
      assert.ok(login.bindingError)
      assert.equal((await client.auth.me()).username, user.username)
      assert.equal((await client.devices.list())[0].deviceCode, device.device_code)
      assert.equal((await client.devices.get(device.device_code)).endpointId, device.endpoint_id)
      assert.equal((await client.devices.directory()).devices.length, 1)
      stop()
      assert.equal((await client.runtime.status()).endpointId, info.endpointId)
      assert.equal((await projects.list())[0].name, '示例项目')
      assert.equal((await client.auth.restore()).authenticated, true)
      await client.auth.logout()
      await client.runtime.stop()
    } finally {
      server.close()
      stop()
      await rm(dataDir, { recursive: true, force: true })
    }
  }
)
