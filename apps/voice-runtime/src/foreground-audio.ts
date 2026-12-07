const noiseFloorInitWindows = 5;
const noiseFloorFallAlpha = 0.25;
const noiseFloorRiseAlpha = 0.03;
const noiseFloorMarginDb = 6;
const candidateNoiseMarginDb = 3;
const maxNoiseFloorGateDb = -36;

const makeupGainTargetDb = -20;
const makeupGainEngageBelowDb = -24;
const makeupGainMaxDb = 18;
const makeupGainMinFrameDb = -56;
const makeupGainPeakCeiling = 30_000;
const makeupGainSmoothing = 0.35;

/** Computes the RMS level of a mono PCM16 frame in dBFS. */
export function frameLevelDb(frame: Int16Array): number {
  if (frame.length === 0) return -96;
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const sample = frame[i]!;
    sum += sample * sample;
  }
  return 10 * Math.log10(Math.max(sum / frame.length, 1) / 32_768 ** 2);
}

/**
 * Tracks the room's steady non-speech ambient noise floor in dBFS so faint
 * far-field voices barely above room noise are rejected even before the
 * foreground speaker's level has been calibrated.
 */
export class AmbientNoiseFloor {
  readonly #initialSamples: number[] = [];
  #floorDb?: number;

  get levelDb(): number | undefined {
    return this.#floorDb;
  }

  observeNonSpeech(levelDb: number): void {
    if (!Number.isFinite(levelDb)) return;
    if (this.#floorDb === undefined) {
      this.#initialSamples.push(levelDb);
      if (this.#initialSamples.length >= noiseFloorInitWindows) {
        const sorted = this.#initialSamples.slice().sort((a, b) => a - b);
        this.#floorDb = sorted[Math.floor(sorted.length / 2)]!;
        this.#initialSamples.length = 0;
      }
      return;
    }
    const alpha =
      levelDb < this.#floorDb ? noiseFloorFallAlpha : noiseFloorRiseAlpha;
    this.#floorDb += (levelDb - this.#floorDb) * alpha;
  }

  /**
   * Minimum dBFS threshold required for speech onset above ambient noise,
   * capped so loud steady-state fans never lock out a foreground speaker.
   */
  floorThresholdDb(baseFloorDb: number): number {
    if (this.#floorDb === undefined) return baseFloorDb;
    const snrFloorDb = Math.min(
      maxNoiseFloorGateDb,
      this.#floorDb + noiseFloorMarginDb,
    );
    return Math.max(baseFloorDb, snrFloorDb);
  }

  /**
   * Low energy threshold for tentatively holding opening consonant frames in
   * pre-roll while the listening gate is closed, avoiding lag on pure quiet.
   */
  candidateEnergyDb(baseFloorDb: number): number {
    const quietFloorDb = baseFloorDb - 4;
    if (this.#floorDb === undefined) return quietFloorDb;
    const ambientCandidateDb = Math.min(
      maxNoiseFloorGateDb,
      this.#floorDb + candidateNoiseMarginDb,
    );
    return Math.max(quietFloorDb, ambientCandidateDb);
  }

  reset(): void {
    this.#initialSamples.length = 0;
    this.#floorDb = undefined;
  }
}

/**
 * Bounded, peak-limited post-gate makeup gain for admitted foreground speech.
 * Because gated silence and distant speakers are already digital zero, this
 * levels quiet hardware microphones (with browser AGC disabled) without ever
 * amplifying background speech or room noise.
 */
export class ForegroundMakeupGain {
  #gain = 1;

  apply(frame: Int16Array, referenceLevelDb: number | undefined): Int16Array {
    if (frame.length === 0) return frame;
    if (
      referenceLevelDb === undefined ||
      !Number.isFinite(referenceLevelDb) ||
      referenceLevelDb >= makeupGainEngageBelowDb
    ) {
      if (this.#gain <= 1.01) {
        this.#gain = 1;
        return frame;
      }
      this.#gain += (1 - this.#gain) * makeupGainSmoothing;
      if (this.#gain <= 1.01) {
        this.#gain = 1;
        return frame;
      }
    } else {
      const desiredDb = Math.min(
        makeupGainMaxDb,
        Math.max(0, makeupGainTargetDb - referenceLevelDb),
      );
      const desiredGain = 10 ** (desiredDb / 20);
      this.#gain += (desiredGain - this.#gain) * makeupGainSmoothing;
    }

    // Never amplify near-silent frames (post-speech tail hiss or zero frames).
    if (frameLevelDb(frame) < makeupGainMinFrameDb) return frame;

    let peak = 0;
    for (let i = 0; i < frame.length; i += 1) {
      const abs = Math.abs(frame[i]!);
      if (abs > peak) peak = abs;
    }
    if (peak === 0) return frame;

    const effectiveGain = Math.min(this.#gain, makeupGainPeakCeiling / peak);
    if (effectiveGain <= 1.01) return frame;

    const scaled = new Int16Array(frame.length);
    for (let i = 0; i < frame.length; i += 1) {
      const value = Math.round(frame[i]! * effectiveGain);
      scaled[i] = Math.max(-32_768, Math.min(32_767, value));
    }
    return scaled;
  }

  reset(): void {
    this.#gain = 1;
  }
}
