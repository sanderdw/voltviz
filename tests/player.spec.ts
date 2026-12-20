import { test, expect, type Page } from '@playwright/test';

async function observeUsage(page: Page) {
  await page.addInitScript(() => {
    const reports: unknown[] = [];
    Object.assign(window, { reports, voltvizStats: (usage: unknown) => reports.push(usage) });
  });
  return () => page.evaluate(() => (window as any).reports);
}

// A synthetic kick every half second. No media downloads or audio permissions needed.
function track(seconds = 12, hz = 44100) {
  const samples = hz * seconds;
  const wav = Buffer.alloc(44 + samples * 2);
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
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const t = (i / hz) % 0.5;
    wav.writeInt16LE(24000 * Math.sin(2 * Math.PI * (50*t + 3*(1-Math.exp(-30*t)))) * Math.exp(-10*t), 44 + 2*i);
  }
  return { name: 'Test kicks.wav', mimeType: 'audio/wav', buffer: wav };
}

test('local analysis, seeking, switching scenes, and audio cleanup on mobile', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto('/?viz=bars');
  const file = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Local File' }).click();
  await (await file).setFiles(track());
  await expect(page.getByText('Test kicks.wav')).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Analyzed');
  await expect(page.getByTestId('viz-layer')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__voltviz?.engine.frame().beat.count ?? 0),
    { timeout: 9000 }).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const seek = page.getByRole('slider', { name: 'Seek' });
  await seek.fill('6');
  await expect(seek).toHaveValue('6');
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => seek.inputValue().then(Number)).toBeGreaterThan(6);
  const before = Number(await seek.inputValue());
  await page.getByRole('button', { name: 'Hide player' }).click();
  const tab = page.getByRole('button', { name: 'Show player' });
  await expect(tab).toHaveText('Test kicks.wav');
  await expect(page.getByTestId('file-controls')).not.toBeInViewport({ ratio: 0.1 });
  await expect(page.getByTestId('file-controls')).toHaveAttribute('inert', '');
  await expect(tab).toBeInViewport({ ratio: 1 });
  await expect.poll(() => page.getByLabel('Seek').inputValue().then(Number)).toBeGreaterThan(before);
  await tab.click();
  await expect(seek).toBeInViewport({ ratio: 1 });
  await page.getByTestId('visualizer-picker-open').click();
  await page.getByTestId('viz-card-circular').click();
  await page.getByRole('button', { name: /Change audio source/ }).click();
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Test kicks.wav')).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Choose an audio source' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__voltviz.engine.context.state)).toBe('closed');
  expect(errors).toEqual([]);
});

test('pause during scene loading cancels the prepared track start', async ({ page }) => {
  const reports = await observeUsage(page);
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/impl/Bars.ts*', async route => { await ready; await route.continue(); });
  await page.goto('/?viz=bars');
  await page.getByLabel('Local music file').setInputFiles(track());
  await expect(page.getByRole('status')).toHaveText('Loading…');
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Paused');
  release();
  await page.getByTestId('viz-layer').locator('canvas').first().waitFor();
  // Exercise the timeout path as well, without waiting on a wall clock.
  await page.evaluate(() => (window as any).__voltviz.engine.player.startPrepared());
  await expect(page.getByRole('status')).toHaveText('Paused');
  await expect(page.getByLabel('Seek')).toHaveValue('0');
  expect(await reports()).toEqual([]);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Analyzed');
  const start = { visualizer: 'bars', source: 'file', trigger: 'start', shuffle: false };
  await expect.poll(reports).toEqual([start]);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Analyzed');
  expect(await reports()).toEqual([start]);
});

test('prepared beats advanced into live silence stay visible for their delivery frame', async ({ page }) => {
  await page.goto('/?viz=bars');
  await page.getByLabel('Local music file').setInputFiles(track());
  await expect(page.getByRole('status')).toContainText('Analyzed');
  const frames = await page.evaluate(() => {
    const { engine } = (window as any).__voltviz;
    const { player } = engine;
    // Simulate one second of silence before the first hit, with the playhead at 750 ms.
    engine.setOptions({ visualDelayMs: -250 });
    engine.state = { ...engine.analysis, silent: true };
    engine.audibleContextTime = () => engine.context.currentTime;
    Object.defineProperty(player, 'position', { value: 0.75 });
    player.passage = { offset: 0 };
    player.timeline.map.events = [{ type: 'hit', time: 1, strength: 1, confidence: 1, bar: 0 }];
    const now = performance.now();
    return [engine.frame(now), engine.frame(now + 16)].map(frame => [frame.beat.isBeat, frame.silent]);
  });
  expect(frames).toEqual([[true, false], [false, true]]);
});

test('long tracks use bounded decoding and keep the beat timeline after forward and backward seeks', async ({ page }) => {
  await page.addInitScript(() => {
    // A whole-file fallback must not silently satisfy this test.
    BaseAudioContext.prototype.decodeAudioData = () => Promise.reject(new Error('Unexpected full decode'));
  });
  await page.goto('/?viz=bars');
  await page.getByLabel('Local music file').setInputFiles(track(65));
  await expect(page.getByRole('status')).toContainText('Analyzed', { timeout: 20000 });
  const seek = page.getByRole('slider', { name: 'Seek' });
  for (const seconds of [58, 12]) {
    await seek.fill(String(seconds));
    await expect.poll(() => page.evaluate(target => {
      const { player } = (window as any).__voltviz.engine;
      const offset = player.passage?.offset;
      // Check the next detected beat against the known 500 ms spacing in the file.
      const hit = player.timeline.map.events.find((e: { type: string; time: number }) =>
        e.type === 'hit' && e.time > target + 0.25);
      return Math.abs(offset - target) < 0.2 && Math.abs(hit?.time - (target + 0.5)) < 0.05 &&
        player.position > target && player.position < target + 5 && player.peaks.length === 120;
    }, seconds)).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__voltviz.engine.frame().beat.count)).toBeGreaterThan(0);
  }
});

test('a missing streaming decoder falls back safely without decoding a long file in full', async ({ page }) => {
  await page.route('**/prepare.worker.ts*', route => route.abort());
  await page.goto('/?viz=bars');
  await page.getByLabel('Local music file').setInputFiles(track(301, 8000));
  await expect(page.getByRole('status')).toHaveText('Live analysis');
  await expect.poll(() => page.getByLabel('Seek').inputValue().then(Number)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByLabel('Local music file').setInputFiles(track(65, 8000));
  await expect(page.getByRole('status')).toContainText('Analyzed', { timeout: 15000 });
});

for (const save of [false, true]) {
  test(`remote playlist honors save=${save} and the name chosen while loading`, async ({ page }) => {
    const headers = { 'Access-Control-Allow-Origin': '*' };
    const url = 'https://radio.example/live';
    await page.route(url, route => route.fulfill({ body: track().buffer, contentType: 'audio/wav', headers }));
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    await page.route('https://radio.example/list.m3u', async route => {
      await ready;
      await route.fulfill({ body: '#EXTM3U\n#EXTINF:-1,Playlist title\n' + url, headers });
    });
    await page.goto('/?viz=bars');
    await page.getByRole('button', { name: 'Radio', exact: true }).click();
    await page.getByLabel('Stream or playlist URL').fill('https://radio.example/list.m3u');
    const checkbox = page.getByLabel('Save station URL on this device');
    await checkbox.setChecked(!save);
    if (!save) await page.getByLabel('Station name').fill('Old name');
    await page.getByRole('button', { name: 'Play station' }).click();
    await expect(page.getByRole('button', { name: 'Opening…' })).toBeVisible();
    await checkbox.setChecked(save);
    if (save) await page.getByLabel('Station name').fill('New name');
    release();
    await expect(page.getByRole('status')).toHaveText('Live');
    await expect(page.getByText(save ? 'New name' : 'Playlist title')).toBeVisible();
    const stored = await page.evaluate(() => localStorage.getItem('voltviz.stations.v1'));
    expect(JSON.parse(stored ?? '[]')).toEqual(save ? [{ url, name: 'New name' }] : []);
  });
}

test('name, collapse, reopen and rename a saved radio station', async ({ page }) => {
  await page.route('https://radio.example/live', route => route.fulfill({
    body: track().buffer, contentType: 'audio/wav', headers: { 'Access-Control-Allow-Origin': '*' },
  }));
  await page.goto('/?viz=bars');
  const open = page.getByRole('button', { name: 'Radio', exact: true });
  await open.click();
  await page.getByLabel('Stream or playlist URL').fill('https://radio.example/live');
  await page.getByLabel('Save station URL on this device').check();
  await page.getByLabel('Station name').fill('  Evening jazz  ');
  await page.getByRole('button', { name: 'Play station' }).click();
  await expect(page.getByRole('status')).toHaveText('Live');
  await expect(page.getByText('Evening jazz')).toBeVisible();
  await page.getByRole('button', { name: 'Hide player' }).click();
  const tab = page.getByRole('button', { name: 'Show player' });
  await expect(tab).toHaveText('Evening jazz');
  await expect(page.getByTestId('radio-controls')).not.toBeInViewport({ ratio: 0.1 });
  await page.reload();
  await open.click();
  await page.getByRole('button', { name: 'Rename Evening jazz' }).click();
  await page.getByLabel('New station name').fill('Jazz FM');
  await page.getByRole('button', { name: 'Save name' }).click();
  await page.reload();
  await open.click();
  await page.getByRole('button', { name: 'Jazz FM', exact: true }).click();
  await expect(tab).toHaveText('Jazz FM');
  await tab.click();
  await expect(page.getByRole('status')).toHaveText('Live');
  await expect(page.getByRole('button', { name: 'Stop radio' })).toBeInViewport({ ratio: 1 });
});

test('pick a station from M3U, play through Web Audio and remember it only on request', async ({ page }) => {
  await page.route('https://radio.example/**', route => route.fulfill({
    body: track().buffer, contentType: 'audio/wav', headers: { 'Access-Control-Allow-Origin': '*' },
  }));
  await page.goto('/?viz=bars');
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  const playlist = '#EXTM3U\n#EXTINF:-1,Kick FM\nhttps://radio.example/one\nhttps://radio.example/two';
  await page.getByLabel('Radio playlist').setInputFiles({
    name: 'Stations.m3u', mimeType: 'audio/x-mpegurl', buffer: Buffer.from(playlist),
  });
  await page.getByLabel('Save station URL on this device').check();
  await page.getByRole('button', { name: 'Kick FM' }).click();
  await expect(page.getByRole('status')).toHaveText('Live');
  await expect(page.getByRole('slider', { name: 'Seek' })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__voltviz?.engine.analysis?.peak ?? 0)).toBeGreaterThan(0);
  expect(page.url()).not.toContain('radio.example');
  await page.getByRole('button', { name: 'Stop radio' }).click();
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  await page.getByRole('button', { name: 'Remove Kick FM' }).click();
  await expect(page.getByText('Kick FM')).toHaveCount(0);
});

test('a stream that blocks analysis has an actionable error', async ({ page }) => {
  const reports = await observeUsage(page);
  await page.route('https://blocked.example/**', route => route.fulfill({ status: 403 }));
  await page.goto('/?viz=bars');
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  await page.getByLabel('Stream or playlist URL').fill('https://blocked.example/live');
  await page.getByRole('button', { name: 'Play station' }).click();
  await expect(page.getByRole('status')).toContainText('System Audio');
  await page.getByTestId('visualizer-picker-open').click();
  await page.getByTestId('viz-card-circular').click();
  await expect(page.getByTestId('visualizer-picker-open')).toContainText('Circular');
  expect(await reports()).toEqual([]);
});

test('switching from radio to a local file keeps the scene and releases the previous player', async ({ page }) => {
  const reports = await observeUsage(page);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('https://radio.example/live', route => route.fulfill({
    body: track().buffer, contentType: 'audio/wav', headers: { 'Access-Control-Allow-Origin': '*' },
  }));
  await page.goto('/?viz=bars');
  await page.getByRole('button', { name: 'Radio', exact: true }).click();
  await page.getByLabel('Stream or playlist URL').fill('https://radio.example/live');
  await page.getByRole('button', { name: 'Play station' }).click();
  await expect(page.getByRole('status')).toHaveText('Live');
  await page.getByTestId('viz-layer').waitFor();
  const old = await page.evaluateHandle(() => (window as any).__voltviz.engine.context);
  await page.getByRole('button', { name: /Change audio source/ }).click();
  await page.getByLabel('Local music file').setInputFiles(track());
  await expect(page.getByRole('status')).toContainText('Analyzed');
  await expect(page.getByTestId('viz-layer')).toHaveAttribute('data-viz', 'bars');
  expect(await old.evaluate(ctx => ctx.state)).toBe('closed');
  await expect.poll(reports).toEqual([
    { visualizer: 'bars', source: 'radio', trigger: 'start', shuffle: false },
    { visualizer: 'bars', source: 'file', trigger: 'start', shuffle: false },
  ]);
  expect(errors).toEqual([]);
});

test('skip preparation and play the original file with the fallback audio host', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(AudioContext.prototype, 'audioWorklet', { value: undefined });
    // Hold decoding until the listener deliberately skips it.
    OfflineAudioContext.prototype.decodeAudioData = () => new Promise<AudioBuffer>(() => {});
  });
  await page.goto('/?viz=bars');
  await page.getByLabel('Local music file').setInputFiles(track());
  await page.getByRole('button', { name: 'Play now with live analysis' }).click();
  await expect(page.getByRole('status')).toHaveText('Live analysis');
  await expect.poll(() => page.evaluate(() => (window as any).__voltviz?.engine.analysis?.peak ?? 0)).toBeGreaterThan(0);
  await expect(page.getByRole('slider', { name: 'Seek' })).toBeEnabled();
});

test('an invalid audio file leaves the source chooser usable', async ({ page }) => {
  await page.goto('/?viz=bars');
  await page.getByLabel('Local music file').setInputFiles({ name: 'bad.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('not an MP3') });
  await expect(page.getByText(/could not play the file/)).toBeVisible();
  await page.getByLabel('Local music file').setInputFiles(track());
  await expect(page.getByRole('status')).toContainText('Analyzed');
});
