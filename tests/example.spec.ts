import { test, expect } from '@playwright/test';

test('Sendspin loads on selection and a failed download leaves the other sources usable', async ({ page }) => {
  let requests = 0;
  await page.route('**/src/audio/sources/sendspin.ts*', route => {
    requests++;
    return route.abort();
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  await page.keyboard.press('Escape');
  expect(requests).toBe(0);
  await page.getByRole('button', { name: 'Sendspin', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not load Sendspin');
  expect(requests).toBe(1);
  await page.getByRole('button', { name: 'Use demo server' }).click();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  await expect(page.getByLabel('Stream or playlist URL')).toBeVisible();
});

for (const path of ['/', '/api/hassio_ingress/token/']) {
  test(`Sendspin keeps the add-on proxy relative to ${path}`, async ({ page }) => {
    // The add-on redirects here for both direct access and Home Assistant ingress.
    let endpoint: string | undefined;
    await page.routeWebSocket(/\/sendspin$/, socket => {
      endpoint = socket.url();
    });
    await page.goto(`${path}?sendspin=./sendspin-proxy/`);
    const input = page.getByRole('dialog').getByRole('textbox');
    await expect(input).toHaveValue('./sendspin-proxy/');
    await input.press('Tab');
    await expect(input).toHaveValue('./sendspin-proxy/');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    const host = new URL(page.url()).host;
    await expect.poll(() => endpoint).toBe(`ws://${host}${path}sendspin-proxy/sendspin`);
  });
}

test.describe('VoltViz – landing page (no stream)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('has correct page title', async ({ page }) => {
    await expect(page).toHaveTitle('VoltViz – Real-Time Music Visualizer');
  });

  test('shows app heading', async ({ page }) => {
    const heading = page.getByRole('heading', { level: 1 });
    await expect(heading).toContainText('VoltViz');
    await expect(heading).toContainText('Music Visualizer');
  });

  test('shows source chooser', async ({ page }) => {
    await expect(page.getByRole('heading', { name: 'Choose an audio source' })).toBeVisible();
  });

  test('Microphone button is visible and enabled', async ({ page }) => {
    const btn = page.getByRole('button', { name: 'Microphone' });
    await expect(btn).toBeVisible();
    await expect(btn).toBeEnabled();
  });

  test('System Audio button is visible and enabled', async ({ page }) => {
    const btn = page.getByRole('button', { name: 'System Audio' });
    await expect(btn).toBeVisible();
    await expect(btn).toBeEnabled();
  });

  test('explains that the microphone needs https:// on an http:// page', async ({ page }) => {
    // What a phone gets on http://192.168.x.x: no navigator.mediaDevices at all
    await page.addInitScript(() => {
      Object.defineProperty(window, 'isSecureContext', { value: false });
      Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
    });
    await page.reload();
    await page.getByRole('button', { name: 'Microphone' }).click();
    await expect(page.getByText('Browsers only allow the microphone on secure (https://) pages')).toBeVisible();
  });

  test('explains that the browser cannot share system audio', async ({ page }) => {
    // A phone over https: a microphone, but no screen sharing
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: () => Promise.reject(new Error('not in this test')) } });
    });
    await page.reload();
    await page.getByRole('button', { name: 'System Audio' }).click();
    await expect(page.getByText('This browser can\'t share system audio')).toBeVisible();
  });

  test('works on a phone without a small-screen warning', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('heading', { name: 'Choose an audio source' })).toBeVisible();
    await expect(page.getByText('Small screens are not supported')).toHaveCount(0);
  });

  test('Sendspin button is visible and enabled', async ({ page }) => {
    const btn = page.getByRole('button', { name: 'Sendspin' });
    await expect(btn).toBeVisible();
    await expect(btn).toBeEnabled();
  });

  test('Sendspin dialog opens on button click', async ({ page }) => {
    await page.getByRole('button', { name: 'Sendspin' }).click();
    await expect(page.getByText('Connect to Sendspin')).toBeVisible();
    await expect(page.getByPlaceholder('http://homeassistant.local:8927')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
  });

  test('Sendspin adds HTTPS to a bare hostname and preserves explicit HTTP', async ({ page }) => {
    await page.getByRole('button', { name: 'Sendspin' }).click();
    const input = page.getByRole('dialog').getByRole('textbox');
    await input.fill('sendspin-demo.voltviz.com');
    await input.press('Tab');
    await expect(input).toHaveValue('https://sendspin-demo.voltviz.com');
    await input.fill('http://homeassistant.local:8927');
    await input.press('Tab');
    await expect(input).toHaveValue('http://homeassistant.local:8927');
  });

  test('Sendspin dialog closes on Cancel', async ({ page }) => {
    await page.getByRole('button', { name: 'Sendspin' }).click();
    await expect(page.getByText('Connect to Sendspin')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Connect to Sendspin')).not.toBeVisible();
  });

  test('Sendspin dialog closes on Escape', async ({ page }) => {
    await page.getByRole('button', { name: 'Sendspin' }).click();
    await expect(page.getByRole('dialog', { name: 'Connect to Sendspin' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Connect to Sendspin' })).not.toBeVisible();
  });

  test('Sendspin Connect button is disabled when URL is empty', async ({ page }) => {
    await page.getByRole('button', { name: 'Sendspin' }).click();
    await expect(page.getByRole('button', { name: 'Connect' })).toBeDisabled();
  });

  test('GitHub link is present', async ({ page }) => {
    const link = page.getByRole('link', { name: 'Open GitHub profile' });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', 'https://github.com/sanderdw/voltviz');
  });

  test('visualizer can be chosen before audio starts', async ({ page }) => {
    await expect(page.getByTestId('visualizer-picker-open')).toBeVisible();
    await page.getByTestId('visualizer-picker-open').click();
    await page.getByTestId('viz-card-bars').click();
    await expect(page.getByTestId('visualizer-picker-open')).toContainText('Bars');
  });

  test('Settings panel is hidden on load', async ({ page }) => {
    // The panel is off-screen (translate-x-full) until opened – not visible in viewport
    await expect(page.getByRole('heading', { name: 'Settings' })).not.toBeInViewport();
  });
});
