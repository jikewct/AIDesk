import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DirectoryCache } from '../src/renderer/src/components/files/directory-cache'

test('预取只保留最新排队路径，不覆盖前台元数据，清空后丢弃在途结果', async () => {
  const requests: string[] = []
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }
  const first = deferred()
  const second = deferred()
  const cache = new DirectoryCache(async (path) => {
    requests.push(path)
    await (requests.length === 1 ? first : second).promise
    return [
      { path: path + '/child', entries: [{ name: 'nested', kind: 'directory' }], truncated: false }
    ]
  })
  const running = cache.preload('/root')
  await cache.preload('/other')
  await cache.preload('/root/child')
  assert.deepEqual(requests, ['/root'])
  const current = { entries: [{ name: 'file', kind: 'file' as const, size: 42 }], truncated: false }
  cache.save('/root/child', current)
  first.resolve()
  await running
  assert.equal(cache.get('/root/child'), current)
  assert.deepEqual(requests, ['/root', '/root/child'])
  cache.dispose()
  second.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(cache.get('/root/child/child'), undefined)
})
test('树和文件列表复用预取结果，失败不会阻断后续读取', async () => {
  const cache = new DirectoryCache(async (path) => {
    if (path === '/bad') throw Error('offline')
    return [
      {
        path: '/a',
        entries: [
          { name: 'b', kind: 'directory' },
          { name: 'x', kind: 'file' }
        ],
        truncated: false
      }
    ]
  })
  await cache.preload('/bad')
  await cache.preload('/')
  assert.deepEqual(cache.directories('/a'), [{ name: 'b', path: '/a/b' }])
  assert.equal(cache.get('/a')?.entries.length, 2)
})

test('首次点击复用设备和默认目录的在途请求，失败后可重试', async () => {
  const cache = new DirectoryCache(async () => [])
  const failed = () => Promise.reject(Error('offline'))
  const first = cache.root(failed)
  assert.equal(cache.root(failed), first)
  await assert.rejects(first, /offline/)
  const root = {
    name: 'home',
    parentPath: '/',
    truncated: false,
    path: '/home',
    homePath: '/home',
    roots: [],
    entries: []
  }
  assert.equal(await cache.root(async () => root), root)
  const listing = { entries: [], truncated: false }
  const request = cache.list('/home', async () => ({ listing }))
  assert.equal(cache.list('/home', failed), request)
  await request
  assert.equal(cache.get('/home'), listing)
})
