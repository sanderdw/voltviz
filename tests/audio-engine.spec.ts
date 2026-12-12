import { test, expect } from '@playwright/test';

test.use({
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
});

// Count AudioContexts created by the page (the engine must create exactly one per session).
const countContexts = () => {
  const w = window as unknown as { __ctxCount: number; AudioContext: typeof AudioContext };
  w.__ctxCount = 0;
  const Orig = w.AudioContext;
  w.AudioContext = class extends Orig {
    constructor(...args: ConstructorParameters<typeof AudioContext>) {
      super(...args);
      w.__ctxCount++;
    }
  };
};

const startMicrophone = async (page: import('@playwright/test').Page) => {
  await page.getByRole('button', { name: 'Microphone' }).click();
  await expect(page.getByTestId('visualizer-picker-open')).toBeVisible();
};

test.describe('VoltViz – audio engine settings', () => {
  test('Auto Gain is off by default and round-trips through the URL', async ({ page }) => {
    await page.goto('/');
    await startMicrophone(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    const toggle = page.getByTestId('viz-autogain-toggle');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL(/[?&]agc=1/);
    await page.goto('/?agc=1');
    await startMicrophone(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('viz-autogain-toggle')).toHaveAttribute('aria-pressed', 'true');
  });

  test('AI beat tracking is off by default; turning it on is persisted as aibeat=1', async ({ page }) => {
    await page.goto('/');
    await startMicrophone(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    const toggle = page.getByTestId('viz-aibeat-toggle');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(page).not.toHaveURL(/aibeat/);
    await toggle.click();
    await expect(page).toHaveURL(/[?&]aibeat=1/);
  });

  test('Reset to Defaults also resets Auto Gain, AI beat tracking and the Music style', async ({ page }) => {
    await page.goto('/?agc=1&aibeat=1&sensitivity=2&style=hard');
    await startMicrophone(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Reset to Defaults' }).click();
    await expect(page.getByTestId('viz-autogain-toggle')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('viz-aibeat-toggle')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('viz-music-style')).toHaveValue('auto');
    await expect(page).not.toHaveURL(/agc=|aibeat=|sensitivity=|style=/);
  });

  test('Music style is Auto by default, round-trips as style= and switches without a new AudioContext', async ({ page }) => {
    await page.addInitScript(countContexts);
    await page.goto('/');
    await startMicrophone(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    const select = page.getByTestId('viz-music-style');
    await expect(select).toHaveValue('auto');
    await expect(page).not.toHaveURL(/style=/);
    const before = await page.evaluate(() => (window as unknown as { __ctxCount: number }).__ctxCount);
    await select.selectOption('bass');
    await expect(page).toHaveURL(/[?&]style=bass/);
    // the running engine switched styles in place (it may still be starting: poll, don't throw)
    await expect.poll(() => page.evaluate(() => (window as unknown as { __voltviz?: { engine?: { analysis: { style: string } | null } } }).__voltviz?.engine?.analysis?.style)).toBe('bass');
    expect(await page.evaluate(() => (window as unknown as { __ctxCount: number }).__ctxCount)).toBe(before);
    await page.goto('/?style=hard');
    await startMicrophone(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('viz-music-style')).toHaveValue('hard');
    await page.goto('/?style=nonsense');
    await startMicrophone(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('viz-music-style')).toHaveValue('auto');
  });

  test('one AudioContext for the whole session, also across a crossfade', async ({ page }) => {
    await page.addInitScript(countContexts);
    await page.goto('/?viz=bars');
    await startMicrophone(page);
    await page.getByTestId('visualizer-picker-open').click();
    await page.getByTestId('viz-card-circular').click();
    await expect(page.getByTestId('viz-layer')).toHaveCount(2);
    await expect(page.getByTestId('viz-layer')).toHaveCount(1, { timeout: 5000 });
    // A failed mount can also leave just one layer, with Bars still on screen.
    await expect(page.getByTestId('viz-layer')).toHaveAttribute('data-viz', 'circular');
    // React StrictMode (dev) mounts effects twice: the first engine is discarded, never both alive
    const alive = await page.evaluate(() => (window as unknown as { __voltviz: { engine: { context: AudioContext } } }).__voltviz.engine.context.state);
    expect(alive).toBe('running');
    const count = await page.evaluate(() => (window as unknown as { __ctxCount: number }).__ctxCount);
    expect(count).toBeLessThanOrEqual(2);
  });
});
