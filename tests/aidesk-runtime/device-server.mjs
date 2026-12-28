import { createServer } from 'node:http'
import { once } from 'node:events'

// 每个测试目录使用独立的匿名设备注册服务，账号接口由调用方提供。
export async function startDeviceServer(handleAccount) {
  let endpoint_id
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (!req.headers.authorization && req.url === '/api/v1/devices/challenges') {
      let body = ''
      for await (const chunk of req) body += chunk
      endpoint_id = JSON.parse(body).endpoint_id
      const challenge_id = 'c'.repeat(64)
      const message = `aidesk/device-registration/v2\n${challenge_id}\n${endpoint_id}`
      res.end(JSON.stringify({ challenge_id, message, expires_in: 30 }))
    } else if (!req.headers.authorization && req.url === '/api/v1/devices/register') {
      req.resume()
      res.end(JSON.stringify({
        id: '1', device_code: '0123456788', endpoint_id, name: 'Local',
        platform: process.platform, runtime_version: '1', created_at: '2026-01-01'
      }))
    } else if (handleAccount) {
      handleAccount(req, res)
    } else {
      req.resume()
      res.writeHead(503).end(JSON.stringify({ error: { code: 'unavailable' } }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => server.close() }
}
