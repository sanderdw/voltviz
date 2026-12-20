import { test, expect } from '@playwright/test';
import { visualizers } from '../src/visualizers/registry';
import type { VisualizerHost } from '../src/visualizers/runtime/VisualizerHost';

test.use({
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
});

// Every registered visualizer must mount, draw and run without console errors.
test.describe('VoltViz – every visualizer mounts and runs', () => {
  for (const v of visualizers) {
    test(`${v.id}`, async ({ page }) => {
      const errors: string[] = [];
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(`/?viz=${v.id}`);
      await page.getByRole('button', { name: 'Microphone' }).click();
      await expect(page.locator('[data-testid="viz-canvas-root"] canvas').first()).toBeAttached({ timeout: 15000 });
      await page.waitForTimeout(1500);
      const { failed, shot } = await page.evaluate(id => {
        const { host } = (window as unknown as { __voltviz: { host: VisualizerHost } }).__voltviz;
        return { failed: host.stats().find(s => s.id === id)?.failed, shot: host.currentShot(id) };
      }, v.id);
      expect(failed).toBe(false);
      const camera = page.getByTestId('viz-camera');
      if (shot) {
        await expect(camera).toHaveValue('auto');
        const choices = await camera.locator('option').evaluateAll(options => options.map(o => o.getAttribute('value')));
        expect(choices.length).toBeGreaterThan(2);
        expect(choices).toContain(shot);
      } else {
        await expect(camera).toHaveCount(0);
      }
      expect(errors).toEqual([]);
    });
  }
});
