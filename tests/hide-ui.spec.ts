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

test('Hide UI leaves only the visualizer and Show UI, which brings the rest back', async ({ page }) => {
  await page.goto('/?viz=vinylsendspin');
  await page.getByRole('button', { name: 'Microphone' }).click();
  const version = page.getByText(/^v\d+\.\d+\.\d+/);
  await expect(version).toBeVisible();
  await expect(page.getByTestId('viz-canvas-root').locator('canvas')).toBeAttached({ timeout: 15000 });

  await page.locator('header').getByRole('button', { name: 'Hide UI' }).click();
  await expect(version).toBeHidden();
  const restore = page.getByRole('button', { name: 'Show UI' });
  await expect(page.getByRole('button')).toHaveCount(1);
  await page.mouse.move(0, 0);
  await expect.poll(() => restore.evaluate(el => Number(getComputedStyle(el).opacity))).toBeLessThan(1);
  await restore.hover();
  await expect(restore).toHaveCSS('opacity', '1');
  await page.mouse.move(0, 0);
  await page.keyboard.press('Tab');
  await expect(restore).toBeFocused();
  await expect(restore).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await expect(version).toBeVisible();
});
