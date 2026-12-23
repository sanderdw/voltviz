import { test, expect, type Page } from '@playwright/test';

test.use({
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
  viewport: { width: 720, height: 480 },
});

const own = (page: Page) => page.getByTestId('viz-own-settings');

async function openSettings(page: Page, query: string) {
  await page.goto('/?' + query);
  await page.getByRole('button', { name: 'Microphone' }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(own(page)).toBeVisible({ timeout: 15000 });
}

test('a setting restarts the visualizer with the new value, and a link keeps it', async ({ page }) => {
  await openSettings(page, 'viz=halftonepulse&shape=star&mode=nonsense');
  const shape = own(page).getByRole('combobox', { name: 'Shape' }), mode = own(page).getByRole('combobox', { name: 'Pattern' });
  await expect(own(page).getByRole('heading')).toHaveText('Halftone Pulse');
  await expect(shape).toHaveValue('star');
  await expect(mode).toHaveValue('');
  await expect(page).not.toHaveURL(/mode=/);

  const before = await page.locator('[data-viz="halftonepulse"] canvas').elementHandle();
  await mode.selectOption('melt');
  await expect(page).toHaveURL(/mode=melt/);
  await expect.poll(() => before!.evaluate(el => el.isConnected)).toBe(false);
  await expect(page.getByTestId('viz-layer')).toHaveCount(1);
  await expect(page.locator('[data-viz="halftonepulse"] canvas')).toBeAttached();
  await own(page).getByRole('button', { name: 'Neon colors' }).click();
  await expect(page).toHaveURL(/neon=1/);

  await page.reload();
  await page.getByRole('button', { name: 'Microphone' }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(mode).toHaveValue('melt');
  await expect(own(page).getByRole('button', { name: 'Neon colors' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Reset to Defaults' }).click();
  await expect(page).not.toHaveURL(/mode=|neon=|shape=/);
  await expect(mode).toHaveValue('');
});

test('settings belong to one visualizer, even when two use the same name', async ({ page }) => {
  test.slow(); // software WebGL
  await openSettings(page, 'viz=halftonepulse&mode=melt&transition=instant');
  const pattern = own(page).getByRole('combobox', { name: 'Pattern' }), display = own(page).getByRole('combobox', { name: 'Display' });
  await expect(pattern).toHaveValue('melt');
  const switchTo = async (id: string) => {
    await page.getByRole('button', { name: 'Close panel' }).click();
    await page.getByTestId('visualizer-picker-open').click();
    await page.getByTestId('viz-card-' + id).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
  };
  await switchTo('oscilloscope');
  await expect(own(page).getByRole('heading')).toHaveText('Oscilloscope', { timeout: 15000 });
  await expect(display).toHaveValue('');
  await expect(page).not.toHaveURL(/mode=/);
  await switchTo('bars');
  await expect(own(page)).toHaveCount(0);
  await switchTo('halftonepulse');
  await expect(pattern).toHaveValue('melt');
  await expect(page).toHaveURL(/mode=melt/);
});

test('Your Logo asks for a file and draws it', async ({ page }) => {
  await openSettings(page, 'viz=yourlogo&transition=instant');
  const ink = () => page.locator('[data-viz="yourlogo"] canvas').evaluate(el => {
    const c = el as HTMLCanvasElement, d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 40 && Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 60) n++;
    return n;
  });
  expect(await ink()).toBe(0); // the hint is white text
  await own(page).getByLabel('Logo', { exact: true }).setInputFiles({
    name: 'logo.svg', mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect x="1" y="1" width="8" height="8"/></svg>'),
  });
  await expect.poll(ink, { timeout: 15000 }).toBeGreaterThan(200);
  await own(page).getByRole('button', { name: 'Remove Logo' }).click();
  await expect.poll(ink).toBe(0);
});
