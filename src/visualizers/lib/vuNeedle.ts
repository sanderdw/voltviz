/** Linear pointer travel in percent. 100% is 0 VU, the right stop is +3 VU. */
export const VU_STOP = 100 * 10 ** (3 / 20);

export class VuNeedle {
  private drive = 0;
  private position = 0;

  /** `stop` is the end of the scale in percent. */
  constructor(private readonly stop = VU_STOP) {}

  update(samples: Float32Array, sensitivity: number, speed: number, dt: number): number {
    // Average the rectified signal so brief peaks have less influence than sustained sound.
    // A sine with peak amplitude 0.5 has mean absolute value 1/π. Use it as our 0 VU
    // reference, leaving room for loud radio and Sendspin mixes at default sensitivity.
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += Math.abs(samples[i]);
    const mean = samples.length ? sum / samples.length : 0;
    const target = Math.min(this.stop, mean * Math.PI * 100 * Math.max(0, sensitivity));

    // Exact critically damped step in linear travel (95% in 300 ms at normal speed).
    // Limit the drive too, so a sustained overload cannot delay the return to zero.
    const step = 16 * dt * Math.max(0, speed);
    const decay = Math.exp(-step);
    this.position = target + (this.position - target + step * (this.drive - target)) * decay;
    this.drive = target + (this.drive - target) * decay;
    return this.position;
  }
}
