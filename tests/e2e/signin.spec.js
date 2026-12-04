import { test, expect } from '@playwright/test';

test.describe('sign-in page', () => {
  // Without htmx the browser posts the form itself, so /sent must still render
  // the full page.
  test('falls back to the /sent page without JavaScript', async ({ browser }) => {
    const email = 'e2e-test@example.com';
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    try {
      await page.goto('/signin');
      await page.getByLabel('Email').fill(email);
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page).toHaveURL(/\/sent$/);
      await expect(page.getByText(email)).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('disables Continue while the request runs, and not after an error', async ({ page }) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route('**/sent', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto('/signin');
    await page.getByLabel('Email').fill('someone@localhost');
    const submit = page.locator('button.signin-submit');
    await submit.click();
    await expect(submit).toBeDisabled();
    release();
    await expect(page.getByRole('alert')).toHaveText('A valid email address is required.');
    await expect(submit).toBeEnabled();
  });
});
