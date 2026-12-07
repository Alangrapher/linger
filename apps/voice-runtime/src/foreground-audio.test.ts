import { describe, expect, it } from "vitest";

import {
  AmbientNoiseFloor,
  ForegroundMakeupGain,
  frameLevelDb,
} from "./foreground-audio.js";

describe("AmbientNoiseFloor", () => {
  it("stays at the base floor until enough non-speech windows establish a robust median", () => {
    const floor = new AmbientNoiseFloor();
    // Four quiet windows plus one loud transient during warm-up should still
    // initialize at the quiet median (-46 dBFS), not the outlier (-18 dBFS).
    for (const db of [-46, -46, -18, -46]) {
      floor.observeNonSpeech(db);
      expect(floor.levelDb).toBeUndefined();
      expect(floor.floorThresholdDb(-50)).toBe(-50);
    }
    floor.observeNonSpeech(-46);
    expect(floor.levelDb).toBe(-46);
    expect(floor.floorThresholdDb(-50)).toBe(-40);
  });

  it("caps the ambient SNR threshold so loud steady noise never locks out foreground speech", () => {
    const floor = new AmbientNoiseFloor();
    for (let i = 0; i < 6; i += 1) floor.observeNonSpeech(-26);
    expect(floor.floorThresholdDb(-50)).toBe(-36);
    expect(floor.candidateEnergyDb(-50)).toBe(-36);
  });

  it("tracks quiet drops faster than transient rises and clears on reset", () => {
    const floor = new AmbientNoiseFloor();
    for (let i = 0; i < 5; i += 1) floor.observeNonSpeech(-44);
    floor.observeNonSpeech(-30);
    const afterRise = floor.levelDb!;
    expect(afterRise - -44).toBeLessThan(1);
    floor.observeNonSpeech(-60);
    expect(afterRise - floor.levelDb!).toBeGreaterThan(3);
    floor.reset();
    expect(floor.levelDb).toBeUndefined();
    expect(floor.floorThresholdDb(-50)).toBe(-50);
  });
});

describe("ForegroundMakeupGain", () => {
  it("leaves normal microphones bit-exact untouched", () => {
    const gain = new ForegroundMakeupGain();
    const frame = new Int16Array(320).fill(3_200);
    expect(gain.apply(frame, -20)).toBe(frame);
  });

  it("boosts quiet foreground speech toward target without clipping peaks or boosting silence", () => {
    const gain = new ForegroundMakeupGain();
    // ~ -40 dBFS foreground speech (int16 RMS 328)
    const quietSpeech = new Int16Array(320).fill(328);
    let boosted: Int16Array = quietSpeech;
    for (let i = 0; i < 12; i += 1) {
      boosted = gain.apply(quietSpeech, -40);
    }
    expect(frameLevelDb(boosted)).toBeGreaterThan(-24);
    expect(frameLevelDb(boosted)).toBeLessThanOrEqual(-20);

    // Sudden loud plosive peak must stay peak-limited below int16 clipping.
    const plosive = new Int16Array(320).fill(12_000);
    const limited = gain.apply(plosive, -40);
    expect(Math.max(...limited.map(Math.abs))).toBeLessThanOrEqual(30_000);

    // Digital zero and near-silent frames (< -56 dBFS) are never amplified.
    const zeros = new Int16Array(320);
    expect(gain.apply(zeros, -40)).toBe(zeros);
    const nearSilent = new Int16Array(320).fill(10);
    expect(gain.apply(nearSilent, -40)).toBe(nearSilent);
  });
});
