import { test, expect } from '@playwright/test'

test.describe('Disclaimer Page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/disclaimer')
    await page.waitForLoadState('networkidle')
  })

  test('should open disclaimer page and verify title', async ({ page }) => {
    await expect(page).toHaveURL(/\/disclaimer$/)
    await expect(page).toHaveTitle('Disclaimer')
  })

  test('should show the main headings', async ({ page }) => {
    const definitionsHeading = page.getByRole('heading', {
      name: 'Interpretation and Definitions',
      exact: true,
    })

    await expect(definitionsHeading).toBeVisible()

    const disclaimerHeading = page.getByRole('heading', {
      name: 'Disclaimer',
      exact: true,
    })

    await expect(disclaimerHeading).toBeVisible()
  })

  test('should show the disclaimer subsections', async ({ page }) => {
    const subsectionNames = [
      'External Links Disclaimer',
      'Errors and Omissions Disclaimer',
      'Views Expressed Disclaimer',
      'No Responsibility Disclaimer',
    ]

    for (const name of subsectionNames) {
      const subsectionHeading = page.getByRole('heading', {
        name,
        exact: true,
      })

      await expect(subsectionHeading).toBeVisible()
    }
  })

  test('should link to the Chitchatter website', async ({ page }) => {
    const websiteLink = page.getByRole('link', {
      name: 'https://chitchatter.im',
      exact: true,
    })

    await expect(websiteLink).toHaveAttribute('href', 'https://chitchatter.im')
  })
})
