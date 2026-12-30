import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { validateReleaseVersion } from './release.mjs'
import { readManifest, verifyDownload } from '../aidesk-desktop/src/main/releases.ts'

const repo = 'jikewct/AIDesk'
const targets = ['win-x64', 'mac-arm64', 'mac-x64']
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const run = (command, args, input) =>
  execFileSync(command, args, { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 }).trim()
const versionOf = (tag) => {
  if (!/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag)) throw Error('无法比较版本 ' + tag)
  return tag
    .slice(1)
    .split('.')
    .reduce((n, v) => n * 65536 + Number(v), 0)
}

// 从可信配置获得公钥，不能使用待发布目录里的公钥来验证同一批文件。
function publicKey(target) {
  const suffix = target.replace('-', '_').toUpperCase()
  const key =
    process.env['AIDESK_UPDATE_PUBLIC_KEY_' + suffix] || process.env.AIDESK_UPDATE_PUBLIC_KEY
  if (key) return createPublicKey(key).export({ format: 'pem', type: 'spki' })
  const path = process.env.AIDESK_UPDATE_KEY || join(homedir(), '.aidesk-build/AIDesk-release.pem')
  return createPublicKey(readFileSync(path)).export({ format: 'pem', type: 'spki' })
}

export async function collectRelease(root, version, platforms = targets, trust = publicKey) {
  const items = []
  for (const target of platforms) {
    if (!targets.includes(target)) throw Error('未知平台 ' + target)
    const dir = join(root, target)
    const manifest = 'latest-' + target + '.json'
    const bytes = readFileSync(join(dir, manifest))
    if (bytes.length > 16384) throw Error('清单过大')
    const release = readManifest(
      { test: false, version: '0.0.0', publicKey: trust(target) },
      bytes.toString(),
      target
    )
    // 单独重试时从已验签的清单读取版本，多平台产物必须一致。
    if (!release) throw Error('版本无效 ' + target)
    version ??= release.version
    if (release.version !== version) throw Error('版本不一致 ' + target)
    await verifyDownload({ ...release, path: join(dir, release.file) })
    items.push({ ...release, target, dir, manifest, manifestHash: hash(bytes) })
  }
  return { version, items }
}

function filesOf(plan) {
  return plan.items.flatMap((item) => [
    { name: item.file, path: join(item.dir, item.file), digest: item.sha256 },
    { name: item.manifest, path: join(item.dir, item.manifest), digest: item.manifestHash }
  ])
}

function api(path, body, method = 'POST') {
  const args = ['api', 'repos/' + repo + '/' + path]
  if (body) args.push('-X', method, '--input', '-')
  return JSON.parse(run('gh', args, body && JSON.stringify(body)))
}

export function validateAssets(assets, files) {
  for (const asset of assets) {
    const local = files.find((file) => file.name === asset.name)
    if (!local || asset.state !== 'uploaded' || asset.digest !== 'sha256:' + local.digest)
      throw Error('GitHub 附件冲突或校验失败 ' + asset.name)
  }
  return files.filter((file) => !assets.some((asset) => asset.name === file.name))
}

export function prepareGithub(plan, files, request = api, execute = run) {
  const tag = 'v' + plan.version
  const releases = request('releases?per_page=100')
  const existing = releases.find((r) => r.tag_name === tag)
  if (
    releases.some(
      (r) =>
        !r.draft &&
        !r.prerelease &&
        /^v\d+\.\d+\.\d+$/.test(r.tag_name) &&
        versionOf(r.tag_name) > versionOf(tag)
    )
  )
    throw Error('GitHub 已有更高版本')
  if (existing?.prerelease) throw Error('同名预发布版本已存在')
  const sha = execute('git', ['rev-parse', 'HEAD'])
  if (existing?.draft && existing.target_commitish !== sha) throw Error('同名草稿来自其他提交')
  if (existing) validateAssets(existing.assets, files)
  const commit = request('commits/' + sha)
  if (commit.sha !== sha) throw Error('当前提交未推送')
  const refs = request('git/matching-refs/tags/' + tag)
  const ref = refs.find((r) => r.ref === 'refs/tags/' + tag)
  if (ref && request('commits/' + tag).sha !== sha) throw Error('同名标签来自其他提交')
  return () => {
    const release =
      existing ??
      request('releases', {
        tag_name: tag,
        target_commitish: sha,
        name: 'AIDesk ' + plan.version,
        body: plan.items[0].notes,
        draft: true
      })
    const missing = validateAssets(release.assets, files)
    if (!release.draft && missing.length) throw Error('已发布版本缺少附件，禁止覆盖')
    if (missing.length)
      execute('gh', ['release', 'upload', tag, '--repo', repo, ...missing.map((f) => f.path)])
    if (validateAssets(request('releases/' + release.id + '/assets'), files).length)
      throw Error('GitHub 附件不完整')
    if (release.draft)
      request('releases/' + release.id, { draft: false, make_latest: 'true' }, 'PATCH')
    if (request('releases/latest').tag_name !== tag)
      throw Error('GitHub Latest 尚未指向 ' + tag + '，请重试')
  }
}

// 安装包已在两端分别核对全量摘要。公网再验证实际客户端下载路径及清单内容。
async function probe(base, item, version, manifest) {
  const path = manifest
    ? 'latest/download/' + item.manifest
    : 'download/v' + version + '/' + item.file
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(base + path, {
        headers: manifest ? { 'Cache-Control': 'no-cache' } : { Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(20000)
      })
      if (!response.url.startsWith('https:')) throw Error('非 HTTPS 下载')
      if (manifest) {
        if (response.ok && hash(Buffer.from(await response.arrayBuffer())) === item.manifestHash)
          return
      } else {
        await response.body?.cancel()
        if (
          (response.status === 206 &&
            response.headers.get('content-range') === 'bytes 0-0/' + item.size) ||
          (response.status === 200 && Number(response.headers.get('content-length')) === item.size)
        )
          return
      }
    } catch {}
    if (attempt < 4) await delay(2000 * 2 ** attempt)
  }
  throw Error('公网下载验证失败 ' + base + path)
}

export async function publish(plan, { ecsOnly = false, execute = run, verify = probe } = {}) {
  const files = filesOf(plan)
  const stage = '.incoming-' + randomUUID()
  const work = mkdtempSync(join(tmpdir(), 'aidesk-publish-'))
  const remote = 'aidesk-deploy/updates'
  const ecs = 'https://47.122.109.66/releases/'
  const github = 'https://github.com/' + repo + '/releases/'
  const ssh = (cmd, input) =>
    execute('ssh', ['-o', 'BatchMode=yes', 'ali_66', 'cd ' + remote + ' && ' + cmd], input)
  const script = readFileSync('deploy/aidesk-desktop/updates/publish.py')
  const check = (base, manifest) =>
    Promise.all(plan.items.map((item) => verify(base, item, plan.version, manifest)))
  let created = false
  try {
    const activateGithub = ecsOnly ? undefined : prepareGithub(plan, files)
    const metadata = join(work, 'plan.json')
    writeFileSync(
      metadata,
      JSON.stringify({
        version: plan.version,
        items: plan.items.map(({ target, manifestHash }) => ({ target, manifestHash }))
      })
    )
    ssh('mkdir -m 700 ' + stage)
    created = true
    console.log('上传并校验 ECS 版本文件')
    execute('scp', [
      '-q',
      '-o',
      'BatchMode=yes',
      metadata,
      ...files.map((f) => f.path),
      'ali_66:' + remote + '/' + stage + '/'
    ])
    ssh('python3 - stage ' + stage, script)
    await check(ecs, false)
    if (activateGithub) {
      console.log('创建或复用 GitHub 草稿，校验全部附件')
      activateGithub()
      await check(github, false)
      await check(github, true)
    }
    ssh('python3 - activate ' + stage, script)
    await check(ecs, true)
    console.log((ecsOnly ? 'ECS' : '双源') + '发布完成 v' + plan.version)
  } finally {
    rmSync(work, { recursive: true, force: true })
    if (created) ssh('find ' + stage + ' -maxdepth 1 -type f -delete && rmdir ' + stage)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args[0] === '--ci') {
    if (args.length !== 2) throw Error('用法：npm run release:ci -- 0.1.6')
    const version = validateReleaseVersion(args[1])
    const notes = process.env.AIDESK_RELEASE_NOTES || ''
    if (notes.length > 1000) throw Error('更新说明最多 1000 个字符')
    console.log(
      run(
        'gh',
        ['workflow', 'run', 'desktop-release.yml', '--repo', repo, '--ref', 'main', '--json'],
        JSON.stringify({ version, notes, publish: 'true' })
      )
    )
    console.log('已提交正式构建发布请求，请在 GitHub Actions 查看结果。')
    process.exit(0)
  }
  const ecsOnly = args[0] === '--ecs'
  if (args.length > 2 || (args.length && !ecsOnly && args[0] !== '--check'))
    throw Error('用法：release:ecs [平台|all] 或 release:check [平台]')
  let target = args[1]
  if (ecsOnly && !target) {
    if (process.platform === 'darwin') target = 'mac-' + process.arch
    else if (process.platform === 'win32') target = 'win-' + process.arch
    else throw Error('请指定发布平台 win-x64、mac-arm64、mac-x64 或 all')
  }
  const plan = await collectRelease(
    resolve(process.env.AIDESK_DIST_DIR || 'dist'),
    process.env.AIDESK_RELEASE_VERSION,
    target && target !== 'all' ? [target] : targets
  )
  console.log('正式产物验签通过', plan.version, plan.items.map((item) => item.target).join(', '))
  if (args[0] !== '--check') await publish(plan, { ecsOnly })
}
