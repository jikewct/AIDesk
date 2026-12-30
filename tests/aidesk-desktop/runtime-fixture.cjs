const { createServer } = require('node:net')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
module.exports = async function runtimeFixture(dir, loggedIn = true) {
  const data = path.join(dir, 'runtime')
  fs.mkdirSync(data)
  const key = path.join(data, 'device.key')
  fs.writeFileSync(key, '')
  const endpoint_id = '0'.repeat(64)
  const token = Array(32).fill(5)
  const heartbeat = { state: 'online', device_code: '0000000001', last_success_at: 1, error: null }
  const user = (username) => ({
    username,
    id: username === 'second' ? '2' : '1',
    role: 'user',
    status: 'active',
    created_at: '2026-12-27'
  })
  const device = (name, i) => ({
    id: String(i + 1),
    device_code: String(i + 1).padStart(10, '0'),
    name,
    endpoint_id: '0abc'[i].repeat(64),
    platform: i === 1 ? 'windows' : 'macos',
    runtime_version: 'test',
    extends: { device_online: true, account_logged_in: true },
    is_current: i === 0,
    bound_at: 'today',
    last_seen_at: null,
    created_at: 'today'
  })
  let account = loggedIn ? user('first') : null
  let devices = ['本地机器', 'GPU-01', 'MacBook Pro', 'Windows-PC'].map(device)
  const stores = new Map()
  const server = createServer((socket) => {
    socket.on('error', () => {})
    let buffer = Buffer.alloc(0)
    let ai = false
    function push(frame) {
      const body = Buffer.from(JSON.stringify(frame))
      const size = Buffer.alloc(4)
      size.writeUInt32BE(body.length)
      socket.write(Buffer.concat([size, body]))
    }
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (ai) {
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE()) {
          const length = buffer.readUInt32BE()
          const { type, id, method, params } = JSON.parse(buffer.subarray(4, 4 + length))
          buffer = buffer.subarray(4 + length)
          if (type === 'ping') {
            push({ type: 'pong' })
            continue
          }
          const result =
            method === 'ai.provider.list'
              ? { providers: [] }
              : method === 'ai.session.unsubscribe'
                ? { unsubscribed: true }
                : {
                    sessions: [],
                    page: { has_before: false, before_cursor: null },
                    subscription_id: params.watch ? id : undefined
                  }
          push({ type: 'response', id, result })
        }
        return
      }
      if (buffer.length < 36 || buffer.length < 36 + buffer.readUInt32BE(32)) return
      if (!buffer.subarray(0, 32).equals(Buffer.from(token))) return socket.destroy()
      // 连接快照和 JSON RPC 共用带长度前缀的本地 IPC。
      const command = buffer.subarray(36).toString()
      if (command === 'assist-code' || command === 'assist-cancel') {
        const issued = command === 'assist-code'
        if (!issued) fs.writeFileSync(path.join(dir, 'invite-cancelled'), '')
        const body = Buffer.from('ok\t' + (issued ? 'rc1' + 'a'.repeat(88) : ''))
        const size = Buffer.alloc(4)
        size.writeUInt32BE(body.length)
        return socket.end(Buffer.concat([size, body]))
      }
      if (command === 'peek') {
        const body = Buffer.from(`ok\tme\t${endpoint_id}\tLocal\ndev\t${'a'.repeat(64)}\tGPU-01\t\t\tonline\t8\t1\t1\n`)
        const size = Buffer.alloc(4)
        size.writeUInt32BE(body.length)
        return socket.end(Buffer.concat([size, body]))
      }
      const { id, method, params } = JSON.parse(buffer.subarray(36))
      const response = { version: 1, id }
      const info = { endpoint_id, heartbeat }
      switch (method) {
        case 'runtime.info':
          response.result = {
            ...info,
            api_version: 1,
            runtime_version: 'test',
            server_origin: 'http://localhost',
            methods: [
              'project.list',
              'project.open',
              'project.remove',
              'project.rename',
              'project.session.list',
              'ai.connect'
            ]
          }
          break
        case 'runtime.status':
          response.result = {
            ...info,
            version: 'test',
            user: account,
            device_code: heartbeat.device_code,
            node_running: true
          }
          break
        case 'device.identity':
          response.result = { endpoint_id, key_path: key }
          break
        case 'auth.restore':
          response.result = { authenticated: !!account, user: account }
          break
        case 'auth.register':
          response.result = user(params.username)
          break
        case 'auth.login':
          account = user(params.username)
          response.result = { user: account, device_bound: true, binding_error: null }
          break
        case 'auth.logout':
          account = null
          response.result = null
          break
        case 'device.directory':
          if (fs.existsSync(path.join(dir, 'offline')))
            response.error = { code: 'network_error', message: 'offline' }
          else {
            const signedOut = fs.existsSync(path.join(dir, 'signed-out'))
            response.result = {
              user: account,
              devices: devices.map((d) => signedOut && d.name === 'MacBook Pro'
                ? { ...d, extends: { device_online: true, account_logged_in: false } }
                : (signedOut && d.name === 'Windows-PC') || (d.name === 'GPU-01' && fs.existsSync(path.join(dir, 'heartbeat-timeout')))
                  ? { ...d, extends: { device_online: false, account_logged_in: true } }
                  : d)
            }
          }
          break
        case 'device.bind':
          devices.unshift(device('本地机器', 0))
          response.result = devices[0]
          break
        case 'device.rename':
          response.result = devices.find((d) => d.device_code === params.device_code)
          response.result.name = params.name
          break
        case 'device.unbind':
          devices = devices.filter((d) => d.device_code !== params.device_code)
          response.result = null
          break
        case 'ai.connect':
          ai = true
          buffer = Buffer.alloc(0)
          return push({
            type: 'response',
            id,
            result: {
              protocol: 2,
              endpoint_id: params.expected_endpoint_id ?? endpoint_id,
              features: ['snapshot', 'batch', 'reset', 'list_watch'],
              methods: ['ai.provider.list', 'ai.session.list', 'ai.session.unsubscribe']
            }
          })
        case 'project.session.list':
          response.result = []
          break
        case 'project.list':
        case 'project.open':
        case 'project.rename':
        case 'project.remove': {
          const device =
            params.device_code && devices.find((d) => d.device_code === params.device_code)
          if (
            params.device_code &&
            (!account || !device || device.endpoint_id !== params.expected_endpoint_id)
          ) {
            response.error = { code: 'forbidden', message: 'wrong route' }
            break
          }
          const key = device ? account.id + ':' + device.endpoint_id : 'local'
          const projects = stores.get(key) ?? []
          stores.set(key, projects)
          if (method === 'project.list') {
            response.result = projects.filter((p) => !p.hidden)
            break
          }
          if (method === 'project.open') {
            if (!device && !fs.statSync(params.path, { throwIfNoEntry: false })?.isDirectory()) {
              response.error = { code: 'path_unavailable', message: 'directory missing' }
              break
            }
            let project = projects.find((p) => p.path === params.path)
            if (!project) {
              project = {
                id: 'prj_' + projects.length,
                name: params.path.split(/[\\/]/).pop(),
                path: params.path,
                last_opened_at: 1
              }
              projects.push(project)
            }
            project.hidden = false
            response.result = project
            break
          }
          const project = projects.find((p) => p.id === params.project_id && !p.hidden)
          if (!project) response.error = { code: 'not_found', message: 'missing project' }
          else if (method === 'project.rename') {
            project.name = params.name
            response.result = project
          } else {
            project.hidden = true
            response.result = null
          }
          break
        }
        default:
          throw Error(method)
      }
      const body = Buffer.from(JSON.stringify(response))
      const size = Buffer.alloc(4)
      size.writeUInt32BE(body.length)
      socket.end(Buffer.concat([size, body]))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  fs.writeFileSync(
    path.join(data, 'node-ipc.json'),
    JSON.stringify({ endpoint_id, token, address: '127.0.0.1:' + server.address().port }),
    { mode: 0o600 }
  )
  return {
    AIDESK_DATA_DIR: data,
    AIDESK_SERVER_URL: 'http://localhost',
    AIDESK_RUNTIME_BIN: path.join(__dirname, 'fixture.cjs')
  }
}
