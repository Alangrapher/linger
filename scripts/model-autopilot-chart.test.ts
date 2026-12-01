import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

import {
  CHART_HEIGHT,
  CHART_WIDTH,
  CLOUD_REFERENCES,
  SCORE_SCALE,
  SCORE_ZONES,
  buildModelAutopilotAltText,
  buildModelAutopilotChartModel,
  computeSvgSha256,
  computeTierLayout,
  extractReadmeAutopilotAltText,
  parseLocalInferencePublicTiers,
  parseReadmePublicTiers,
  readWebpDimensions,
  readWebpSvgSha256,
  renderModelAutopilotSvg,
  scoreToX,
  stampWebpSvgSha256,
  syncReadmeAutopilotAltText,
} from "./generate-model-autopilot-chart.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const GENERATOR_SCRIPT = path.join(
  REPO_ROOT,
  "scripts/generate-model-autopilot-chart.mjs",
);

function buildMinimalVp8xWebp(width: number, height: number): Buffer {
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[0] = 0x10;
  vp8xPayload.writeUIntLE(width - 1, 4, 3);
  vp8xPayload.writeUIntLE(height - 1, 7, 3);
  const vp8xHeader = Buffer.alloc(8);
  vp8xHeader.write("VP8X", 0, 4, "ascii");
  vp8xHeader.writeUInt32LE(10, 4);

  const vp8Payload = Buffer.from([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0, 0]);
  const vp8Header = Buffer.alloc(8);
  vp8Header.write("VP8 ", 0, 4, "ascii");
  vp8Header.writeUInt32LE(vp8Payload.length, 4);

  const body = Buffer.concat([vp8xHeader, vp8xPayload, vp8Header, vp8Payload]);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([riff, body]);
}

function buildMinimalVp8lWebp(width: number, height: number): Buffer {
  const payload = Buffer.alloc(6);
  payload[0] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  payload.writeUInt32LE(bits >>> 0, 1);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write("VP8L", 0, 4, "ascii");
  chunkHeader.writeUInt32LE(payload.length, 4);

  const body = Buffer.concat([chunkHeader, payload]);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([riff, body]);
}

interface OrthogonalSegment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

function traceSegments(trace: {
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly railY: number;
}): OrthogonalSegment[] {
  if (Math.abs(trace.endX - trace.startX) <= 4) {
    return [
      {
        x1: trace.startX,
        y1: trace.startY,
        x2: trace.endX,
        y2: trace.endY,
      },
    ];
  }
  return [
    { x1: trace.startX, y1: trace.startY, x2: trace.startX, y2: trace.railY },
    { x1: trace.startX, y1: trace.railY, x2: trace.endX, y2: trace.railY },
    { x1: trace.endX, y1: trace.railY, x2: trace.endX, y2: trace.endY },
  ];
}

function segmentsCrossStrictly(
  a: OrthogonalSegment,
  b: OrthogonalSegment,
): boolean {
  const aHorizontal = Math.abs(a.y1 - a.y2) < 1e-6;
  const bHorizontal = Math.abs(b.y1 - b.y2) < 1e-6;
  if (aHorizontal === bHorizontal) return false;
  const h = aHorizontal ? a : b;
  const v = aHorizontal ? b : a;
  const hMinX = Math.min(h.x1, h.x2);
  const hMaxX = Math.max(h.x1, h.x2);
  const vMinY = Math.min(v.y1, v.y2);
  const vMaxY = Math.max(v.y1, v.y2);
  const eps = 1e-3;
  return (
    v.x1 > hMinX + eps &&
    v.x1 < hMaxX - eps &&
    h.y1 > vMinY + eps &&
    h.y1 < vMaxY - eps
  );
}

describe("Model Autopilot chart synchronization", () => {
  const readmeMarkdown = readFileSync(
    path.join(REPO_ROOT, "README.md"),
    "utf8",
  );
  const localInferenceMarkdown = readFileSync(
    path.join(REPO_ROOT, "docs/local-inference.md"),
    "utf8",
  );
  const svgSource = readFileSync(
    path.join(REPO_ROOT, "assets/feature-model-autopilot.svg"),
    "utf8",
  );
  const webpBytes = readFileSync(
    path.join(REPO_ROOT, "assets/feature-model-autopilot.webp"),
  );

  it("keeps assets/feature-model-autopilot.svg in sync with the generated public-tiers tables", () => {
    const model = buildModelAutopilotChartModel(
      readmeMarkdown,
      localInferenceMarkdown,
    );
    const expectedSvg = renderModelAutopilotSvg(model);
    expect(
      svgSource,
      "assets/feature-model-autopilot.svg drifted from README.md / docs/local-inference.md. Run: node scripts/generate-model-autopilot-chart.mjs --write --sync-alt",
    ).toBe(expectedSvg);
  });

  it("renders every README public-tiers row accurately without overlapping markers or cards", () => {
    const readmeTiers = parseReadmePublicTiers(readmeMarkdown);
    const model = buildModelAutopilotChartModel(
      readmeMarkdown,
      localInferenceMarkdown,
    );
    const dom = new JSDOM(svgSource, { contentType: "image/svg+xml" });
    const doc = dom.window.document;
    const svgEl = doc.querySelector("svg");

    expect(svgEl?.getAttribute("width")).toBe(String(CHART_WIDTH));
    expect(svgEl?.getAttribute("height")).toBe(String(CHART_HEIGHT));
    expect(doc.querySelectorAll("script").length).toBe(0);
    expect(svgSource).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);

    const cardGroups = [...doc.querySelectorAll("[data-tier-slot]")];
    expect(cardGroups.length).toBe(readmeTiers.length);

    const seenHardware = new Set<string>();
    const cardBounds: Array<{ left: number; right: number }> = [];
    for (const group of cardGroups) {
      const hardware = group.getAttribute("data-tier-hardware") ?? "";
      const score = Number(group.getAttribute("data-tier-score"));
      const scoreX = Number(group.getAttribute("data-tier-score-x"));
      seenHardware.add(hardware);
      expect(scoreX).toBeCloseTo(scoreToX(score), 1);

      const frame = group.querySelector("rect");
      const left = Number(frame?.getAttribute("x"));
      const width = Number(frame?.getAttribute("width"));
      expect(left).toBeGreaterThanOrEqual(84);
      expect(left + width).toBeLessThanOrEqual(1908);
      cardBounds.push({ left, right: left + width });
    }

    for (const row of readmeTiers) {
      expect(seenHardware.has(row.hardware)).toBe(true);
    }

    for (let i = 1; i < cardBounds.length; i += 1) {
      expect(cardBounds[i].left).toBeGreaterThan(cardBounds[i - 1].right);
    }

    const markers = [...doc.querySelectorAll("[data-marker-score]")].map(
      (circle) => ({
        cx: Number(circle.getAttribute("cx")),
        cy: Number(circle.getAttribute("cy")),
        r: Number(circle.getAttribute("r")),
      }),
    );
    for (let i = 0; i < markers.length; i += 1) {
      for (let j = i + 1; j < markers.length; j += 1) {
        const dist = Math.hypot(
          markers[i].cx - markers[j].cx,
          markers[i].cy - markers[j].cy,
        );
        // Keep markers clear of each other including their dark halo strokes.
        expect(dist).toBeGreaterThan(markers[i].r + markers[j].r + 4.4);
      }
    }

    for (const cloud of CLOUD_REFERENCES) {
      expect(svgSource).toContain(cloud.name);
      expect(svgSource).toContain(cloud.score.toFixed(1));
    }
    for (const zone of SCORE_ZONES) {
      expect(svgSource).toContain(zone.label);
    }
    if (model.footnotes.hasEstimated) {
      expect(svgSource).toContain("Estimated.");
    }
    if (model.footnotes.hasAlternative) {
      expect(svgSource).toContain("Measured alternative");
    }
  });

  it("keeps README.md alt text synchronized with every tier, platform, score, and footnote", () => {
    const model = buildModelAutopilotChartModel(
      readmeMarkdown,
      localInferenceMarkdown,
    );
    const actualAlt = extractReadmeAutopilotAltText(readmeMarkdown);
    const expectedAlt = buildModelAutopilotAltText(model);

    expect(
      actualAlt,
      "README.md Model Autopilot image alt text drifted. Run: node scripts/generate-model-autopilot-chart.mjs --write --sync-alt",
    ).toBe(expectedAlt);

    for (const tier of model.tiers) {
      expect(actualAlt).toContain(tier.altLabel);
      expect(actualAlt).toContain(tier.modelDisplay);
      expect(actualAlt).toContain(tier.scoreText);
    }
    if (model.footnotes.hasEstimated) {
      expect(actualAlt).toContain("* Estimated");
    }
    if (model.footnotes.hasAlternative) {
      expect(actualAlt).toContain("\u2020 Measured alternative");
    }
  });

  it("keeps assets/feature-model-autopilot.webp at 1992x1484 and stamped with the exact SVG SHA-256", () => {
    const model = buildModelAutopilotChartModel(
      readmeMarkdown,
      localInferenceMarkdown,
    );
    const expectedSvgSha256 = computeSvgSha256(renderModelAutopilotSvg(model));
    expect(readWebpDimensions(webpBytes)).toEqual({
      width: CHART_WIDTH,
      height: CHART_HEIGHT,
    });
    expect(
      readWebpSvgSha256(webpBytes),
      "assets/feature-model-autopilot.webp is stale or missing SVG SHA-256 XMP metadata. Run: node scripts/generate-model-autopilot-chart.mjs --write --sync-alt",
    ).toBe(expectedSvgSha256);
  });
});

describe("Model Autopilot chart layout and helpers", () => {
  it("routes connectors without crossings for both clustered scores and 3-way ties", () => {
    const fixtures = [
      // Tightly clustered distinct scores plus a 2-way tie.
      [
        { rawHardware: "Mac 16 GB", score: 31.5, accent: "#8ea5ef" },
        { rawHardware: "Mac 24 GB", score: 53.4, accent: "#8ea5ef" },
        {
          rawHardware: "Linux NVIDIA 8 GB + 32 GB",
          score: 53.9,
          accent: "#67c08f",
        },
        {
          rawHardware: "Linux NVIDIA 12 GB + 32 GB",
          score: 53.9,
          accent: "#67c08f",
        },
        { rawHardware: "Mac 32 GB", score: 54.2, accent: "#8ea5ef" },
        {
          rawHardware: "Linux NVIDIA 24 GB + 64 GB",
          score: 58.8,
          accent: "#e3a84d",
        },
      ],
      // Reordered tiers with a mixed-color 3-way tie.
      [
        { rawHardware: "Mac 16 GB", score: 31.5, accent: "#8ea5ef" },
        { rawHardware: "Mac 24 GB", score: 51.1, accent: "#8ea5ef" },
        {
          rawHardware: "Linux NVIDIA 24 GB + 64 GB",
          score: 52.1,
          accent: "#e3a84d",
        },
        { rawHardware: "Mac 32 GB", score: 53.1, accent: "#8ea5ef" },
        {
          rawHardware: "Linux NVIDIA 8 GB + 32 GB",
          score: 53.1,
          accent: "#67c08f",
        },
        {
          rawHardware: "Linux NVIDIA 12 GB + 32 GB",
          score: 53.1,
          accent: "#67c08f",
        },
      ],
    ];

    for (const fixture of fixtures) {
      const tiers = fixture.map((item, slotIndex) => ({
        ...item,
        slotIndex,
        scoreX: Number(scoreToX(item.score).toFixed(1)),
      }));
      const layout = computeTierLayout(tiers);
      const allSegments = layout.traces.map(traceSegments);

      for (let i = 0; i < allSegments.length; i += 1) {
        for (let j = i + 1; j < allSegments.length; j += 1) {
          for (const segA of allSegments[i]) {
            for (const segB of allSegments[j]) {
              expect(segmentsCrossStrictly(segA, segB)).toBe(false);
            }
          }
        }
      }
    }
  });

  it("preserves marker halo clearance and trace separation on 0.1-point gaps next to a mixed-color tie", () => {
    const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const localInference = readFileSync(
      path.join(REPO_ROOT, "docs/local-inference.md"),
      "utf8",
    );
    const baseModel = buildModelAutopilotChartModel(readme, localInference);
    // Construct a 0.1-point gap (53.4 vs 53.5) adjacent to a mixed-color tie (Mac + Linux at 53.5).
    const scoreOverrides: Record<string, number> = {
      "Mac 16 GB": 31.5,
      "Mac 24 GB": 53.4,
      "Mac 32 GB": 53.5,
      "Linux NVIDIA 8 GB + 32 GB": 53.5,
      "Linux NVIDIA 12 GB + 32 GB": 55.2,
      "Linux NVIDIA 24 GB + 64 GB": 58.8,
    };
    const tiers = baseModel.tiers
      .map((tier, originalIndex) => {
        const score = scoreOverrides[tier.rawHardware];
        return {
          ...tier,
          originalIndex,
          score,
          scoreText: score.toFixed(1),
          scoreDisplay: tier.isEstimated
            ? `${score.toFixed(1)}*`
            : score.toFixed(1),
          scoreX: Number(scoreToX(score).toFixed(1)),
        };
      })
      .sort((a, b) => a.score - b.score || a.originalIndex - b.originalIndex)
      .map((tier, slotIndex) => ({ ...tier, slotIndex }));

    const svg = renderModelAutopilotSvg({ ...baseModel, tiers });
    const dom = new JSDOM(svg, { contentType: "image/svg+xml" });
    const markers = [
      ...dom.window.document.querySelectorAll("[data-marker-score]"),
    ].map((circle) => ({
      score: Number(circle.getAttribute("data-marker-score")),
      cx: Number(circle.getAttribute("cx")),
      cy: Number(circle.getAttribute("cy")),
      r: Number(circle.getAttribute("r")),
    }));

    expect(markers.some((marker) => marker.r === 7.2)).toBe(true);
    for (let i = 0; i < markers.length; i += 1) {
      // Top outer halo edge must stay below the zone label baseline.
      expect(markers[i].cy - markers[i].r - 1.1).toBeGreaterThan(
        SCORE_SCALE.barTop + 29,
      );
      for (let j = i + 1; j < markers.length; j += 1) {
        const dist = Math.hypot(
          markers[i].cx - markers[j].cx,
          markers[i].cy - markers[j].cy,
        );
        expect(dist).toBeGreaterThan(markers[i].r + markers[j].r + 4.4);
      }
    }

    const layout = computeTierLayout(tiers);
    const allSegments = layout.traces.map(traceSegments);
    for (let i = 0; i < allSegments.length; i += 1) {
      for (let j = i + 1; j < allSegments.length; j += 1) {
        for (const segA of allSegments[i]) {
          for (const segB of allSegments[j]) {
            expect(segmentsCrossStrictly(segA, segB)).toBe(false);
          }
        }
      }
    }
  });

  it("throws when README.md and docs/local-inference.md disagree on a score", () => {
    const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const driftedLocal = readFileSync(
      path.join(REPO_ROOT, "docs/local-inference.md"),
      "utf8",
    ).replace("| 58.8 ", "| 52.1 ");

    expect(() => buildModelAutopilotChartModel(readme, driftedLocal)).toThrow(
      /Score mismatch/,
    );
  });

  it("fails closed on missing, malformed, or ambiguous dagger footnotes and strips two-token quants", () => {
    const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const local = readFileSync(
      path.join(REPO_ROOT, "docs/local-inference.md"),
      "utf8",
    );

    const withoutFootnote = local.replace(/^\u2020 .+$/m, "");
    expect(() =>
      buildModelAutopilotChartModel(readme, withoutFootnote),
    ).toThrow(/Missing \u2020 alternative footnote/);

    const malformedFootnote = local.replace(
      /^\u2020 .+$/m,
      "\u2020 Linux NVIDIA 24 GB + 64 GB: alternate choice noted.",
    );
    expect(() => parseLocalInferencePublicTiers(malformedFootnote)).toThrow(
      /Malformed \u2020 alternative footnote/,
    );

    const twoTokenQuantFootnote = local.replace(
      "the default recommendation for this machine is Inkling 2 Mini UD-Q4_K_XL.",
      "the default recommendation for this machine is Qwen3.8-Flash-Next GSQ-RCO IQ2_XS.",
    );
    const twoTokenModel = buildModelAutopilotChartModel(
      readme,
      twoTokenQuantFootnote,
    );
    expect(twoTokenModel.footnotes.alternativeDefaultModel).toBe(
      "Qwen3.8-Flash-Next",
    );

    const secondDaggerReadme = readme.replace(
      "<td>Mac 32 GB</td><td>Inkling 2 Mini UD-Q4_K_M</td>",
      "<td>Mac 32 GB</td><td>Inkling 2 Mini UD-Q4_K_M\u2020</td>",
    );
    const secondDaggerLocalAmbiguous = local
      .replace(
        "| Mac 32 GB                  | Inkling 2 Mini      |",
        "| Mac 32 GB                  | Inkling 2 Mini\u2020     |",
      )
      .replace(
        /^(\u2020 .+)$/m,
        "$1\n\u2020 Mac 32 GB: the table shows Inkling 2 Mini UD-Q4_K_M; the default recommendation for this machine is Spark-X2.6-4B Q4_K_M.",
      );
    expect(() =>
      buildModelAutopilotChartModel(
        secondDaggerReadme,
        secondDaggerLocalAmbiguous,
      ),
    ).toThrow(/Ambiguous \u2020 alternative default models/);
  });

  it("replaces only the autopilot image alt text without touching the generated block", () => {
    const sample = [
      '<img src="assets/feature-model-autopilot.webp" width="100%" alt="old alt">',
      "<!-- BEGIN GENERATED: public-tiers tiers -->",
      "<table><tr><td>Mac 16 GB</td></tr></table>",
      "<!-- END GENERATED: public-tiers tiers -->",
    ].join("\n");

    const updated = syncReadmeAutopilotAltText(sample, "new $& alt");
    expect(extractReadmeAutopilotAltText(updated)).toBe("new $& alt");
    expect(updated).toContain("<table><tr><td>Mac 16 GB</td></tr></table>");
  });

  it("stamps and verifies SVG SHA-256 XMP metadata on VP8X and VP8L WebP buffers", () => {
    const digestA = "a".repeat(64);
    const digestB = "b".repeat(64);

    const unstampedVp8x = buildMinimalVp8xWebp(CHART_WIDTH, CHART_HEIGHT);
    expect(readWebpSvgSha256(unstampedVp8x)).toBeNull();

    const stamped = stampWebpSvgSha256(unstampedVp8x, digestA);
    expect(stamped.readUInt32LE(4)).toBe(stamped.length - 8);
    expect(stamped[20] & 0x04).toBe(0x04);
    expect(stamped[20] & 0x10).toBe(0x10);
    expect(readWebpDimensions(stamped)).toEqual({
      width: CHART_WIDTH,
      height: CHART_HEIGHT,
    });
    expect(readWebpSvgSha256(stamped)).toBe(digestA);

    const restamped = stampWebpSvgSha256(stamped, digestB);
    expect(restamped.length).toBe(stamped.length);
    expect(readWebpSvgSha256(restamped)).toBe(digestB);

    const unstampedVp8l = buildMinimalVp8lWebp(CHART_WIDTH, CHART_HEIGHT);
    expect(readWebpSvgSha256(unstampedVp8l)).toBeNull();
    const upgraded = stampWebpSvgSha256(unstampedVp8l, digestA);
    expect(upgraded.toString("ascii", 12, 16)).toBe("VP8X");
    expect(upgraded.readUInt32LE(4)).toBe(upgraded.length - 8);
    expect(readWebpDimensions(upgraded)).toEqual({
      width: CHART_WIDTH,
      height: CHART_HEIGHT,
    });
    expect(readWebpSvgSha256(upgraded)).toBe(digestA);
  });

  it("rejects --svg-only, detects stale unstamped WebPs in --check, and leaves repo files intact if raster tools are missing", () => {
    const workRoot = mkdtempSync(path.join(tmpdir(), "linger-chart-cli-test-"));
    try {
      mkdirSync(path.join(workRoot, "docs"), { recursive: true });
      mkdirSync(path.join(workRoot, "assets"), { recursive: true });
      const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
      const local = readFileSync(
        path.join(REPO_ROOT, "docs/local-inference.md"),
        "utf8",
      );
      const model = buildModelAutopilotChartModel(readme, local);
      const expectedSvg = renderModelAutopilotSvg(model);
      const syncedReadme = syncReadmeAutopilotAltText(
        readme,
        buildModelAutopilotAltText(model),
      );
      const staleWebp = buildMinimalVp8xWebp(CHART_WIDTH, CHART_HEIGHT);

      writeFileSync(path.join(workRoot, "README.md"), syncedReadme, "utf8");
      writeFileSync(
        path.join(workRoot, "docs/local-inference.md"),
        local,
        "utf8",
      );
      writeFileSync(
        path.join(workRoot, "assets/feature-model-autopilot.svg"),
        expectedSvg,
        "utf8",
      );
      writeFileSync(
        path.join(workRoot, "assets/feature-model-autopilot.webp"),
        staleWebp,
      );

      // --svg-only must be rejected.
      let svgOnlyStderr = "";
      try {
        execFileSync(
          process.execPath,
          [GENERATOR_SCRIPT, "--write", "--svg-only", "--root", workRoot],
          { stdio: "pipe", encoding: "utf8" },
        );
      } catch (error) {
        svgOnlyStderr = String((error as { stderr?: unknown }).stderr ?? "");
      }
      expect(svgOnlyStderr).toContain("Unknown argument: --svg-only");

      // --check must fail when WebP has 1992x1484 dimensions but lacks the SVG SHA-256 XMP stamp.
      let checkStderr = "";
      try {
        execFileSync(
          process.execPath,
          [GENERATOR_SCRIPT, "--check", "--root", workRoot],
          { stdio: "pipe", encoding: "utf8" },
        );
      } catch (error) {
        checkStderr = String((error as { stderr?: unknown }).stderr ?? "");
      }
      expect(checkStderr).toContain(
        "missing embedded SVG SHA-256 XMP metadata",
      );

      // --check must also fail when WebP has an XMP SHA-256 stamped from a different SVG.
      writeFileSync(
        path.join(workRoot, "assets/feature-model-autopilot.webp"),
        stampWebpSvgSha256(staleWebp, "0".repeat(64)),
      );
      let mismatchStderr = "";
      try {
        execFileSync(
          process.execPath,
          [GENERATOR_SCRIPT, "--check", "--root", workRoot],
          { stdio: "pipe", encoding: "utf8" },
        );
      } catch (error) {
        mismatchStderr = String((error as { stderr?: unknown }).stderr ?? "");
      }
      expect(mismatchStderr).toContain("XMP SHA-256 mismatch");
      writeFileSync(
        path.join(workRoot, "assets/feature-model-autopilot.webp"),
        staleWebp,
      );

      // --write with missing rsvg-convert/cwebp must fail cleanly without touching existing files.
      const sentinelSvg = "<svg>sentinel</svg>";
      const sentinelReadme = syncedReadme.replace(
        'alt="Model Autopilot:',
        'alt="OLD:',
      );
      writeFileSync(
        path.join(workRoot, "assets/feature-model-autopilot.svg"),
        sentinelSvg,
        "utf8",
      );
      writeFileSync(path.join(workRoot, "README.md"), sentinelReadme, "utf8");

      const emptyBinDir = path.join(workRoot, "empty-bin");
      mkdirSync(emptyBinDir, { recursive: true });
      let missingToolStderr = "";
      try {
        execFileSync(
          process.execPath,
          [GENERATOR_SCRIPT, "--write", "--sync-alt", "--root", workRoot],
          {
            stdio: "pipe",
            encoding: "utf8",
            env: { ...process.env, PATH: emptyBinDir },
          },
        );
      } catch (error) {
        missingToolStderr = String(
          (error as { stderr?: unknown }).stderr ?? "",
        );
      }
      expect(missingToolStderr).toContain("rsvg-convert");
      expect(missingToolStderr).toContain("cwebp");
      expect(
        readFileSync(
          path.join(workRoot, "assets/feature-model-autopilot.svg"),
          "utf8",
        ),
      ).toBe(sentinelSvg);
      expect(
        readFileSync(
          path.join(workRoot, "assets/feature-model-autopilot.webp"),
        ),
      ).toEqual(staleWebp);
      expect(readFileSync(path.join(workRoot, "README.md"), "utf8")).toBe(
        sentinelReadme,
      );
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  it("rejects non-WebP buffers when reading WebP dimensions", () => {
    expect(() => readWebpDimensions(Buffer.from("not a webp image"))).toThrow(
      /valid RIFF\/WEBP/,
    );
  });
});
