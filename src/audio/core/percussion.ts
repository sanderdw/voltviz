import type { OnsetFrame } from './onset.ts';

// Hops are ~5.8 ms at all sample rates. At decision time the candidate is two
// hops old, so these windows add no latency to the existing peak picker.
function mean16(buf: Float64Array, latest: number, start: number, length: number): number {
  let total = 0;
  for (let i = 0; i < length; i++) total += buf[(latest - start - i) & 15];
  return total / length;
}

function mean8(buf: Float64Array, latest: number, start: number, length: number): number {
  let total = 0;
  for (let i = 0; i < length; i++) total += buf[(latest - start - i) & 7];
  return total / length;
}

/** Separate the timing cues used by the tracker from evidence of an audible impact. */
export class Percussion {
  private readonly low = new Float64Array(16);
  private readonly full = new Float64Array(16);
  private readonly click = new Float64Array(16);
  private readonly mid = new Float64Array(8);
  private readonly high = new Float64Array(8);
  private count = 0;
  private readonly bassShare: number;
  kick = false;
  impact = false;
  attack = false;

  constructor(bassShare: number) {
    this.bassShare = bassShare;
  }

  push(f: OnsetFrame, chill: boolean): void {
    const latest = this.count++;
    const i16 = latest & 15;
    const i8 = latest & 7;
    this.low[i16] = f.lowEnergy;
    this.full[i16] = f.rms * f.rms;
    this.click[i16] = f.clickEnergy;
    this.mid[i8] = f.mid;
    this.high[i8] = f.hat;

    // Integrate over ~23 ms. A single hop of sub-bass can be almost entirely
    // a zero crossing, even in a constant tone. Compare with the prior ~46 ms.
    const low = mean16(this.low, latest, 0, 4);
    const before = mean16(this.low, latest, 5, 8);
    const full = mean16(this.full, latest, 0, 5);
    const fullBefore = mean16(this.full, latest, 5, 8);
    const click = mean16(this.click, latest, 0, 6);
    const clickBefore = mean16(this.click, latest, 6, 9);
    const mid = mean8(this.mid, latest, 0, 5);
    const high = mean8(this.high, latest, 0, 5);
    // A broad attack excites the upper bands too. Ignore numerical leakage
    // and tiny harmonics of a low note (click power below about -39 dB).
    const broadband = high > Math.max(0.001, 0.08 * mid) && click > full * 0.00012;
    const sharp = broadband && mid > 0.08 && click > clickBefore * 1.8;
    // A hat over a rolling bass note can look like a broadband attack.
    // Discount a steady bass-dominated note when most of the flux is treble.
    const hatOverBass = !f.fallingBass && low > 0.6 * full && high > 0.6 * mid;
    const rise = f.fallingBass && sharp ? 1.25 : 1.65;
    const bassAttack = !hatOverBass && low > rise * before && low > this.bassShare * full;
    // A rounded, pitch-swept drum can have very little treble. Require a
    // strong isolated attack and a falling pitch in that case.
    const sweep = f.fallingBass && low > 8 * before && low > 0.25 * full && click < full * 0.00012;
    // In Chill a bass note and an unrelated high note often coincide. Require
    // a distinct attack in both bands. Elsewhere allow a prominent bass drum
    // to cut through continuous, already bright percussion.
    const distinct = low > 0.17 * full && click > 3.2 * clickBefore &&
      (low > 3.2 * before || f.fallingBass);
    const punch = sharp || (broadband && low > 3.2 * before && (click > clickBefore || full > 2 * fullBefore));
    this.kick = bassAttack && (sweep || (chill ? distinct && broadband && (sharp || f.fallingBass) : punch));
    this.impact = this.kick || (sharp && (!chill || (mid > 0.16 && click > 4 * clickBefore)));
    // Keep gentle musical attacks (piano, strums) on the pulse. Suppress
    // stationary pads that produce only small, periodic spectral differences.
    this.attack = this.impact || click > 1.6 * clickBefore || full > 1.6 * fullBefore;
  }
}
