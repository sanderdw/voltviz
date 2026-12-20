import { test, expect } from '@playwright/test';

test.use({
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
});

test('Vinyl pauses behind dialogs and is removed when playback starts', async ({ page }) => {
  await page.goto('/?viz=bars');
  const backdrop = page.locator('.vinyl-backdrop');
  const label = backdrop.locator('.vinyl-label');
  await expect(backdrop).toHaveCSS('opacity', '0.75');
  await expect(label).toHaveCSS('animation-play-state', 'running');
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  await expect(label).toHaveCSS('animation-play-state', 'paused');
  await page.keyboard.press('Escape');
  await expect(label).toHaveCSS('animation-play-state', 'running');
  await page.getByRole('button', { name: 'Pause background animation' }).click();
  await expect(label).toHaveCSS('animation-play-state', 'paused');
  await page.getByRole('button', { name: 'Resume background animation' }).click();
  await expect(label).toHaveCSS('animation-play-state', 'running');
  await page.getByRole('button', { name: 'Microphone' }).click();
  await expect(backdrop).toHaveCount(0);
  await page.getByRole('button', { name: /Change audio source/ }).click();
  await expect(backdrop).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(backdrop).toBeVisible();
});

test('the record stays still with reduced motion and is exclusive to the Modern skin', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.locator('.vinyl-label')).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.vinyl-reflection')).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.vinyl-motion')).toBeHidden();
  await page.goto('/?skin=winamp');
  await expect(page.getByRole('heading', { name: 'Choose an audio source' })).toBeVisible();
  await expect(page.locator('.vinyl-backdrop')).toHaveCount(0);
});

test('visualizer overlay controls start collapsed to their eye toggle', async ({ page }) => {
  await page.goto('/?viz=halftonepulse');
  await page.getByRole('button', { name: 'Microphone' }).click();
  const toggle = page.getByRole('button', { name: 'Show UI' });
  await expect(toggle).toBeVisible();
  await expect(page.getByText('Upload Image')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Style' })).toBeHidden();

  await toggle.click();
  await expect(page.getByText('Upload Image')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Style' })).toBeVisible();
});

test('Hide UI hides the version and overlay controls, and Show UI restores both', async ({ page }) => {
  await page.goto('/?viz=vinylsendspin');
  await page.getByRole('button', { name: 'Microphone' }).click();
  const upload = page.getByText('Upload Cover');
  const version = page.getByText(/^v\d+\.\d+\.\d+/);
  await page.getByRole('button', { name: 'Show UI' }).click();
  await expect(upload).toBeVisible();
  await expect(version).toBeVisible();

  await page.locator('header').getByRole('button', { name: 'Hide UI' }).click();
  await expect(upload).toBeHidden();
  await expect(version).toBeHidden();
  await expect(page.getByRole('button', { name: 'Hide UI' })).toHaveCount(0);

  // only the app's own Show UI is left; it brings back the overlay as it was
  const restore = page.getByRole('button', { name: 'Show UI' });
  await page.mouse.move(0, 0);
  await expect.poll(() => restore.evaluate(el => Number(getComputedStyle(el).opacity))).toBeLessThan(1);
  await restore.hover();
  await expect(restore).toHaveCSS('opacity', '1');
  await page.mouse.move(0, 0);
  await page.keyboard.press('Tab');
  await expect(restore).toBeFocused();
  await expect(restore).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await expect(upload).toBeVisible();
  await expect(version).toBeVisible();
});
