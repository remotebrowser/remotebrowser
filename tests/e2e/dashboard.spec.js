import { test, expect } from '@playwright/test';

test.describe('dashboard', () => {
  test('redirects to /signin without JavaScript', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto('/');
    await expect(page).toHaveURL(/\/signin$/);
    await expect(page.getByLabel('Email')).toBeVisible();
    await context.close();
  });
});
