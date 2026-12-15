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

    await page.getByRole('button', { name: 'Show UI' }).click();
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

    await page.locator('input[type=file]').setInputFiles({
      name: 'green.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(cover('green')),
    });
    await expect.poll(drawn).toContain('data:image/svg+xml');
    await track('c');
    await expect(page.getByTestId('sendspin-track')).toContainText('c');
    expect(await drawn()).toContain('data:image/svg+xml');
  });
}
