import { test, expect, type Page } from '@playwright/test';
import type { VisualizerHost } from '../src/visualizers/runtime/VisualizerHost';

test.use({
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
  viewport: { width: 720, height: 480 },
});

async function openSettings(page: Page, query: string) {
  await page.goto('/?' + query);
  await page.getByRole('button', { name: 'Microphone' }).click();
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('combobox', { name: 'Camera view' })).toBeInViewport({ timeout: 15000 });
}

function currentShot(page: Page, id: string) {
  return page.evaluate(id =>
    (window as unknown as { __voltviz: { host: VisualizerHost } }).__voltviz.host.currentShot(id), id);
}

test('holds the live angle, cuts without replacing the canvas, then returns to Auto', async ({ page }) => {
  await openSettings(page, 'viz=pinmirrors&look=neon&speed=0.1');
  const camera = page.getByTestId('viz-camera');
  await expect(camera).toHaveValue('auto');
  const canvas = await page.locator('[data-testid="viz-canvas-root"] canvas').first().elementHandle();
  const original = await currentShot(page, 'pinmirrors');
  await page.getByRole('button', { name: 'Hold current view' }).click();
  await expect(camera).toHaveValue(original!);
  await expect(page).toHaveURL(new RegExp('shot=' + original));

  await camera.selectOption('plan');
  await expect.poll(() => currentShot(page, 'pinmirrors')).toBe('plan');
  await expect(page).toHaveURL(/shot=plan/);
  expect(await canvas!.evaluate(el => el.isConnected)).toBe(true);

  await page.getByRole('button', { name: 'Back to Auto' }).click();
  await expect(camera).toHaveValue('auto');
  await expect(page).not.toHaveURL(/shot=/);
  await expect(page).toHaveURL(/look=neon/);
});

test('a shared view belongs to one visualizer, even when two have a view with the same name', async ({ page }) => {
  test.slow(); // three scenes in software WebGL
  await openSettings(page, 'viz=eclipserings&shot=plan');
  const camera = page.getByTestId('viz-camera');
  await expect(camera).toHaveValue('plan');
  await expect.poll(() => currentShot(page, 'eclipserings')).toBe('plan');
  const switchTo = async (id: string) => {
    await page.getByRole('button', { name: 'Close panel' }).click();
    await page.getByTestId('visualizer-picker-open').click();
    await page.getByTestId('viz-card-' + id).click();
    await page.getByRole('button', { name: 'Settings' }).click();
  };
  await switchTo('pendulumwave');
  await expect(camera).toHaveValue('auto');
  await expect(page).not.toHaveURL(/shot=/);
  await camera.selectOption('end');
  await expect.poll(() => currentShot(page, 'pendulumwave')).toBe('end');
  await switchTo('bars');
  await expect(camera).toHaveCount(0);
  await expect(page).not.toHaveURL(/shot=/);
  await switchTo('eclipserings');
  await expect(camera).toHaveValue('plan');
  await expect.poll(() => currentShot(page, 'eclipserings')).toBe('plan');
  await camera.selectOption('auto');
  await expect(page).not.toHaveURL(/shot=/);
});

test('an unrecognized angle and Reset to Defaults both restore Auto', async ({ page }) => {
  await openSettings(page, 'viz=prismbloom&shot=unknown');
  const camera = page.getByTestId('viz-camera');
  await expect(camera).toHaveValue('auto');
  await expect(page).not.toHaveURL(/shot=/);
  await camera.selectOption('side');
  await expect.poll(() => currentShot(page, 'prismbloom')).toBe('side');
  await page.getByRole('button', { name: 'Reset to Defaults' }).click();
  await expect(camera).toHaveValue('auto');
  await expect(page).not.toHaveURL(/shot=/);
});
