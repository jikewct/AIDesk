import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { nextVersion } from '../../scripts/release-ecs.mjs'
import {
  collectRelease,
  validateAssets,
  prepareGithub,
  publish
} from '../../scripts/publish-desktop.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const trust = () => publicKey.export({ format: 'pem', type: 'spki' })
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const targets = ['win-x64', 'mac-arm64', 'mac-x64']
const script = resolve('deploy/aidesk-desktop/updates/publish.py')
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'aidesk-publish-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function generate(root, version, content = 'package') {
  for (const target of targets) {
    const dir = join(root, target)
    mkdirSync(dir, { recursive: true })
    const file =
      target === 'win-x64'
        ? 'AIDesk-Setup-' + version + '-x64.exe'
        : 'AIDesk-' + version + '-' + target + '.dmg'
    const bytes = Buffer.from(content + target)
    writeFileSync(join(dir, file), bytes)
    const payload = JSON.stringify({
      product: 'AIDesk',
      version,
      file,
      size: bytes.length,
      sha256: sha256(bytes)
    })
    writeFileSync(
      join(dir, 'latest-' + target + '.json'),
      JSON.stringify({
        payload,
        signature: sign(null, Buffer.from(payload), privateKey).toString('base64')
      })
    )
  }
  return collectRelease(root, version, targets, trust)
}
test('拒绝错误公钥、混合版本、缺少平台及被修改的安装包', async (t) => {
  const root = temporary(t)
  const { items } = await generate(root, '1.2.3')
  assert.equal(items.length, 3)
  const wrong = generateKeyPairSync('ed25519').publicKey
  await assert.rejects(
    collectRelease(root, '1.2.3', targets, () => wrong),
    /签名无效/
  )
  await assert.rejects(collectRelease(root, '1.2.4', targets, trust), /版本不一致/)
  rmSync(join(items[2].dir, items[2].manifest))
  await assert.rejects(collectRelease(root, '1.2.3', targets, trust), /ENOENT/)
  writeFileSync(join(items[0].dir, items[0].file), 'broken')
  await assert.rejects(collectRelease(root, '1.2.3', targets, trust), /安装包校验失败/)
})

test('GitHub 草稿重试只补缺失附件，拒绝覆盖或接受未完成上传', () => {
  const files = [
    { name: 'a', digest: 'abc' },
    { name: 'b', digest: 'def' }
  ]
  const asset = { name: 'a', digest: 'sha256:abc', state: 'uploaded' }
  assert.deepEqual(validateAssets([asset], files), files.slice(1))
  for (const change of [{ state: 'starter' }, { digest: 'invalid' }, { name: 'unknown' }])
    assert.throws(() => validateAssets([{ ...asset, ...change }], files), /附件冲突/)
})

test('ECS 分阶段发布，校验中断重试、不可变版本和禁止降级', async (t) => {
  const root = temporary(t)
  const stage = join(root, 'incoming')
  const latest = join(root, 'releases', 'latest', 'download', 'latest-win-x64.json')
  const prepare = async (version, content) => {
    const plan = await generate(root, version, content)
    rmSync(stage, { force: true, recursive: true })
    mkdirSync(stage)
    for (const item of plan.items)
      for (const file of [item.file, item.manifest])
        copyFileSync(join(item.dir, file), join(stage, file))
    writeFileSync(join(stage, 'plan.json'), JSON.stringify(plan))
    return plan.items
  }
  const run = (phase, expected) => {
    const result = spawnSync(
      process.platform === 'win32' ? 'python' : 'python3',
      [script, phase, 'incoming'],
      { cwd: root, encoding: 'utf8' }
    )
    if (result.error) throw result.error
    if (expected) {
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, expected)
    } else assert.equal(result.status, 0, result.stderr)
  }
  const items = await prepare('1.0.9')
  writeFileSync(join(stage, items[2].file), 'bad')
  run('stage', /摘要不符/)
  assert.ok(!existsSync(latest))
  await prepare('1.0.9')
  run('stage')
  assert.ok(!existsSync(latest))
  writeFileSync(join(stage, items[2].manifest), 'bad')
  run('activate', /清单传输校验失败/)
  assert.ok(!existsSync(latest))
  await prepare('1.0.9')
  run('stage')
  run('activate')
  const original = readFileSync(latest)
  await prepare('1.0.9')
  run('stage')
  run('activate')
  await prepare('1.0.9', 'replacement')
  run('stage', /禁止降级或改写/)
  await prepare('1.0.8')
  run('stage', /禁止降级或改写/)
  assert.deepEqual(readFileSync(latest), original)
  await prepare('1.0.10')
  run('stage')
  assert.deepEqual(readFileSync(latest), original)
  run('activate')
  assert.equal(JSON.parse(JSON.parse(readFileSync(latest)).payload).version, '1.0.10')
})

test('GitHub 先保存草稿，校验通过后才设为 Latest，重试不重复发布', () => {
  const events = []
  const plan = { version: '1.2.3', items: [{ notes: '说明' }] }
  const files = [{ name: 'asset', path: 'local', digest: 'abc' }]
  const releases = []
  const request = (path, data, method) => {
    if (path === 'releases?per_page=100') return releases
    if (path === 'commits/sha') return { sha: 'sha' }
    if (path === 'git/matching-refs/tags/v1.2.3') return []
    if (path === 'releases') {
      assert.equal(data.draft, true)
      events.push('draft')
      releases.push({ ...data, id: 1, assets: [] })
      return releases[0]
    }
    if (path === 'releases/1/assets') return releases[0].assets
    if (path === 'releases/1' && method === 'PATCH') {
      assert.deepEqual(data, { draft: false, make_latest: 'true' })
      events.push('publish')
      Object.assign(releases[0], data)
      return releases[0]
    }
    if (path === 'releases/latest') return releases[0]
    assert.fail(path)
  }
  let fail = true
  const execute = (command, args) => {
    if (command === 'git') return 'sha'
    assert.deepEqual(args, ['release', 'upload', 'v1.2.3', '--repo', 'jikewct/AIDesk', 'local'])
    events.push('upload')
    if (!fail) releases[0].assets = [{ name: 'asset', state: 'uploaded', digest: 'sha256:abc' }]
  }
  const publish = () => prepareGithub(plan, files, request, execute)()
  assert.throws(publish, /附件不完整/)
  assert.equal(releases[0].draft, true)
  fail = false
  publish()
  publish()
  assert.deepEqual(events, ['draft', 'upload', 'upload', 'publish'])
  releases.push({ tag_name: 'v1.3.0' })
  assert.throws(publish, /更高版本/)
})

test('ECS 单端发布只使用 SSH 和 SCP，公网校验失败不切换清单', async (t) => {
  const root = temporary(t)
  await generate(root, '1.2.3')
  const plan = await collectRelease(root, '1.2.3', ['win-x64'], trust)
  const events = []
  let reachable = false
  const execute = (command, args) => {
    assert.ok(['ssh', 'scp'].includes(command))
    if (command === 'scp') {
      assert.deepEqual(
        JSON.parse(readFileSync(args[3])).items.map((item) => item.target),
        ['win-x64']
      )
      assert.deepEqual(
        args.slice(4, -1),
        [plan.items[0].file, plan.items[0].manifest].map((file) => join(root, 'win-x64', file))
      )
      assert.match(args.at(-1), /^ali_66:aidesk-deploy\/updates\//)
      events.push('upload')
    } else {
      assert.equal(args[2], 'ali_66')
      events.push(args.at(-1).split(' && ')[1].replace('python3 - ', '').split(' ')[0])
    }
  }
  const verify = async (base, item, version, manifest) => {
    assert.equal(base, 'https://47.122.109.66/releases/')
    assert.equal(item.target, 'win-x64')
    assert.equal(version, '1.2.3')
    events.push(manifest ? 'manifest' : 'asset')
    if (!reachable) throw Error('公网不可用')
  }
  const release = () => publish(plan, { ecsOnly: true, execute, verify })
  await assert.rejects(release(), /公网不可用/)
  assert.deepEqual(events, ['mkdir', 'upload', 'stage', 'asset', 'find'])
  events.length = 0
  reachable = true
  await release()
  assert.deepEqual(events, ['mkdir', 'upload', 'stage', 'asset', 'activate', 'manifest', 'find'])
})

test('ECS 一键发布支持三种递增和指定版本，拒绝降级、同版本和溢出', () => {
  assert.equal(nextVersion('0.1.9', 'patch'), '0.1.10')
  assert.equal(nextVersion('0.1.9', 'minor'), '0.2.0')
  assert.equal(nextVersion('0.1.9', 'major'), '1.0.0')
  assert.equal(nextVersion('0.1.9', '0.1.15'), '0.1.15')
  for (const input of ['0.1.9', '0.0.99', '01.2.3', 'v1.0.0', '1.0.65536', 'latest'])
    assert.throws(() => nextVersion('0.1.9', input))
  assert.throws(() => nextVersion('1.1.65535', 'patch'))
})
