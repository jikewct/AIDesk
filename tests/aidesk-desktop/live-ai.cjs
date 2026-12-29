// Opt-in only. Uses the installed provider and sends synthetic prompts in an empty project.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
module.exports = async ({ page, client, projectId, executable, dataDir, launch }) => {
  const chat = page.locator('.ai-chat:visible')
  const input = chat.locator('textarea')
  const send = async (text) => {
    await input.fill(text)
    await chat.getByTitle('发送消息').click()
    await chat.locator('.chat-user').getByText(text, { exact: true }).waitFor({ timeout: 15000 })
  }
  async function finished() {
    await chat.locator('.chat-send:not(.stop),[role="alert"]').first().waitFor({ timeout: 90000 })
    assert.equal(await chat.locator('[role="alert"]').count(), 0)
  }
  let second
  const tag = randomBytes(5).toString('hex')
  try {
    await page.locator('.task-select').filter({ hasText: '我的项目' }).hover()
    await page.getByTitle('在 我的项目 新建对话').click()
    await chat.getByTitle('选择 AI 和模型').click()
    const picker = page.locator('.ai-picker')
    await picker.getByRole('button', { name: /Codex/ }).click()
    const rows = picker.locator('[data-model]')
    await rows.first().waitFor({ timeout: 18000 })
    const ids = await rows.evaluateAll((items) => items.map((item) => item.dataset.model))
    console.log('Catalog', ids)
    const selected = process.env.AIDESK_TEST_MODEL || ids[0]
    assert.ok(ids.includes(selected))
    const catalog = await client.ai().models('codex')
    const model = catalog.models.find((item) => item.id === selected)
    const levels = model.settings.reasoning_effort?.values ?? []
    assert.ok(levels.length > 1, 'Expected a model with multiple effort levels')
    await picker.getByRole('searchbox').fill(selected)
    await picker.getByRole('option', { name: model.name, exact: true }).click()
    await picker.waitFor({ state: 'hidden' })
    await chat.getByTitle('选择 AI 和模型').click()
    const effort = picker.getByRole('slider', { name: '推理强度' })
    await effort.press('End')
    await effort.press('Home')
    const level = levels[0]
    await effort.press('Escape')
    console.log('Selected', selected, level)
    await chat.evaluate((el) => {
      window.liveLengths = []
      new MutationObserver(() => {
        const text = el.querySelector('.chat-assistant')?.innerText
        if (text && text !== '…' && window.liveLengths.at(-1) !== text.length)
          window.liveLengths.push(text.length)
      }).observe(el, { subtree: true, childList: true, characterData: true })
    })
    await send('不要使用工具。记住代号 ' + tag + '。只输出 12 行，每行是行号、空格和该代号。')
    await chat.locator('.chat-assistant, [role="alert"]').first().waitFor({ timeout: 90000 })
    await finished()
    const output = await chat.locator('.chat-assistant').innerText()
    assert.ok(output.includes(tag))
    const lengths = await page.evaluate(() => window.liveLengths)
    console.log('Stream lengths', lengths)
    const [s] = (await client.ai().list({ project_id: projectId })).sessions
    assert.equal(s.config.model, selected)
    if (level) assert.equal(s.config.reasoning_effort, level)
    const session = client.ai().session(s.session_id)
    const history = await session.history()
    assert.equal(history.turns[0].state, 'completed')
    assert.equal(history.turns[0].model, selected)
    if (level) assert.equal(history.turns[0].reasoning_effort, level)
    second = await launch('mirror')
    const other = await second.firstWindow()
    other.setDefaultTimeout(15000)
    await other.locator('.task-select').filter({ hasText: '我的项目' }).click()
    await other.locator('[title="历史会话"]:visible').first().click()
    await other.locator('.chat-history [data-session-id="' + s.session_id + '"]').click()
    const mirror = other.locator('.ai-chat:visible')
    await mirror.locator('.chat-assistant').first().waitFor()
    assert.equal(await mirror.locator('.chat-assistant').innerText(), output)
    console.log('Second window loaded the same history')
    const alternate = levels.find((value) => value !== level)
    if (alternate) {
      await mirror.getByTitle('选择 AI 和模型').click()
      const dialog = other.locator('.ai-picker')
      await dialog.getByTitle('切换推理强度').click()
      await dialog.locator('.effort-chip:enabled').waitFor()
      await other.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert.equal((await session.get()).config.reasoning_effort, alternate)
      console.log('Updated session effort', alternate)
    }
    await send('不要调用工具。请逐行列出 1 至 200 的平方。')
    await mirror.locator('.chat-send.stop').waitFor()
    const spinner = page.locator('.dv-active-tab .aidesk-tab > .tab-running:first-child')
    await spinner.waitFor()
    await mirror.locator('.chat-send.stop').click()
    await page
      .locator('.ai-chat[data-chat-status="interrupted"]:visible')
      .waitFor({ timeout: 18000 })
    await spinner.waitFor({ state: 'hidden' })
    assert.equal((await session.get()).state, 'cancelled')
    await other.locator('.ai-chat[data-chat-status="interrupted"]:visible').waitFor()
    console.log('Cancelled from second window')
    await second.close()
    second = undefined
    await input.fill('草稿')
    await chat.getByTitle('重新同步最近对话').click()
    await chat.locator('.chat-assistant').first().waitFor()
    assert.equal(await input.inputValue(), '草稿')
    require('node:child_process').execFileSync(executable, ['--data-dir', dataDir, 'host-stop'], {
      stdio: 'ignore'
    })
    // Reattachment must be initiated by the desktop app. This client cannot start a Host.
    const deadline = Date.now() + 20000
    for (;;) {
      try {
        await client.connect()
        break
      } catch (e) {
        if (Date.now() >= deadline) throw e
        await require('node:timers/promises').setTimeout(250)
      }
    }
    const title = '恢复后的会话 ' + tag
    await session.update({ title })
    await page.locator('.project-session').filter({ hasText: title }).waitFor({ timeout: 20000 })
    assert.equal(await input.inputValue(), '草稿')
    console.log('Reconnected to restarted Host')
    await send('不要使用工具。只回复第一条消息中让我记住的代号。')
    await chat
      .locator('.chat-assistant')
      .last()
      .getByText(tag, { exact: true })
      .or(chat.locator('[role="alert"]'))
      .first()
      .waitFor({ timeout: 90000 })
    await finished()
    const turns = (await session.history()).turns
    assert.deepEqual(
      turns.map((t) => t.state),
      ['completed', 'cancelled', 'completed']
    )
    assert.equal(turns[0].reasoning_effort, level)
    assert.equal(turns[2].reasoning_effort, alternate ?? level)
    assert.equal((await chat.locator('.chat-assistant').last().innerText()).trim(), tag)
    assert.equal(await chat.locator('.chat-user').count(), 3)
    console.log('Resumed and retained context')
    assert.ok(lengths.length > 1, 'UI did not show multiple text updates')
  } catch (e) {
    console.error(
      'Chat state',
      await chat.getAttribute('data-chat-status', { timeout: 1000 }).catch(() => ''),
      await page.locator('.chat-error,.ai-picker p').allTextContents()
    )
    const state = await client
      .ai()
      .list({ project_id: projectId })
      .catch(() => null)
    console.error(
      'Session states',
      state?.sessions.map((s) => [s.state, s.error_code, s.last_seq])
    )
    throw e
  } finally {
    await second?.close()
  }
}
