const assert = require('node:assert/strict')

// 在隔离窗口的最后阶段延迟远端响应，确认导航不需要等到前台列表返回。
module.exports = async (app, page) => {
  await app.evaluate(({ ipcMain }) => {
    const machine = {
      id: 'prefetch-test',
      name: '预加载设备',
      status: 'online',
      bound: true,
      deviceCode: '1234567890'
    }
    const directory = (name) => ({ name, kind: 'directory' })
    const listing = (...entries) => ({ entries, truncated: false })
    const root = '/home/test'
    const requests = []
    let release
    const pending = new Promise((resolve) => {
      release = resolve
    })
    const connections = [
      { endpointId: machine.id, route: 'direct', lan: true, rttMs: 9 },
      { endpointId: 'windows', route: 'relay', lan: false, rttMs: 36 }
    ]
    const handlers = {
      // 即使路径快照仍有旧连接，设备目录的离线状态也优先。
      'devices:connections': () => [...connections, { endpointId: 'offline', route: 'direct', lan: false }],
      'devices:list': () => ({
        machines: [
          { id: 'local', name: '本地机器', status: 'online' },
          machine,
          { ...machine, id: 'offline', name: '离线设备', status: 'offline' },
          { ...machine, id: 'unresponsive', name: '无响应设备' },
          { ...machine, id: 'windows', name: '盘符设备' }
        ],
        account: null
      }),
      'list-directory': async (_, request) => {
        requests.push(['root', request.machineId])
        if (request.machineId === 'unresponsive') throw Error('设备目录请求超时')
        if (request.machineId === 'windows')
          return {
            path: 'C:\\Users\\test',
            homePath: 'C:\\Users\\test',
            entries: [],
            roots: [
              { name: 'C:', path: 'C:\\' },
              { name: 'D:', path: 'D:\\' }
            ]
          }
        if (request.path) await pending
        return {
          path: request.path || root,
          homePath: root,
          roots: [],
          entries: request.path ? [] : [{ name: 'a', path: root + '/a' }]
        }
      },
      'device-files': async (_, request) => {
        if (request.action === 'jobs') return { jobs: [] }
        const path = request.location.path
        requests.push([request.action, path])
        if (request.action === 'prefetch') {
          const snapshots =
            path === root
              ? [
                  { path: root + '/a', ...listing(directory('b')) },
                  { path: root + '/a/b', ...listing(directory('c')) }
                ]
              : []
          return { snapshots }
        }
        if (path === 'C:\\') return { listing: listing(directory('Users')) }
        if (path === root) return { listing: listing(directory('a')) }
        await pending
        return { listing: listing(directory('updated')) }
      }
    }
    for (const [channel, handler] of Object.entries(handlers)) {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, handler)
    }
    globalThis.prefetchTest = { requests, release, connections }
  })
  await page.getByTitle('刷新设备').click()
  const direct = '直连（P2P） · 局域网 · 9 ms'
  const relay = '自建中继（Relay） · 36 ms'
  const project = page.locator('.machine')
  await project.getByTitle(direct).waitFor()
  await project.getByTitle(relay).waitFor()
  assert.equal(await project.locator('.connection-indicator').count(), 4)
  assert.equal(await project.locator('i').count(), 0)
  assert.equal(await page.locator('[data-machine=local] .machine .connection-indicator').count(), 0)
  const row = (name) => project.filter({hasText:name})
  const offline = row('离线设备')
  const offlineLabel = '设备离线 · 对方未登录或心跳超时'
  await offline.getByTitle(offlineLabel).waitFor()
  assert.ok(await offline.locator('.connection-indicator.offline').isVisible())
  assert.ok(await offline.locator('.device-add').isDisabled())
  assert.equal(await offline.locator('.device-viewer').count(), 0)
  const waiting = row('无响应设备')
  await waiting.getByTitle('正在确认连接状态').waitFor()
  const directRow = row('预加载设备')
  const opacity = (selector) => directRow.locator(selector).evaluate(el => getComputedStyle(el).opacity)
  await page.getByTitle('刷新设备').hover()
  assert.equal(await opacity('.device-add'), '1')
  assert.equal(await opacity('.device-usage'), '0')
  assert.equal(await opacity('.device-viewer'), '0')
  const position = await directRow.locator('.connection-indicator').boundingBox()
  await directRow.hover()
  assert.equal(await opacity('.device-usage'), '1')
  assert.equal(await opacity('.device-viewer'), '1')
  assert.deepEqual(await directRow.locator('.connection-indicator').boundingBox(),position)
  await waiting.getByTitle('设备在线 · 未能建立连接，点击设备重试').waitFor({ timeout: 12000 })
  assert.ok(await waiting.locator('.connection-indicator.disconnected').isVisible())
  assert.ok(await waiting.locator('.device-add').isEnabled())
  assert.ok(await waiting.locator('.device-viewer').isEnabled())
  await page.getByTitle('刷新设备').click()
  await waiting.getByTitle('正在确认连接状态').waitFor()
  await page.getByLabel('离线设备 AI 使用量').click()
  await page.getByRole('dialog', { name: 'AI 使用量' }).getByText('设备离线').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.view-switch').getByText('文件').click()
  const tree = page.locator('.device-branch')
  await tree.getByText('预加载设备').waitFor()
  await tree.getByTitle(offlineLabel).waitFor()
  await tree.getByTitle(direct).hover()
  await tree.getByTitle(relay).waitFor()
  await app.evaluate(async () => {
    const { requests } = globalThis.prefetchTest
    for (let i = 0; i < 100; i++) {
      if (
        ['/home/test', 'C:\\'].every((path) =>
          requests.some(([a, p]) => a === 'list' && p === path)
        )
      )
        return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw Error('首次点击前未预加载默认目录')
  })
  const initial = await app.evaluate(() => globalThis.prefetchTest.requests)
  assert(!initial.some(([, p]) => p === 'offline'))
  assert(initial.some(([, p]) => p === 'unresponsive'))
  assert.equal(await tree.getByText('D:').count(), 0)
  await tree.filter({ hasText: '盘符设备' }).getByLabel('展开').click()
  await tree.getByText('D:').waitFor()
  await tree.getByText('无响应设备').click()
  await tree.getByText('预加载设备').click()
  const folder = page.locator('.folder-pane:visible')
  const item = (name) => folder.locator('.file-row').getByText(name, { exact: true })
  await item('a').waitFor()
  await item('a').dblclick()
  await item('b').dblclick()
  await item('c').waitFor()
  await tree
    .filter({ has: page.getByTitle('/home/test/a', { exact: true }) })
    .getByLabel('展开')
    .click()
  await tree.getByTitle('/home/test/a/b', { exact: true }).waitFor()
  const requests = await app.evaluate(() => {
    const { requests, release } = globalThis.prefetchTest
    release()
    return requests
  })
  assert.equal(requests.filter(([a, p]) => a === 'root' && p === 'windows').length, 1)
  assert.equal(await page.getByText('设备目录请求超时', { exact: false }).count(), 0)
  for (const path of ['/home/test', '/home/test/a', '/home/test/a/b']) {
    for (const action of ['list', 'prefetch'])
      assert(requests.some(([a, p]) => a === action && p === path))
  }
  await item('updated').waitFor()
  assert.equal(await item('c').count(), 0)
  await app.evaluate(() => {
    const { connections } = globalThis.prefetchTest
    connections.pop()
    connections[0] = { endpointId: 'prefetch-test', route: 'public', lan: false }
  })
  await tree.getByTitle('公共中继（Relay）', { exact: true }).waitFor()
  assert.equal(await tree.locator('.connection-indicator').count(), 4)
  await tree.filter({hasText:'盘符设备'}).getByTitle('正在确认连接状态').waitFor()
  await app.evaluate(() => {
    globalThis.prefetchTest.connections.push({endpointId:'unresponsive',route:'direct',lan:false,rttMs:17})
  })
  await tree.getByTitle('直连（P2P） · 17 ms').waitFor()
  assert.equal(await project.locator('.connection-indicator.public').count(), 1)
  console.log('Device routes passed: shared indicators, LAN, RTT, relay switch and disconnect')
  console.log('Remote prefetch passed: delayed listings, tree, two-level navigation and refresh')
}
