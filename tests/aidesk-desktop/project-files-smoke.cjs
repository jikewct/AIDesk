const { launchElectron } = require('./electron.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path')
async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidesk-tree-ui-'))
  const project = path.join(dir, 'AIDesk project'),
    other = path.join(dir, 'Other project')
  fs.mkdirSync(path.join(project, 'src', 'components'), { recursive: true })
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(project, 'README.md'), '# AIDesk 项目\n本机文件预览正常\n')
  fs.writeFileSync(path.join(project, 'src', 'main.ts'), 'export const project = "AIDesk"\n')
  fs.writeFileSync(path.join(project, 'src', 'components', 'App.tsx'), 'export function App() {}\n')
  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"aidesk"}\n')
  fs.writeFileSync(path.join(project, '.hidden'), 'hidden')
  fs.writeFileSync(path.join(project, 'image.bin'), Buffer.from([0, 255, 4]))
  fs.writeFileSync(path.join(other, 'other.txt'), 'another project')
  const app = await launchElectron({
    args: [path.resolve(__dirname, '../../aidesk-desktop'), '--disable-gpu', '--user-data-dir=' + path.join(dir, 'profile')],
    env: {
      ...process.env,
      ...(await require('./runtime-fixture.cjs')(dir)),
      AIDESK_TEST_HOST: path.join(dir, 'host'),
    },
    timeout: 12000
  })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const files = page.locator('.project-explorer')
    const node = (path) => files.locator(`[data-project-path=${JSON.stringify(path)}]`)
    const workspace = page.locator('.task-workspace:not([hidden])')
    const createTask = async (machine, name, folder) => {
      if (machine === '本地机器')
        await app.evaluate(({ dialog }, folder) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
        }, folder)
      await page.getByTitle(`在 ${machine} 新建项目`, { exact: true }).click()
      await page.getByRole('button', { name: '选择目录', exact: true }).click()
      if (machine !== '本地机器') {
        const picker = page.getByRole('dialog', { name: '选择远程项目目录', exact: true })
        await picker.getByRole('button', { name: 'Projects', exact: true }).click()
        await picker.getByRole('button', { name: '选择此目录', exact: true }).click()
      }
      await page.getByLabel('项目名称').fill(name)
      await page.getByRole('button', { name: '创建项目', exact: true }).click()
      await files.locator('.project-root').getByText(name, { exact: true }).waitFor()
    }
    await createTask('本地机器', 'AIDesk 开发', project)
    await node('src').click()
    await node('src').click({ button: 'right' })
    if (process.env.AIDESK_CONTEXT_SCREENSHOT)
      await page.screenshot({ path: process.env.AIDESK_CONTEXT_SCREENSHOT })
    await page.getByRole('menuitem', { name: '新建文件', exact: true }).click()
    let create = page.getByRole('dialog', { name: '新建文件', exact: true })
    await create.getByLabel('文件名称', { exact: true }).fill('created.ts')
    await create.getByRole('button', { name: '创建', exact: true }).click()
    await node('src/created.ts').waitFor()
    await node('src/main.ts').click()
    await workspace
      .locator('.file-preview-code')
      .filter({ hasText: 'export const project' })
      .waitFor()
    await node('src/main.ts').click()
    assert.equal(await workspace.locator('.aidesk-tab').count(), 3)
    await node('src/main.ts').click({ button: 'right' })
    await page.getByRole('menuitem', { name: '新建文件夹', exact: true }).click()
    create = page.getByRole('dialog', { name: '新建文件夹', exact: true })
    await create.getByLabel('文件夹名称').fill('new-folder')
    await create.getByRole('button', { name: '创建', exact: true }).click()
    await node('src/new-folder').waitFor()
    assert.ok(fs.statSync(path.join(project, 'src/new-folder')).isDirectory())
    await node('src').click({ button: 'right' })
    await page.getByRole('menuitem', { name: '新建文件', exact: true }).click()
    create = page.getByRole('dialog', { name: '新建文件', exact: true })
    await create.getByLabel('文件名称', { exact: true }).fill('main.ts')
    await create.getByRole('button', { name: '创建', exact: true }).click()
    await create.getByRole('alert').filter({ hasText: '已存在' }).waitFor()
    await create.getByRole('button', { name: '取消', exact: true }).click()
    await node('README.md').click()
    await workspace
      .locator('.file-preview-code:visible')
      .filter({ hasText: '本机文件预览正常' })
      .waitFor()
    assert.equal(await node('.hidden').count(), 0)
    await files.getByTitle('显示隐藏文件', { exact: true }).click()
    await node('.hidden').waitFor()
    await files.getByTitle('隐藏隐藏文件', { exact: true }).click()
    await page.waitForFunction(() => !document.querySelector('[data-project-path=".hidden"]'))
    fs.writeFileSync(path.join(project, 'new-file.ts'), 'export const added = true\n')
    await files.getByTitle('刷新项目文件', { exact: true }).click()
    await node('new-file.ts').waitFor()
    await node('image.bin').click()
    await workspace
      .getByText('此文件为二进制文件或非 UTF-8 文本，暂不支持预览', { exact: true })
      .waitFor()
    await createTask('本地机器', '另一个项目', other)
    await node('other.txt').waitFor()
    assert.equal(await node('README.md').count(), 0)
    await page.locator('.task-select').getByText('AIDesk 开发', { exact: true }).click()
    await node('README.md').waitFor()
    const before = await files.boundingBox(),
      handle = await page.getByRole('separator', { name: '调整项目文件面板宽度' }).boundingBox()
    await page.mouse.move(handle.x + 3, handle.y + 120)
    await page.mouse.down()
    await page.mouse.move(handle.x - 55, handle.y + 120, { steps: 5 })
    await page.mouse.up()
    assert.ok((await files.boundingBox()).width > before.width + 30)
    await files.getByTitle('收起项目文件', { exact: true }).click()
    assert.equal(await files.count(), 0)
    await page.reload()
    await page.getByTitle('显示项目文件', { exact: true }).click()
    await node('README.md').waitFor()
    assert.equal(await workspace.locator('.aidesk-tab').count(), 1)
    const remoteCreate = async () => {
      await files.locator('.project-root').click({ button: 'right' })
      await page.getByRole('menuitem', { name: '新建文件夹', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '新建文件夹', exact: true })
      await dialog.getByLabel('文件夹名称').fill('remote-new')
      await dialog.getByRole('button', { name: '创建', exact: true }).click()
      await node('remote-new').waitFor()
      await node('remote-new').click({ button: 'right' })
      await page.getByRole('menuitem', { name: '新建文件', exact: true }).click()
      const fileDialog = page.getByRole('dialog', { name: '新建文件', exact: true })
      await fileDialog.getByLabel('文件名称', { exact: true }).fill('remote.ts')
      await fileDialog.getByRole('button', { name: '创建', exact: true }).click()
      await node('remote-new/remote.ts').waitFor()
    }
    await createTask('GPU-01', '远程 Windows 项目')
    await remoteCreate()
    await node('src').click()
    await node('src/main.ts').click()
    await workspace
      .locator('.file-preview-code:visible')
      .filter({ hasText: 'export const remote = true' })
      .waitFor()
    await node('README.md').click()
    await workspace
      .locator('.file-preview-code:visible')
      .filter({ hasText: '远程文件预览正常' })
      .waitFor()
    await createTask('MacBook Pro', '远程 Mac 项目')
    await remoteCreate()
    await node('README.md').click()
    await workspace
      .locator('.file-preview-code:visible')
      .filter({ hasText: '远程文件预览正常' })
      .waitFor()
    await page.locator('.task-select').getByText('AIDesk 开发', { exact: true }).click()
    await node('src').click()
    await node('README.md').click()
    await workspace
      .locator('.file-preview-code:visible')
      .filter({ hasText: '本机文件预览正常' })
      .waitFor()
    if (process.env.AIDESK_FILES_SCREENSHOT)
      await page.screenshot({ path: process.env.AIDESK_FILES_SCREENSHOT })
    assert.deepEqual(errors, [])
    console.log(
      'Project files UI passed: local/remote trees, nested folders, text/binary previews, tab reuse, hidden files, refresh, task isolation, resizing and collapse persistence'
    )
  } catch (error) {
    const page = await app.firstWindow()
    console.error(await page.locator('body').innerText())
    await page.screenshot({ path: path.join(os.tmpdir(), 'aidesk-files-failure.png') })
    throw error
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
