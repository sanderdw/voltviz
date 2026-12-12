/** A small original example with a soft opening, a beat, a break and a return.
 * Rendered locally so the studio has an inspectable track even when offline. */
export function demo() {
  const rate = 44100;
  const buffer = new AudioBuffer({ length: 24 * rate, numberOfChannels: 1, sampleRate: rate });
  const x = buffer.getChannelData(0);
  let seed = 25;
  const noise = () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296 - 0.5);
  const tau = 2 * Math.PI;
  const chords = [[110, 164.81, 261.63, 329.63], [87.31, 130.81, 220, 329.63],
    [130.81, 196, 246.94, 329.63], [98, 146.83, 220, 293.66]];
  const add = (start: number, length: number, fn: (s: number) => number) => {
    const offset = Math.round(start * rate);
    const end = Math.min(x.length - offset, Math.round(length * rate));
    for (let i = 0; i < end; i++) x[offset + i] += fn(i / rate);
  };
  for (let bar = 0; bar < 12; bar++) {
    const chord = chords[bar % 4];
    const start = bar * 2;
    const drums = bar >= 1 && (bar < 6 || bar >= 8);
    for (const hz of chord) {
      add(start, 2.4, t => 0.045 * (Math.sin(tau * hz * t) + 0.6 * Math.sin(tau * (hz + 0.7) * t)) *
        Math.min(1, t * 5, (2.4 - t) * 2.5));
    }
    for (let n = 0; n < 8; n++) {
      const t = start + n / 4;
      const hz = chord[[1, 2, 3, 1, 2, 1, 3, 2][n]] * (n === 6 ? 4 : 2);
      const volume = (n % 3 === 0 ? 0.15 : 0.085) * (bar === 6 ? 0.4 : 1);
      add(t, 0.8, u => volume * Math.min(1, u * 150) * Math.exp(-7 * u) *
        (Math.sin(tau * hz * u) + 0.22 * Math.sin(tau * 2 * hz * u)));
      if (!drums) continue;
      if (!(n % 2) && !(bar === 5 && n === 6)) {
        add(t, 0.42, u => 0.58 * Math.sin(tau * (50 * u + (110 / 30) * (1 - Math.exp(-30 * u)))) *
          Math.exp(-u / 0.115) + (u < 0.002 ? 0.32 * noise() : 0));
      }
      if (n % 4 === 2) add(t + 0.012, 0.22, u => noise() * 0.55 * Math.exp(-u * 20));
      if (n % 2 || bar >= 9) {
        let prev = 0;
        add(t + 0.006, 0.12, u => {
          const v = noise(), y = v - prev;
          prev = v;
          return 0.19 * y * Math.exp(-u * (bar % 2 ? 40 : 72));
        });
      }
    }
  }
  for (let i = 0; i < x.length; i++) x[i] *= Math.min(1, (x.length - i) / (rate * 0.45));
  return buffer;
}

export function mono(audio: AudioBuffer) {
  const samples = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < samples.length; i++) samples[i] += channel[i] / audio.numberOfChannels;
  }
  return samples;
}

/** Store one pair of signed extrema per ~3 ms. Zooming and repainting
 * the timeline never have to scan minutes of raw samples. */
export function envelope(audio: AudioBuffer) {
  const size = 128;
  const bins = Math.ceil(audio.length / size);
  const levels = new Float32Array(bins * 2);
  let max = 0.001;
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c);
    for (let j = 0; j < bins; j++) {
      let lo = 0, hi = 0;
      const end = Math.min(ch.length, (j + 1) * size);
      for (let i = j * size; i < end; i++) {
        lo = Math.min(lo, ch[i]);
        hi = Math.max(hi, ch[i]);
      }
      levels[2 * j] = Math.min(levels[2 * j], lo);
      levels[2 * j + 1] = Math.max(levels[2 * j + 1], hi);
      max = Math.max(max, -lo, hi);
    }
  }
  return { levels, max, rate: audio.sampleRate / size };
}
