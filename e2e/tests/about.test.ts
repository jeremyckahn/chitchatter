import { test, expect } from '@playwright/test'

test.describe('About Page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/about')
    await page.waitForLoadState('networkidle')
  })

  test('should open about page and verify title', async ({ page }) => {
    await expect(page).toHaveURL(/\/about$/)
    await expect(page).toHaveTitle('About')
  })

  test('should show the user guide heading', async ({ page }) => {
    const userGuideHeading = page.getByRole('heading', {
      name: 'User Guide',
      exact: true,
    })

    await expect(userGuideHeading).toBeVisible()
  })

  test('should show all user guide sections', async ({ page }) => {
    const sectionNames = [
      'Chat rooms',
      'Peer verification',
      'Conversation backfilling',
      'Message Authoring',
    ]

    for (const name of sectionNames) {
      const sectionHeading = page.getByRole('heading', { name, exact: true })

      await expect(sectionHeading).toBeVisible()
    }
  })

  test('should link to the README', async ({ page }) => {
    const readmeLink = page.getByRole('link', { name: 'see the README' })

    await expect(readmeLink).toHaveAttribute(
      'href',
      'https://github.com/jeremyckahn/chitchatter/blob/develop/README.md'
    )
  })
})
