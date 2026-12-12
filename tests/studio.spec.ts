import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('playback lights only the visible detections at the playhead', async ({ page }) => {
  // Hold a real playback frame long enough to inspect simultaneous, short-lived hits.
  await page.addInitScript(() => {
    Object.defineProperty(AudioContext.prototype, 'currentTime', {
      get: () => Number(document.documentElement.dataset.clock ?? 0),
    });
  });
  const advance = (seconds: number) => page.evaluate(t => {
    document.documentElement.dataset.clock = String(t);
  }, seconds);
  await page.goto('/studio/');
  await expect(page.getByRole('status')).toHaveText('Settings saved locally');
  const active = page.locator('.labels button[data-active=true]');
  const lights = page.locator('.playhead .hit-light');
  const kick = page.getByTitle('Hide Kick', { exact: true });
  await expect(active).toHaveCount(0);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await advance(0.54);
  await expect(page.getByTitle('Hide Accent')).toHaveAttribute('data-active', 'true');
  await expect(kick).toHaveAttribute('data-active', 'false');
  await advance(13.04);
  await expect(page.locator('.clock')).toContainText('00:13.');
  await expect(kick).toHaveAttribute('data-active', 'false');
  await advance(18.54);
  await expect(active).toHaveText([/^Kick/, /^Beat/, /^Snare/, /^Hi-hat/]);
  await expect(lights).toHaveCount(4);
  await expect(kick.locator('.hit-meter')).toBeVisible();
  await kick.click();
  await expect(lights).toHaveCount(3);
  await page.getByTitle('Show Kick').click();
  await expect(lights).toHaveCount(4);
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(active).toHaveCount(0);
  await expect(lights).toHaveCount(0);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await advance(18.56);
  await expect(page.locator('.clock')).toContainText('00:18.5');
  await expect(active).toHaveCount(0);

  await page.getByRole('button', { name: 'Loop view' }).click();
  await advance(24.54);
  await expect(page.locator('.clock')).toContainText('00:00.5');
  await expect(page.getByTitle('Hide Accent')).toHaveAttribute('data-active', 'true');
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByText('Add event').click();
  await page.getByLabel('Time in seconds').fill('13.25');
  await page.getByText('Save event').click();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await advance(24.58);
  await expect(kick).toHaveAttribute('data-active', 'true');
  await page.getByText('Original', { exact: true }).click();
  await expect(kick).toHaveAttribute('data-active', 'false');
  await page.getByText('Tuned', { exact: true }).click();
  await expect(kick).toHaveAttribute('data-active', 'true');
});

test('the 0.38.0 profile imports into Tuned and leaves Original unchanged', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/studio/');
  const kicks = page.getByTitle('Hide Kick', { exact: true }).locator('small');
  const filter = page.getByLabel('Percussion filter');
  await expect(page.locator('.switch button')).toHaveText(['Original', 'Tuned']);
  await expect(kicks).toHaveText('35');
  await page.getByLabel('Profile file').setInputFiles('docs/reference/voltviz-0.38.0.json');
  await expect(kicks).toHaveText('170');
  await expect(filter).not.toBeChecked();
  await expect(page.getByLabel('Minimum bass share')).toBeDisabled();
  await expect(page.getByText('Add event')).toBeEnabled();
  const downloaded = page.waitForEvent('download');
  await page.getByText('Export profile').click();
  const buffer = await readFile(await (await downloaded).path());
  expect(JSON.parse(buffer.toString())).toMatchObject({ percussionGate: false, kick: 1, style: 'auto' });
  await page.getByText('Original', { exact: true }).click();
  await expect(kicks).toHaveText('35');
  await expect(filter).toBeChecked();
  await page.getByText('Tuned', { exact: true }).click();
  await expect(kicks).toHaveText('170');
  await filter.check();
  await expect(kicks).toHaveText('35');
  await expect(page.getByLabel('Minimum bass share')).toBeEnabled();
});

test('studio plays, loops, tunes the detector and compares with the original pass', async ({ page }) => {
  await page.goto('/studio/');
  const status = page.getByRole('status');
  const kicks = page.locator('.labels button').first().locator('small');
  await expect(status).toHaveText('Settings saved locally');
  await expect(page.locator('.tempo')).toContainText('120');
  const count = Number(await kicks.innerText());
  expect(count).toBeGreaterThan(20);
  const overlay = page.getByLabel('Waveform overlay');
  const canvas = page.locator('.wave canvas');
  const waveformImage = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());
  const withKicks = await waveformImage();
  await overlay.selectOption('hat');
  await expect.poll(async () => (await waveformImage()) !== withKicks).toBe(true);
  await overlay.selectOption('kick');
  await page.getByLabel('Next kick').click();
  await expect(page.locator('.inspection')).toContainText('Kick');
  await page.getByLabel('Previous kick').click();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(async () => Number(await page.getByLabel('Seek track').inputValue())).toBeGreaterThan(0.1);
  await page.getByRole('button', { name: 'Pause' }).click();
  const waveform = (await page.locator('.wave').boundingBox())!;
  await page.mouse.move(waveform.x + waveform.width * 0.1, waveform.y + 20);
  await page.mouse.down();
  await page.mouse.move(waveform.x + waveform.width * 0.3, waveform.y + 20);
  await page.mouse.up();
  await expect(page.locator('.loop-on')).toBeVisible();
  await page.getByLabel('Zoom in').click();
  await expect(page.getByRole('slider', { name: 'Pan timeline' })).toBeVisible();
  await page.getByLabel('Kick sensitivity').press('Home');
  await expect(status).toHaveText('Settings saved locally');
  await expect.poll(async () => Number(await kicks.innerText())).toBeLessThan(count);
  const tuned = await kicks.innerText();
  await page.getByText('Original', { exact: true }).click();
  await expect(kicks).toHaveText(String(count));
  await expect(page.getByText('Add event')).toBeDisabled();
  await page.getByText('Tuned', { exact: true }).click();
  await expect(kicks).toHaveText(tuned);
  const downloaded = page.waitForEvent('download');
  await page.getByText('Export profile').click();
  const path = await (await downloaded).path();
  expect(JSON.parse(await readFile(path, 'utf8')).kick).toBe(0.2);
  await page.reload();
  await expect(page.getByLabel('Kick sensitivity')).toHaveValue('0.2');
  await page.getByText('Reset').click();
  await expect(kicks).toHaveText(String(count));
  await page.getByLabel('Profile file').setInputFiles({ name: 'saved.json', mimeType: 'application/json', buffer: await readFile(path) });
  await expect(kicks).toHaveText(tuned);
});

// A smooth, bass-heavy tone with no percussion, decoded by the real file picker path.
function tone() {
  const hz = 44100;
  const n = hz * 3;
  const wav = Buffer.alloc(44 + 2 * n);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(hz, 24);
  wav.writeUInt32LE(hz * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    wav.writeInt16LE(15000 * Math.sin(2 * Math.PI * 80 * i / hz) * Math.sin(Math.PI * i / n), 44 + i * 2);
  }
  return { name: 'calm bass.wav', mimeType: 'audio/wav', buffer: wav };
}

test('open a local file, correct events, undo, and export a CSV on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/studio/');
  await expect(page.getByRole('status')).toHaveText('Settings saved locally');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.getByLabel('Audio file').setInputFiles(tone());
  await expect(page.getByText('calm bass.wav')).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Settings saved locally');
  const kicks = page.locator('.labels button').first().locator('small');
  await expect(kicks).toHaveText('0');
  await page.getByLabel('Filter events').selectOption('kick');
  await page.getByText('Add event').click();
  await page.getByLabel('Time in seconds').fill('1.234');
  await page.getByText('Save event').click();
  await expect(kicks).toHaveText('1');
  await page.getByRole('button', { name: /Edit Kick/ }).click();
  await page.getByLabel('Time in seconds').fill('2');
  await page.getByText('Save event').click();
  await expect(page.getByText('00:02.000', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Remove Kick/ }).click();
  await expect(kicks).toHaveText('0');
  await page.getByLabel('Undo marker edit').click();
  await expect(kicks).toHaveText('1');
  const downloaded = page.waitForEvent('download');
  await page.getByText('CSV', { exact: true }).click();
  const path = await (await downloaded).path();
  expect(await readFile(path, 'utf8')).toContain('2.000000,kick,1.00000,manual');
  await page.getByText('Original', { exact: true }).click();
  await expect(kicks).toHaveText('0');
});
