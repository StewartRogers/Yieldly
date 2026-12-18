import { test, expect } from '@playwright/test'
import crypto from 'crypto'
import { signIn } from './helpers/app.js'

/**
 * Annual growth on the History page. Account A carries a balance over from the
 * previous December; account B opens in April with a deposit. B must add only
 * its growth to the All view, not its whole balance.
 *
 * Uses last year (closed, so December to December) to stay independent of the
 * month the suite runs in. Every engine adds its own pair to the shared
 * database, so the All view is asserted by percentage, which repeats unchanged.
 */
test('a new account adds its growth, not its balance, to the All view', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)

  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase()
  const year = new Date().getFullYear() - 1
  const create = async (letter) => {
    const name = `Grow${letter} ${suffix}`
    const res = await page.request.post('/api/portfolios', { data: { name, code: `${letter}${suffix}` } })
    expect(res.ok()).toBe(true)
    return { name, id: (await res.json()).id }
  }
  const snapshot = async (p, date, total_value) => {
    const res = await page.request.put(`/api/portfolios/${p.id}/value-snapshots/${date}`, { data: { total_value } })
    expect(res.ok()).toBe(true)
  }
  const cash = async (p, type, total, date) => {
    const res = await page.request.post('/api/transactions', { data: { portfolio_id: p.id, type, total, date } })
    expect(res.ok()).toBe(true)
  }

  const a = await create('G')
  const b = await create('H')
  // A: 100,000 → 95,000 after taking out 15,000, so it grew 10,000.
  await snapshot(a, `${year - 1}-12-31`, 100000)
  await snapshot(a, `${year}-12-31`, 95000)
  await cash(a, 'WITHDRAWAL', 15000, `${year}-06-15`)
  // B: opened in April, then 100,000 → 110,000.
  await cash(b, 'CONTRIBUTION', 100000, `${year}-04-10`)
  await snapshot(b, `${year}-04-30`, 100000)
  await snapshot(b, `${year}-12-31`, 110000)

  await page.goto('/history')
  const footer = async (label) => {
    const heads = await page.locator('table.matrix thead th').allTextContents()
    const col = heads.findIndex(t => t.trim() === String(year))
    return page.locator('table.matrix tr.total')
      .filter({ has: page.locator('td:first-child', { hasText: label }) })
      .locator('td').nth(col)
  }

  await page.getByRole('button', { name: a.name, exact: true }).click()
  await expect(await footer('Opening balance')).toHaveText('$100,000')
  await expect(await footer('Net cash flow')).toHaveText('−$15,000')
  await expect(await footer('Growth')).toHaveText('+$10,000')
  await expect(await footer('YoY %')).toHaveText('▲ 10.0%')

  await page.getByRole('button', { name: b.name, exact: true }).click()
  await expect(await footer('Opening balance')).toHaveText('$100,000†')
  await expect(await footer('Net cash flow')).toHaveText('$0')
  await expect(await footer('Growth')).toHaveText('+$10,000')
  await expect(await footer('YoY %')).toHaveText('▲ 10.0%')

  await page.getByRole('button', { name: 'All', exact: true }).click()
  await expect(await footer('YoY %')).toHaveText('▲ 10.0%')
  if (process.env.SHOT_DIR) {
    await page.screenshot({ path: `${process.env.SHOT_DIR}/all.png`, fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: `${process.env.SHOT_DIR}/phone.png`, fullPage: true })
  }
})
