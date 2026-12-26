// Run only through backend/itests/browser_flow.py against an isolated fixture.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const origin = process.argv[2]
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN })
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await page.goto(`${origin}/python?view=tests`)
  await page.getByText('Smoke', { exact: true }).waitFor()
  await page.waitForURL(/version=/)
  await click('Run all')
  await page.locator('.test-row-head .status-pass').waitFor()
  await click('Matrix')
  await page.locator('.matrix-cell.clickable').first().click()
  await page.locator('.cell-diff-panes').getByText('x = 1', { exact: true }).last().waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.matrix-name-link').click()
  await page.locator('.test-row-body').waitFor()
  await click('Edit config')
  const editor = page.locator('.config-drawer .cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('[')
  await click('Check impact')
  await page.getByText(/Incomplete: 0\/1/).waitFor()
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('line-length = 81')
  await click('Save draft')
  await page.keyboard.press('Escape')
  await page.locator('.test-row-head .status-unknown').waitFor()
  await click('Publish')
  await page.locator('.draft-bar').waitFor({ state: 'detached' })
  assert.equal((await (await page.request.get(`${origin}/api/config/ruff`)).json()).content, 'line-length = 81')
  // A second tab changes local storage. Both tabs see the same draft, even
  // after a dropped HTTP response between the server commit and client ack.
  const other = await page.context().newPage()
  await other.goto(`${origin}/python`)
  const putDraft = () => other.evaluate(() => {
    const created = { 'draft-e2e': { id: 'draft-e2e', name: 'Retry', input: 'x=2',
      expected: 'x = 2', language: 'python', muted: false } }
    localStorage.setItem('fq-draft-v1', JSON.stringify({ created }))
  })
  await putDraft()
  await page.getByText('Retry', { exact: true }).waitFor()
  let dropped = false
  await page.route('**/api/tests', async (route) => {
    if (!dropped && route.request().method() === 'POST') {
      dropped = true
      const saved = await route.fetch()
      assert.equal(saved.status(), 200)
      await route.abort()
    } else await route.continue()
  })
  await click('Publish')
  await page.getByText(/Publish interrupted/).waitFor()
  await click('Publish')
  await page.locator('.draft-bar').waitFor({ state: 'detached' })
  const published = await (await page.request.get(`${origin}/api/tests`)).json()
  assert.equal(published.filter((t) => t.name === 'Retry').length, 1)

  await click('Playground')
  let respond
  const delayed = new Promise((resolve) => { respond = resolve })
  await page.route('**/api/format', async (route) => {
    await delayed
    await route.fulfill({ json: { formatted: 'stale response' } })
  })
  const incoming = page.waitForRequest('**/api/format')
  await click('Format')
  await incoming
  await click('Reset')
  respond()
  await page.getByRole('button', { name: 'Format', exact: true }).waitFor()
  assert.equal(await page.getByText('stale response').count(), 0)

  await page.route('**/api/formatters', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ json: { ...await response.json(), publishing_enabled: false } })
  })
  await putDraft()
  await page.reload()
  await page.waitForURL(/version=/)
  await page.locator('.draft-bar button:disabled').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Publish', exact: true }).isDisabled(), true)
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
