import { test, expect } from '@playwright/test';

test.use({
  viewport: { width: 640, height: 360 },
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

const cover = (colour: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${colour}"/></svg>`;

for (const id of ['blurimage', 'backgroundimagesendspin', 'vinylsendspin', 'glitchbackgroundsendspin', 'halftonepulse', 'particlesstream']) {
  test(`${id} follows Sendspin covers and preserves uploads`, async ({ page }) => {
    // Observe the actual image drawn, including offscreen pixel sampling. The Sendspin bar
    // also requests the cover, so a successful network request alone would be a false pass.
    await page.addInitScript(() => {
      const proto = CanvasRenderingContext2D.prototype;
      proto.drawImage = new Proxy(proto.drawImage, {
        apply(draw, ctx, args) {
          if (args[0] instanceof HTMLImageElement) (window as any).lastDrawn = args[0].src;
          return Reflect.apply(draw, ctx, args);
        },
      });
    });
    let broken = true;
    await page.route('**/api/hassio_ingress/ma/imageproxy/**', route => {
      const url = route.request().url();
      if (broken && url.includes('dddd')) return route.fulfill({ status: 404 });
      return route.fulfill({ contentType: 'image/svg+xml', body: cover(url.includes('aaaa') ? 'red' : 'blue') });
    });
    await page.goto(`/?viz=${id}`);
    await page.getByRole('button', { name: 'Microphone' }).click();
    const root = page.getByTestId('viz-canvas-root');
    await expect(root.locator('canvas').first()).toBeAttached({ timeout: 15000 });
    const drawn = () => root.evaluate(el => el.querySelector('img')?.src ?? (window as any).lastDrawn ?? '');
    const track = (key: string) => page.evaluate(k => (window as any).__voltvizSendspin.setState({
      metadata: { title: k, artwork_url: `http://ma.local:8095/imageproxy/${k.repeat(64)}?size=512` },
    }), key);

    await page.waitForFunction(() => '__voltvizSendspin' in window);
    await page.evaluate(() => (window as any).__voltvizSendspin.inject({ ma: {} }));
    await track('a');
    await expect.poll(drawn).toContain('/api/hassio_ingress/ma/imageproxy/aaaa');
    await track('b');
    await expect.poll(drawn).toContain('/api/hassio_ingress/ma/imageproxy/bbbb');
    const failure = page.waitForResponse(r => r.url().includes('dddd') && r.status() === 404);
    await track('d');
    await failure;
    // Halftone Pulse generates its own scene when no cover is available.
    if (id !== 'halftonepulse') await expect.poll(drawn).toContain('dummycover.jpg');
    await track('a');
    await expect.poll(drawn).toContain('/api/hassio_ingress/ma/imageproxy/aaaa');
    broken = false;
    await track('d');
    await expect.poll(drawn).toContain('/api/hassio_ingress/ma/imageproxy/dddd');
    if (id !== 'halftonepulse') {
      await page.evaluate(() => (window as any).__voltvizSendspin.setState({ metadata: null }));
      await expect.poll(drawn).toContain('dummycover.jpg');
    }

    // The picture is chosen in the Settings panel, and shown by a fresh copy of the visualizer
    const drawnNow = () => page.locator(`[data-viz="${id}"]`).last().evaluate(el => el.querySelector('img')?.src ?? (window as any).lastDrawn ?? '');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByTestId('viz-own-settings').locator('input[type=file]').setInputFiles({
      name: 'green.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(cover('green')),
    });
    await expect.poll(drawnNow).toContain('data:image/svg+xml');
    await expect(page.getByTestId('viz-layer')).toHaveCount(1);
    await track('c');
    await expect(page.getByTestId('sendspin-track')).toContainText('c');
    expect(await drawnNow()).toContain('data:image/svg+xml');
  });
}

test('Cymatics prints Sendspin artwork on the record and restores the paper label', async ({ page }) => {
  test.slow(); // Software WebGL needs time for the sand to settle and the label to become visible.
  await page.route('**/covers/*', route => {
    const url = route.request().url();
    if (url.endsWith('missing')) return route.fulfill({ status: 404 });
    return route.fulfill({ contentType: 'image/svg+xml', body: cover(url.endsWith('blue') ? 'blue' : 'lime') });
  });
  // This figure leaves the centre of the record visible between two rings of sand.
  await page.goto('/?viz=cymatics&plate=lacquer&shot=top&figure=4');
  await page.getByRole('button', { name: 'Microphone' }).click();
  await page.waitForFunction(() => '__voltvizSendspin' in window);
  await page.evaluate(() => (window as any).__voltvizSendspin.inject({ ma: {} }));
  const track = (name: string | null) => page.evaluate(key => (window as any).__voltvizSendspin.setState({
    metadata: key ? { title: key, artwork_url: key === 'remote' ? 'https://demo.example/covers/remote' : '/covers/' + key } : null,
  }), name);

  // Sample the rendered label, independent of the Sendspin bar's own artwork request.
  const canvas = page.getByTestId('viz-canvas-root').locator('canvas').first();
  const label = () => canvas.evaluate(async el => {
    await new Promise(requestAnimationFrame);
    const source = el as HTMLCanvasElement;
    const ctx = document.createElement('canvas').getContext('2d')!;
    const side = source.height * 0.16;
    ctx.drawImage(source, (source.width - side) / 2, (source.height - side) / 2, side, side, 0, 0, 32, 32);
    const pixels = ctx.getImageData(0, 0, 32, 32).data;
    const counts = [0, 0, 0, 0];
    for (let i = 0; i < pixels.length; i += 4) {
      // The demo serves artwork without CORS. Its image sits under a transparent label.
      if (pixels[i + 3] < 128) { counts[3]++; continue; }
      const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
      if (r > 90 && r > g * 1.6 && r > b * 1.6) counts[0]++;
      if (g > 90 && g > r * 1.6 && g > b * 1.6) counts[1]++;
      if (b > 90 && b > r * 1.6 && b > g * 1.6) counts[2]++;
    }
    const max = Math.max(...counts);
    return max > 150 ? ['paper', 'green', 'blue', 'remote'][counts.indexOf(max)] : 'loading';
  });
  const image = page.getByTestId('viz-canvas-root').locator('img');
  for (const key of ['blue', 'green', 'remote', 'missing', 'blue', null]) {
    await track(key);
    await expect.poll(label, { timeout: 15000 }).toBe(key === 'missing' || !key ? 'paper' : key);
    if (key === 'remote') {
      await expect(image).toHaveAttribute('src', 'https://demo.example/covers/remote');
      await expect(image).toBeInViewport();
    } else await expect(image).toHaveCount(0);
  }
});

test('Kintsugi covers the whole plate and restores opaque ceramic without artwork', async ({ page }) => {
  test.slow(); // Software WebGL can take several seconds per artwork change.
  await page.route('**/covers/*', route => route.request().url().endsWith('missing')
    ? route.fulfill({ status: 404 })
    : route.fulfill({ contentType: 'image/svg+xml', body: cover('blue') }));
  await page.goto('/?viz=kintsugi&glaze=celadon');
  await page.getByRole('button', { name: 'Microphone' }).click();
  await page.waitForFunction(() => '__voltvizSendspin' in window);
  await page.evaluate(() => (window as any).__voltvizSendspin.inject({ ma: {} }));
  const root = page.getByTestId('viz-canvas-root');
  const image = root.locator('img');
  // Sample the glaze at both edges as well as the centre, away from the player bar.
  const opacity = () => root.locator('canvas').evaluate(async el => {
    await new Promise(requestAnimationFrame);
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.drawImage(el as HTMLCanvasElement, 0, 0, 64, 36);
    const alpha = (x: number) => ctx.getImageData(x, 12, 12, 12).data
      .filter((_, i) => i % 4 === 3).reduce((sum, a) => sum + a, 0) / 144;
    return [alpha(0), alpha(26), alpha(52)];
  });
  for (const url of ['/covers/local', 'https://demo.example/covers/remote', '/covers/missing', '/covers/local', null]) {
    await page.evaluate(artwork_url => (window as any).__voltvizSendspin.setState({
      metadata: artwork_url ? { title: 'Same track', artwork_url } : null,
    }), url);
    if (url && !url.endsWith('missing')) {
      await expect(image).toHaveAttribute('src', url);
      await expect.poll(async () => Math.max(...(await opacity())), { timeout: 15000 }).toBeLessThan(230);
      const fillsPlate = await image.evaluate(el => {
        const art = el.getBoundingClientRect();
        const plate = el.parentElement!.getBoundingClientRect();
        return art.left <= plate.left && art.right >= plate.right && art.top <= plate.top && art.bottom >= plate.bottom;
      });
      expect(fillsPlate).toBe(true);
    } else {
      await expect(image).toHaveCount(0);
      await expect.poll(opacity).toEqual([255, 255, 255]);
    }
  }
});

test('Sendspin artwork setting follows visualizer switches and keeps the player cover', async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 800, height: 640 });
  await page.route('**/covers/*', route => route.fulfill({ contentType: 'image/svg+xml', body: cover('red') }));
  await page.goto('/?viz=backgroundimagesendspin&transition=instant');
  await page.getByRole('button', { name: 'Microphone' }).click();
  await page.waitForFunction(() => '__voltvizSendspin' in window);
  await page.evaluate(() => (window as any).__voltvizSendspin.inject({
    state: { metadata: { title: 'First', artwork_url: '/covers/first' } },
  }));
  const art = page.getByTestId('viz-canvas-root').locator('img');
  const player = page.getByTestId('sendspin-track');
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  const toggle = page.getByRole('button', { name: 'Sendspin artwork' });
  await expect(art).toHaveAttribute('src', '/covers/first');
  await settings.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(page).toHaveURL(/artwork=0/);
  await expect(art).toHaveAttribute('src', /dummycover\.jpg/);
  await page.evaluate(() => (window as any).__voltvizSendspin.setState({
    metadata: { title: 'Second', artwork_url: '/covers/second' },
  }));
  await expect(player).toContainText('Second');
  await expect(player.locator('img')).toHaveAttribute('src', '/covers/second');
  await expect(art).toHaveAttribute('src', /dummycover\.jpg/);

  await page.getByRole('button', { name: 'Close panel' }).click();
  await page.getByTestId('visualizer-picker-open').click();
  await page.getByTestId('viz-card-kintsugi').click();
  await expect(page.locator('[data-viz="kintsugi"] canvas')).toBeAttached({ timeout: 15000 });
  await expect(art).toHaveCount(0);
  await settings.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(art).toHaveAttribute('src', '/covers/second', { timeout: 15000 });
  await expect(page).not.toHaveURL(/artwork=/);
  await toggle.click();
  await expect(art).toHaveCount(0);

  await page.reload();
  await page.getByRole('button', { name: 'Microphone' }).click();
  await settings.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Reset to Defaults' }).click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page).not.toHaveURL(/artwork=/);
});
