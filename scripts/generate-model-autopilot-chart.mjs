#!/usr/bin/env node

// Generates assets/feature-model-autopilot.svg and assets/feature-model-autopilot.webp
// directly from the generated public-tiers blocks in README.md and
// docs/local-inference.md, keeping the chart, its editable vector source, and
// README.md's image alt text synchronized.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const CHART_WIDTH = 1992;
export const CHART_HEIGHT = 1484;

export const SCORE_SCALE = Object.freeze({
  min: 25,
  max: 80,
  barLeft: 140,
  barRight: 1852,
  barTop: 930,
  barHeight: 66,
});

const PUBLIC_TIERS_BLOCK_PATTERN =
  /<!-- BEGIN GENERATED: public-tiers tiers[\s\S]*?-->([\s\S]*?)<!-- END GENERATED: public-tiers tiers -->/;

const README_AUTOPILOT_IMG_PATTERN =
  /(<img\s+src="assets\/feature-model-autopilot\.webp"[^>]*\balt=")([^"]*)(")/;

const TRAILING_QUANT_PATTERN =
  /\s+(?:UD-[A-Z0-9_-]+|GSQ-[A-Z0-9_-]+(?:\s+I?Q\d_[A-Z0-9_]+)?|I?Q\d_[A-Z0-9_]+)$/i;

const DAGGER_FOOTNOTE_LINE_PATTERN = /^\u2020.+$/gm;
const DAGGER_FOOTNOTE_DETAIL_PATTERN =
  /^\u2020\s+([^:]+):\s+the table shows\s+[^;]+;\s+the default recommendation for this machine is\s+(.+?)\.?$/;

const WEBP_VP8X_XMP_FLAG = 0x04;
const WEBP_VP8X_ALPHA_FLAG = 0x10;
const XMP_SVG_SHA256_PATTERN = /linger:svgSha256="([0-9a-f]{64})"/;

const FONT_SANS =
  "'Lato', 'Liberation Sans', 'Helvetica Neue', Arial, sans-serif";
const FONT_MONO = "'JetBrains Mono', 'Liberation Mono', monospace";

const COLORS = Object.freeze({
  outerCard: "#2f3d62",
  sectionBg: "#1a2749",
  innerCardBg: "#23315a",
  machineCardBg: "#212f56",
  border: "#3c496b",
  cardBorder: "#34446f",
  divider: "#2c3a60",
  pillBg: "#34405e",
  pillBorder: "#4a5570",
  mixPillBg: "#2f3e67",
  lossPillBg: "#3e3e4a",
  textPrimary: "#f4f6fb",
  textSecondary: "#c4cde2",
  textMuted: "#8d9bbd",
  textSubtle: "#7c89ac",
  accentMac: "#8ea5ef",
  accentNvidiaMid: "#67c08f",
  accentNvidiaTop: "#e3a84d",
  nvidiaGreen: "#76b900",
  cloudTick: "#667396",
});

export const SCORE_ZONES = Object.freeze([
  { label: "Everyday helper", min: 25, max: 35, fill: "#293555" },
  { label: "Capable assistant", min: 35, max: 50, fill: "#31406a" },
  { label: "Frontier class", min: 50, max: 60, fill: "#2b4958" },
  { label: "Cutting edge", min: 60, max: 80, fill: "#46434a" },
]);

export const CLOUD_REFERENCES = Object.freeze([
  {
    name: "Gemini 2.5 Pro",
    score: 34.9,
    row: 0,
    anchor: "end",
    labelOffsetX: 34,
  },
  {
    name: "Claude Sonnet 4.6",
    score: 53.6,
    row: 0,
    anchor: "end",
    labelOffsetX: 6,
  },
  {
    name: "Claude Opus 4.6",
    score: 58.7,
    row: 1,
    anchor: "middle",
    labelOffsetX: 0,
  },
  {
    name: "GPT-5.5",
    score: 62.7,
    row: 0,
    anchor: "start",
    labelOffsetX: -12,
  },
]);

const SCORE_MIX_PARTS = Object.freeze([
  { pct: "38%", label: "coding", width: 162 },
  { pct: "19%", label: "research", width: 184 },
  { pct: "19%", label: "professional work", width: 274 },
  { pct: "14%", label: "knowledge", width: 204 },
  { pct: "10%", label: "human preference", width: 280 },
]);

export function scoreToX(score) {
  const ratio = (score - SCORE_SCALE.min) / (SCORE_SCALE.max - SCORE_SCALE.min);
  return (
    SCORE_SCALE.barLeft + ratio * (SCORE_SCALE.barRight - SCORE_SCALE.barLeft)
  );
}

function roundCoord(value) {
  return Number(value.toFixed(1));
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stripTags(html) {
  return html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&dagger;", "\u2020")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .trim();
}

function extractGeneratedBlock(markdown, fileLabel) {
  const match = PUBLIC_TIERS_BLOCK_PATTERN.exec(markdown);
  if (!match?.[1]) {
    throw new Error(`Missing generated public-tiers block in ${fileLabel}`);
  }
  return match[1];
}

function stripQuantSuffix(modelWithQuant) {
  return modelWithQuant
    .replace(/\u2020/g, "")
    .replace(TRAILING_QUANT_PATTERN, "")
    .trim();
}

export function parseReadmePublicTiers(readmeMarkdown) {
  const block = extractGeneratedBlock(readmeMarkdown, "README.md");
  const rows = [];
  const rowPattern = /<tr>([\s\S]*?)<\/tr>/g;
  for (const rowMatch of block.matchAll(rowPattern)) {
    const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(
      (cell) => stripTags(cell[1]),
    );
    if (cells.length === 0) continue;
    if (cells.length !== 5) {
      throw new Error(
        `Unexpected column count (${cells.length}) in README.md public-tiers table`,
      );
    }
    const [hardware, recommendedModel, , scoreText] = cells;
    const score = Number.parseFloat(scoreText);
    if (!Number.isFinite(score)) {
      throw new Error(
        `Non-numeric SimplexAI score "${scoreText}" for ${hardware} in README.md`,
      );
    }
    rows.push({
      hardware,
      recommendedModel,
      score,
      scoreText,
      isNonDefaultAlternative: recommendedModel.includes("\u2020"),
    });
  }
  if (rows.length === 0) {
    throw new Error("No tier rows found in README.md public-tiers table");
  }
  return rows;
}

export function parseLocalInferencePublicTiers(localInferenceMarkdown) {
  const block = extractGeneratedBlock(
    localInferenceMarkdown,
    "docs/local-inference.md",
  );
  const rows = [];
  for (const line of block.split("\n")) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length !== 7) continue;
    if (cells[0] === "Machine" || /^-+$/.test(cells[0])) continue;
    const [hardware, model, , , , scoreCell] = cells;
    const scoreMatch = /~?(\d+(?:\.\d+)?)/.exec(scoreCell);
    if (!scoreMatch) {
      throw new Error(
        `Unable to parse SimplexAI score "${scoreCell}" for ${hardware} in docs/local-inference.md`,
      );
    }
    rows.push({
      hardware,
      modelName: model.replace(/\u2020/g, "").trim(),
      score: Number.parseFloat(scoreMatch[1]),
      isEstimated: /\(est\.\)/i.test(scoreCell) || scoreCell.startsWith("~"),
      isNonDefaultAlternative: model.includes("\u2020"),
    });
  }
  if (rows.length === 0) {
    throw new Error(
      "No tier rows found in docs/local-inference.md public-tiers table",
    );
  }

  const alternativeDefaultsByHardware = new Map();
  for (const lineMatch of block.matchAll(DAGGER_FOOTNOTE_LINE_PATTERN)) {
    const line = lineMatch[0].trim();
    const detailMatch = DAGGER_FOOTNOTE_DETAIL_PATTERN.exec(line);
    if (!detailMatch) {
      throw new Error(
        `Malformed \u2020 alternative footnote in docs/local-inference.md: "${line}"`,
      );
    }
    const hardware = detailMatch[1].trim();
    const defaultModel = stripQuantSuffix(detailMatch[2].trim());
    if (!defaultModel) {
      throw new Error(
        `Empty default model in \u2020 alternative footnote for "${hardware}" in docs/local-inference.md`,
      );
    }
    if (alternativeDefaultsByHardware.has(hardware)) {
      throw new Error(
        `Duplicate \u2020 alternative footnote for "${hardware}" in docs/local-inference.md`,
      );
    }
    alternativeDefaultsByHardware.set(hardware, defaultModel);
  }

  return { rows, alternativeDefaultsByHardware };
}

function formatHardwareDisplay(rawHardware) {
  const linuxNvidia = /^Linux NVIDIA (\d+)\s*GB\s*\+\s*(\d+)\s*GB$/i.exec(
    rawHardware,
  );
  if (linuxNvidia) {
    const vram = linuxNvidia[1];
    const ram = linuxNvidia[2];
    return {
      platform: "nvidia",
      primaryLabel: `Linux RTX ${vram} GB`,
      subLabel: `(+${ram} GB) host RAM`,
      fullLabel: `Linux RTX ${vram} GB (+${ram} GB)`,
      altLabel: `Linux RTX ${vram} GB (+${ram} GB host RAM)`,
      vramGb: Number(vram),
      hostRamGb: Number(ram),
    };
  }
  const mac = /^Mac (\d+)\s*GB$/i.exec(rawHardware);
  if (mac) {
    const mem = mac[1];
    return {
      platform: "mac",
      primaryLabel: `Mac ${mem} GB`,
      subLabel: "Unified memory",
      fullLabel: `Mac ${mem} GB`,
      altLabel: `Mac ${mem} GB`,
      vramGb: Number(mem),
      hostRamGb: null,
    };
  }
  return {
    platform: rawHardware.toLowerCase().includes("mac") ? "mac" : "nvidia",
    primaryLabel: rawHardware,
    subLabel: "",
    fullLabel: rawHardware,
    altLabel: rawHardware,
    vramGb: 0,
    hostRamGb: null,
  };
}

function resolvePublisherBrand(modelName) {
  const lower = modelName.toLowerCase();
  if (lower.startsWith("spark-")) return "spark";
  if (lower.startsWith("inkling")) return "thinkingmachines";
  if (lower.startsWith("qwen")) return "qwen";
  return "default";
}

function resolveTierAccent(tier, maxNvidiaVram) {
  if (tier.platform === "mac") return COLORS.accentMac;
  if (tier.isNonDefaultAlternative || tier.vramGb >= maxNvidiaVram) {
    return COLORS.accentNvidiaTop;
  }
  return COLORS.accentNvidiaMid;
}

export function buildModelAutopilotChartModel(
  readmeMarkdown,
  localInferenceMarkdown,
) {
  const readmeRows = parseReadmePublicTiers(readmeMarkdown);
  const localData = parseLocalInferencePublicTiers(localInferenceMarkdown);
  const localByHardware = new Map(
    localData.rows.map((row) => [row.hardware, row]),
  );

  const merged = readmeRows.map((row, originalIndex) => {
    const localRow = localByHardware.get(row.hardware);
    if (!localRow) {
      throw new Error(
        `Hardware tier "${row.hardware}" exists in README.md but not in docs/local-inference.md`,
      );
    }
    if (Math.abs(localRow.score - row.score) > 0.001) {
      throw new Error(
        `Score mismatch for "${row.hardware}": README.md has ${row.score} vs docs/local-inference.md ${localRow.score}`,
      );
    }
    if (!row.recommendedModel.startsWith(localRow.modelName)) {
      throw new Error(
        `Model mismatch for "${row.hardware}": README.md has "${row.recommendedModel}" vs docs/local-inference.md "${localRow.modelName}"`,
      );
    }
    const hw = formatHardwareDisplay(row.hardware);
    const modelName = localRow.modelName;
    const isNonDefaultAlternative =
      row.isNonDefaultAlternative || localRow.isNonDefaultAlternative;
    const isEstimated = localRow.isEstimated;
    return {
      originalIndex,
      rawHardware: row.hardware,
      ...hw,
      modelName,
      modelDisplay: isNonDefaultAlternative ? `${modelName}\u2020` : modelName,
      publisher: resolvePublisherBrand(modelName),
      score: row.score,
      scoreText: row.scoreText,
      scoreDisplay: isEstimated ? `${row.scoreText}*` : row.scoreText,
      isEstimated,
      isNonDefaultAlternative,
      scoreX: roundCoord(scoreToX(row.score)),
    };
  });

  if (localData.rows.length !== readmeRows.length) {
    throw new Error(
      `Tier count mismatch: README.md has ${readmeRows.length} rows vs docs/local-inference.md ${localData.rows.length}`,
    );
  }

  const maxNvidiaVram = merged
    .filter((item) => item.platform === "nvidia")
    .reduce((max, item) => Math.max(max, item.vramGb), 0);

  // Sort ascending by score (breaking ties deterministically by table order)
  // so monotone connector routing never crosses even after future score updates.
  const sorted = [...merged]
    .sort((a, b) => a.score - b.score || a.originalIndex - b.originalIndex)
    .map((item, slotIndex) => ({
      ...item,
      slotIndex,
      accent: resolveTierAccent(item, maxNvidiaVram),
    }));

  const hostRamSizes = [
    ...new Set(
      sorted
        .filter((item) => item.platform === "nvidia" && item.hostRamGb)
        .map((item) => item.hostRamGb),
    ),
  ].sort((a, b) => a - b);

  const alternativeTiers = sorted.filter(
    (item) => item.isNonDefaultAlternative,
  );
  let alternativeDefaultModel = null;
  if (alternativeTiers.length > 0) {
    const resolvedDefaults = new Set();
    for (const tier of alternativeTiers) {
      const mappedDefault = localData.alternativeDefaultsByHardware.get(
        tier.rawHardware,
      );
      if (!mappedDefault) {
        throw new Error(
          `Missing \u2020 alternative footnote for "${tier.rawHardware}" in docs/local-inference.md`,
        );
      }
      resolvedDefaults.add(mappedDefault);
    }
    if (
      localData.alternativeDefaultsByHardware.size !== alternativeTiers.length
    ) {
      throw new Error(
        "docs/local-inference.md contains a \u2020 footnote that does not match an alternative tier row",
      );
    }
    if (resolvedDefaults.size !== 1) {
      throw new Error(
        `Ambiguous \u2020 alternative default models in docs/local-inference.md (${[...resolvedDefaults].join(", ")})`,
      );
    }
    alternativeDefaultModel = [...resolvedDefaults][0];
  } else if (localData.alternativeDefaultsByHardware.size > 0) {
    throw new Error(
      "docs/local-inference.md contains a \u2020 footnote but no tier row is marked with \u2020",
    );
  }

  const footnotes = {
    hasEstimated: sorted.some((item) => item.isEstimated),
    hasAlternative: alternativeTiers.length > 0,
    alternativeDefaultModel,
    hostRamSizes,
  };

  return {
    tiers: sorted,
    cloudReferences: CLOUD_REFERENCES,
    zones: SCORE_ZONES,
    footnotes,
  };
}

export function computeTierLayout(tiers) {
  const count = tiers.length;
  const cardAreaLeft = 127;
  const cardAreaRight = 1865;
  const cardGap = 14;
  const cardWidth = roundCoord(
    (cardAreaRight - cardAreaLeft - cardGap * (count - 1)) / count,
  );
  const cardTop = 1124;
  const cardHeight = 124;

  const cards = tiers.map((tier, index) => {
    const x = roundCoord(cardAreaLeft + index * (cardWidth + cardGap));
    const centerX = roundCoord(x + cardWidth / 2);
    return {
      ...tier,
      cardX: x,
      cardY: cardTop,
      cardWidth,
      cardHeight,
      targetX: centerX,
    };
  });

  // Group tiers that share an exact score so tied scores share one marker on
  // the bar and branch cleanly underneath it.
  const markerGroups = [];
  for (const card of cards) {
    const last = markerGroups.at(-1);
    if (last && Math.abs(last.score - card.score) < 0.001) {
      last.members.push(card);
    } else {
      markerGroups.push({
        score: card.score,
        scoreX: card.scoreX,
        members: [card],
      });
    }
  }

  // Place markers along the bar bottom; if adjacent distinct scores sit closer
  // than 22px, alternate the second marker upward inside the lower edge of the
  // bar by 20px so circles and halos never collide even on 0.1-point gaps next
  // to a mixed-color tie while keeping exact x.
  const barBottomY = SCORE_SCALE.barTop + SCORE_SCALE.barHeight;
  const MIN_SAME_ROW_GAP = 22;
  const RAISED_MARKER_OFFSET = 20;
  let prevRaised = false;
  for (let i = 0; i < markerGroups.length; i += 1) {
    const group = markerGroups[i];
    const prev = i > 0 ? markerGroups[i - 1] : null;
    const closeToPrev = prev && group.scoreX - prev.scoreX < MIN_SAME_ROW_GAP;
    const raised = Boolean(closeToPrev && !prevRaised);
    group.markerY = raised ? barBottomY - RAISED_MARKER_OFFSET : barBottomY;
    prevRaised = raised;
  }

  const markerYByScore = new Map(
    markerGroups.map((group) => [group.score, group.markerY]),
  );

  // Assign orthogonal horizontal rail levels with zero crossings:
  // - Left-going traces (targetX < scoreX) iterate left-to-right;
  // - Right-going traces (targetX > scoreX) iterate right-to-left.
  // Disjoint horizontal intervals reuse level 0 to keep routing compact.
  const CORNER_PAD = 18;
  const RAIL_BASE_Y = 1044;
  const RAIL_STEP_Y = 23;

  const leftIndices = [];
  const rightIndices = [];
  const straightIndices = [];
  for (let i = 0; i < cards.length; i += 1) {
    const dx = cards[i].targetX - cards[i].scoreX;
    if (dx < -4) leftIndices.push(i);
    else if (dx > 4) rightIndices.push(i);
    else straightIndices.push(i);
  }

  const railLevels = new Array(cards.length).fill(0);

  function assignDirectionLevels(orderedIndices) {
    const placed = [];
    for (const idx of orderedIndices) {
      const a = Math.min(cards[idx].scoreX, cards[idx].targetX) - CORNER_PAD;
      const b = Math.max(cards[idx].scoreX, cards[idx].targetX) + CORNER_PAD;
      let level = 0;
      for (const item of placed) {
        if (a < item.b && b > item.a) {
          level = Math.max(level, item.level + 1);
        }
      }
      railLevels[idx] = level;
      placed.push({ a, b, level });
    }
  }

  assignDirectionLevels(leftIndices);
  assignDirectionLevels([...rightIndices].reverse());

  const maxLevel = Math.max(0, ...railLevels);
  const availableRailSpace = cardTop - 26 - RAIL_BASE_Y;
  const railStep =
    maxLevel > 0
      ? Math.min(RAIL_STEP_Y, Math.floor(availableRailSpace / maxLevel))
      : RAIL_STEP_Y;

  for (const idx of straightIndices) {
    railLevels[idx] = 0;
  }

  const traces = cards.map((card, idx) => {
    const startX = card.scoreX;
    const startY = markerYByScore.get(card.score) ?? barBottomY;
    const endX = card.targetX;
    const endY = cardTop;
    const railY = roundCoord(RAIL_BASE_Y + railLevels[idx] * railStep);
    return {
      ...card,
      startX,
      startY,
      endX,
      endY,
      railY,
      pathD: buildRoundedOrthogonalPath(startX, startY, endX, endY, railY),
    };
  });

  return { cards, markerGroups, traces };
}

function buildRoundedOrthogonalPath(x1, y1, x2, y2, railY) {
  const dx = x2 - x1;
  if (Math.abs(dx) <= 4) {
    return `M ${roundCoord(x1)} ${roundCoord(y1)} L ${roundCoord(x2)} ${roundCoord(y2)}`;
  }
  const dir = Math.sign(dx);
  const r = Math.min(
    12,
    Math.abs(dx) / 2,
    Math.max(4, (railY - y1) / 2),
    Math.max(4, (y2 - railY) / 2),
  );
  const p1y = roundCoord(railY - r);
  const p2x = roundCoord(x1 + dir * r);
  const p3x = roundCoord(x2 - dir * r);
  const p4y = roundCoord(railY + r);
  return [
    `M ${roundCoord(x1)} ${roundCoord(y1)}`,
    `L ${roundCoord(x1)} ${p1y}`,
    `Q ${roundCoord(x1)} ${roundCoord(railY)} ${p2x} ${roundCoord(railY)}`,
    `L ${p3x} ${roundCoord(railY)}`,
    `Q ${roundCoord(x2)} ${roundCoord(railY)} ${roundCoord(x2)} ${p4y}`,
    `L ${roundCoord(x2)} ${roundCoord(y2)}`,
  ].join(" ");
}

function renderSymbolDefs() {
  return `  <defs>
    <filter id="card-shadow" x="-4%" y="-4%" width="108%" height="110%">
      <feDropShadow dx="0" dy="8" stdDeviation="14" flood-color="#070d1f" flood-opacity="0.34" />
    </filter>
    <linearGradient id="spark-grad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#8b6bff" />
      <stop offset="100%" stop-color="#6947ff" />
    </linearGradient>

    <symbol id="icon-flask" viewBox="0 0 24 24">
      <path d="M9.5 3h5M10.5 3v5.4L5.2 17.7A2.2 2.2 0 0 0 7.1 21h9.8a2.2 2.2 0 0 0 1.9-3.3L13.5 8.4V3" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M7.6 15.2h8.8" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.8" stroke-linecap="round" />
    </symbol>

    <symbol id="icon-laptop" viewBox="0 0 24 24">
      <rect x="4" y="5" width="16" height="11" rx="2" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.9" />
      <path d="M2.5 19h19" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.9" stroke-linecap="round" />
    </symbol>

    <symbol id="icon-gauge" viewBox="0 0 24 24">
      <rect x="3" y="3" width="18" height="18" rx="4.5" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.8" />
      <path d="M7.5 15.5a5.5 5.5 0 1 1 9 0" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.8" stroke-linecap="round" />
      <path d="M12 13.2l2.8-2.8" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.8" stroke-linecap="round" />
      <circle cx="12" cy="13.5" r="1.2" fill="${COLORS.textSubtle}" />
    </symbol>

    <symbol id="icon-podium" viewBox="0 0 24 24">
      <path d="M9 12V8.5h6V12M4.5 19.5v-5.5h4.5v5.5M15 19.5v-4h4.5v4M9 19.5V12h6v7.5M3 19.5h18" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M12 3.2l.8 1.6 1.8.3-1.3 1.2.3 1.8L12 7.2l-1.6.9.3-1.8-1.3-1.2 1.8-.3z" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.4" stroke-linejoin="round" />
    </symbol>

    <symbol id="icon-math" viewBox="0 0 24 24">
      <path d="M6.5 4v6M3.5 7h6M14.5 7h6M4.2 15.2l4.6 4.6M8.8 15.2l-4.6 4.6M14.5 16h6M14.5 19.5h6M12 3v18" fill="none" stroke="${COLORS.textSubtle}" stroke-width="1.8" stroke-linecap="round" />
    </symbol>

    <symbol id="icon-apple" viewBox="0 0 24 24">
      <path d="M16.65 12.66c-.03-2.55 2.08-3.78 2.18-3.84-1.19-1.74-3.04-1.97-3.69-2-1.56-.16-3.07.93-3.86.93-.8 0-2.02-.91-3.33-.88-1.71.03-3.3 1-4.18 2.53-1.79 3.1-.46 7.68 1.28 10.19.85 1.23 1.86 2.61 3.19 2.56 1.28-.05 1.77-.83 3.32-.83 1.54 0 1.99.83 3.33.8 1.38-.03 2.25-1.25 3.09-2.48.98-1.42 1.38-2.81 1.4-2.88-.03-.01-2.69-1.03-2.73-4.1zm-2.54-7.55c.71-.86 1.19-2.05 1.06-3.25-1.02.04-2.27.68-3 1.54-.65.75-1.23 1.97-1.08 3.14 1.15.09 2.31-.58 3.02-1.43z" fill="${COLORS.textPrimary}" />
    </symbol>

    <symbol id="icon-nvidia" viewBox="0 0 24 24">
      <path d="M1.8 12.2c2.2-3.9 6-6.2 10.4-6.2 3.3 0 6.2 1.3 8.5 3.6l1.5 1.6-1.6 1.6c-2.3 2.4-5.2 3.8-8.6 3.8-4.3 0-8-2.1-10.2-4.4z" fill="#76b900" fill-opacity="0.18" stroke="${COLORS.nvidiaGreen}" stroke-width="2" stroke-linejoin="round" />
      <path d="M6.1 12.1c1.5-2.1 3.7-3.3 6.2-3.3 2.3 0 4.3 1 5.8 2.8-1.5 1.8-3.5 2.9-5.9 2.9-2.5 0-4.6-1-6.1-2.4z" fill="none" stroke="${COLORS.nvidiaGreen}" stroke-width="1.9" stroke-linejoin="round" />
      <path d="M9.6 12.1c.7-.9 1.6-1.4 2.7-1.4 1.1 0 2 .5 2.7 1.3-.7.8-1.6 1.3-2.7 1.3-1.1 0-2-.4-2.7-1.2z" fill="${COLORS.nvidiaGreen}" />
    </symbol>

    <symbol id="logo-qwen" viewBox="0 0 24 24">
      <path d="M19.713 2.825h-5.907c0-.251-.066-.503-.196-.728L12.819.728A1.46 1.46 0 0 0 11.559 0h-1.58c-.52 0-1 .275-1.26.728l-2.42 4.19a1.45 1.45 0 0 0 0 1.453l.791 1.37c.26.448.74.727 1.26.727h11.36c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-.79-1.37a1.46 1.46 0 0 0-1.26-.728zM.195 9.905l2.951 5.115a1.46 1.46 0 0 0-.531.531l-.791 1.37a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h4.84c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451L5.086 7.083a1.46 1.46 0 0 0-1.26-.728h-1.58c-.52 0-1 .276-1.26.728l-.79 1.37a1.45 1.45 0 0 0 0 1.452m15.888 13.367 2.951-5.115c.217.125.469.196.728.196h1.582c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-2.42-4.191a1.46 1.46 0 0 0-1.259-.728h-1.582c-.52 0-1 .276-1.259.728l-5.678 9.838a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h1.582c.52 0 1-.275 1.26-.728z" fill="#082dff" />
    </symbol>

    <symbol id="logo-qwen-bright" viewBox="0 0 24 24">
      <rect x="0.5" y="0.5" width="23" height="23" rx="5.5" fill="#f4f6fb" />
      <g transform="translate(3 3) scale(0.75)">
        <path d="M19.713 2.825h-5.907c0-.251-.066-.503-.196-.728L12.819.728A1.46 1.46 0 0 0 11.559 0h-1.58c-.52 0-1 .275-1.26.728l-2.42 4.19a1.45 1.45 0 0 0 0 1.453l.791 1.37c.26.448.74.727 1.26.727h11.36c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-.79-1.37a1.46 1.46 0 0 0-1.26-.728zM.195 9.905l2.951 5.115a1.46 1.46 0 0 0-.531.531l-.791 1.37a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h4.84c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451L5.086 7.083a1.46 1.46 0 0 0-1.26-.728h-1.58c-.52 0-1 .276-1.26.728l-.79 1.37a1.45 1.45 0 0 0 0 1.452m15.888 13.367 2.951-5.115c.217.125.469.196.728.196h1.582c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-2.42-4.191a1.46 1.46 0 0 0-1.259-.728h-1.582c-.52 0-1 .276-1.259.728l-5.678 9.838a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h1.582c.52 0 1-.275 1.26-.728z" fill="#082dff" />
      </g>
    </symbol>

    <symbol id="logo-deepseek" viewBox="0 0 24 24">
      <path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" fill="#4D6BFE" />
    </symbol>

    <symbol id="logo-diamond" viewBox="0 0 24 24">
      <path d="M12 2.5L20 15.8L12 21.5L4 15.8L12 2.5Z" fill="#111827" />
      <path d="M12 7.2L15.6 14.5L12 17.2L8.4 14.5L12 7.2Z" fill="#ffffff" />
      <path d="M12 11.1L13.7 14.2L12 15.5L10.3 14.2Z" fill="#111827" />
    </symbol>

    <symbol id="logo-glm" viewBox="0 0 24 24">
      <path d="M11.991 23.503a.24.24 0 00-.244.248.24.24 0 00.244.249.24.24 0 00.245-.249.24.24 0 00-.22-.247l-.025-.001zM9.671 5.365a1.697 1.697 0 011.099 2.132l-.071.172-.016.04-.018.054c-.07.16-.104.32-.104.498-.035.71.47 1.279 1.186 1.314h.366c1.309.053 2.338 1.173 2.286 2.523-.052 1.332-1.152 2.38-2.478 2.327h-.174c-.715.018-1.274.64-1.239 1.368 0 .124.018.23.053.337.209.373.54.658.96.8.75.23 1.517-.125 1.9-.782l.018-.035c.402-.64 1.17-.96 1.92-.711.854.284 1.378 1.226 1.099 2.167a1.661 1.661 0 01-2.077 1.102 1.711 1.711 0 01-.907-.711l-.017-.035c-.2-.323-.463-.58-.851-.711l-.056-.018a1.646 1.646 0 00-1.954.746 1.66 1.66 0 01-1.065.764 1.677 1.677 0 01-1.989-1.279c-.209-.906.332-1.83 1.257-2.043a1.51 1.51 0 01.296-.035h.018c.68-.071 1.151-.622 1.116-1.333a1.307 1.307 0 00-.227-.693 2.515 2.515 0 01-.366-1.403 2.39 2.39 0 01.366-1.208c.14-.195.21-.444.227-.693.018-.71-.506-1.261-1.186-1.332l-.07-.018a1.43 1.43 0 01-.299-.07l-.05-.019a1.7 1.7 0 01-1.047-2.114 1.68 1.68 0 012.094-1.101zm-5.575 10.11c.26-.264.639-.367.994-.27.355.096.633.379.728.74.095.362-.007.748-.267 1.013-.402.41-1.053.41-1.455 0a1.062 1.062 0 010-1.482zm14.845-.294c.359-.09.738.024.992.297.254.274.344.665.237 1.025-.107.36-.396.634-.756.718-.551.128-1.1-.22-1.23-.781a1.05 1.05 0 01.757-1.26zm-.064-4.39c.314.32.49.753.49 1.206 0 .452-.176.886-.49 1.206-.315.32-.74.5-1.185.5-.444 0-.87-.18-1.184-.5a1.727 1.727 0 010-2.412 1.654 1.654 0 012.369 0zm-11.243.163c.364.484.447 1.128.218 1.691a1.665 1.665 0 01-2.188.923c-.855-.36-1.26-1.358-.907-2.228a1.68 1.68 0 011.33-1.038c.593-.08 1.183.169 1.547.652zm11.545-4.221c.368 0 .708.2.892.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.892.524c-.568 0-1.03-.47-1.03-1.048 0-.579.462-1.048 1.03-1.048zm-14.358 0c.368 0 .707.2.891.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.891.524c-.569 0-1.03-.47-1.03-1.048 0-.579.461-1.048 1.03-1.048zm10.031-1.475c.925 0 1.675.764 1.675 1.706s-.75 1.705-1.675 1.705-1.674-.763-1.674-1.705c0-.942.75-1.706 1.674-1.706zm-2.626-.684c.362-.082.653-.356.761-.718a1.062 1.062 0 00-.238-1.028 1.017 1.017 0 00-.996-.294c-.547.14-.881.7-.752 1.257.13.558.675.907 1.225.783zm0 16.876c.359-.087.644-.36.75-.72a1.062 1.062 0 00-.237-1.019 1.018 1.018 0 00-.985-.301 1.037 1.037 0 00-.762.717c-.108.361-.017.754.239 1.028.245.263.606.377.953.305l.043-.01z" fill="#3859FF" />
    </symbol>

    <symbol id="logo-spark" viewBox="0 0 24 24">
      <path d="M12 1.2l3.3 7.3 7.5 3.5-7.5 3.5L12 22.8l-3.3-7.3L1.2 12l7.5-3.5z" fill="url(#spark-grad)" />
      <path d="M5.1 5.1l4.8 1.6-3.2 3.2zM18.9 5.1l-1.6 4.8-3.2-3.2zM18.9 18.9l-4.8-1.6 3.2-3.2zM5.1 18.9l1.6-4.8 3.2 3.2z" fill="#7c5cff" />
      <path d="M12 8.7l1 2.3 2.3 1-2.3 1-1 2.3-1-2.3-2.3-1 2.3-1z" fill="#ffffff" />
    </symbol>

    <symbol id="logo-thinkingmachines" viewBox="0 0 24 24">
      <rect x="0.5" y="0.5" width="23" height="23" rx="5.5" fill="#f4f6fb" />
      <text x="12" y="10.2" text-anchor="middle" font-family="${FONT_MONO}" font-size="4.5" font-weight="800" letter-spacing="0.15" fill="#111827">THINKING</text>
      <text x="12" y="16.7" text-anchor="middle" font-family="${FONT_MONO}" font-size="4.5" font-weight="800" letter-spacing="0.15" fill="#111827">MACHINES</text>
    </symbol>

    <symbol id="logo-default" viewBox="0 0 24 24">
      <path d="M12 3.5L20 8l-8 4.5L4 8z" fill="none" stroke="${COLORS.accentMac}" stroke-width="1.8" stroke-linejoin="round" />
      <path d="M4 12.5L12 17l8-4.5M4 16.5L12 21l8-4.5" fill="none" stroke="${COLORS.accentMac}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </symbol>
  </defs>`;
}

function renderPill(x, y, width, height, text, { mono = false } = {}) {
  const fontFamily = mono ? FONT_MONO : FONT_SANS;
  const fontSize = mono ? 19.5 : 21;
  const fontWeight = mono ? 500 : 600;
  return [
    `    <rect x="${x}" y="${y}" width="${width}" height="${height}" rx="10" fill="${COLORS.pillBg}" stroke="${COLORS.pillBorder}" stroke-width="1.5" />`,
    `    <text x="${roundCoord(x + width / 2)}" y="${roundCoord(y + height / 2 + 7)}" text-anchor="middle" font-family="${fontFamily}" font-size="${fontSize}" font-weight="${fontWeight}" fill="${COLORS.textPrimary}">${escapeXml(text)}</text>`,
  ].join("\n");
}

function renderTopSection() {
  const labBadges = [
    { x: 432, id: "logo-qwen" },
    { x: 486, id: "logo-deepseek" },
    { x: 540, id: "logo-diamond" },
    { x: 594, id: "logo-glm" },
  ];

  const weightPills = [
    { x: 296, w: 94, label: "IQ1_M" },
    { x: 402, w: 120, label: "IQ2_XXS" },
    { x: 534, w: 120, label: "IQ3_XXS" },
    { x: 666, w: 112, label: "Q4_K_M" },
    { x: 790, w: 74, label: "Q8_0" },
  ];

  const contextPills = [
    { x: 296, w: 80, label: "64K" },
    { x: 388, w: 92, label: "128K" },
    { x: 492, w: 92, label: "256K" },
    { x: 596, w: 158, label: "KV q8 / q4" },
  ];

  const steps = [
    {
      num: "1",
      y: 360,
      lead: "Detect",
      lines: ["your GPU, VRAM, RAM and bandwidth"],
    },
    {
      num: "2",
      y: 428,
      lead: "Fit",
      lines: [
        "weights and KV stay in memory, 64K context or more;",
        "MoE experts can wait in RAM",
      ],
    },
    {
      num: "3",
      y: 528,
      lead: "Rank",
      lines: ["smartest first by SimplexAI score, then fastest"],
    },
    {
      num: "4",
      y: 596,
      lead: "Install",
      lines: ["it counts only after it answers a real question"],
    },
  ];

  return `  <!-- Top section: Architecture search and Recommendation -->
  <g id="section-top">
    <rect x="84" y="214" width="1824" height="496" rx="22" fill="${COLORS.sectionBg}" stroke="${COLORS.border}" stroke-width="2" />

    <!-- Left card: Architecture search -->
    <rect x="126" y="250" width="804" height="424" rx="18" fill="${COLORS.innerCardBg}" stroke="${COLORS.border}" stroke-width="2" />
    <use href="#icon-flask" x="162" y="278" width="32" height="32" />
    <text x="208" y="304" font-family="${FONT_SANS}" font-size="29" font-weight="700" fill="${COLORS.textPrimary}">Architecture search<tspan dx="16" font-size="24" font-weight="500" fill="${COLORS.textMuted}">in our lab</tspan></text>

    <text x="162" y="366" font-family="${FONT_SANS}" font-size="22.5" font-weight="500" fill="${COLORS.textMuted}">Models</text>
${renderPill(296, 336, 122, 42, "49 LLMs")}
${labBadges
  .map(
    (badge) =>
      `    <rect x="${badge.x}" y="336" width="42" height="42" rx="10" fill="#ffffff" stroke="${COLORS.pillBorder}" stroke-width="1.5" />\n    <use href="#${badge.id}" x="${badge.x + 7}" y="343" width="28" height="28" />`,
  )
  .join("\n")}

    <text x="162" y="428" font-family="${FONT_SANS}" font-size="22.5" font-weight="500" fill="${COLORS.textMuted}">Engines</text>
${renderPill(296, 398, 134, 42, "llama.cpp")}
${renderPill(442, 398, 142, 42, "PolyStrata")}

    <text x="162" y="490" font-family="${FONT_SANS}" font-size="22.5" font-weight="500" fill="${COLORS.textMuted}">Weights</text>
${weightPills
  .map((pill) =>
    renderPill(pill.x, 460, pill.w, 42, pill.label, { mono: true }),
  )
  .join("\n")}

    <text x="162" y="552" font-family="${FONT_SANS}" font-size="22.5" font-weight="500" fill="${COLORS.textMuted}">Context</text>
${contextPills
  .map((pill) => renderPill(pill.x, 522, pill.w, 42, pill.label))
  .join("\n")}

    <line x1="162" y1="596" x2="894" y2="596" stroke="${COLORS.divider}" stroke-width="2" />
    <use href="#icon-gauge" x="162" y="618" width="26" height="26" />
    <text x="200" y="639" font-family="${FONT_SANS}" font-size="21.5" font-weight="500" fill="${COLORS.textSecondary}">Tested tier by tier: NVIDIA 8\u201396 GB, Mac 16\u2013128 GB</text>

    <!-- Center connector: catalog -->
    <text x="996" y="444" text-anchor="middle" font-family="${FONT_SANS}" font-size="21.5" font-weight="600" fill="${COLORS.textSecondary}">catalog</text>
    <line x1="948" y1="466" x2="1032" y2="466" stroke="${COLORS.textSubtle}" stroke-width="4" stroke-linecap="round" />
    <path d="M 1026 456 L 1044 466 L 1026 476 Z" fill="${COLORS.textSubtle}" />

    <!-- Right card: Recommendation -->
    <rect x="1062" y="250" width="804" height="424" rx="18" fill="${COLORS.innerCardBg}" stroke="${COLORS.border}" stroke-width="2" />
    <use href="#icon-laptop" x="1098" y="278" width="32" height="32" />
    <text x="1144" y="304" font-family="${FONT_SANS}" font-size="29" font-weight="700" fill="${COLORS.textPrimary}">Recommendation<tspan dx="16" font-size="24" font-weight="500" fill="${COLORS.textMuted}">on your computer, at install</tspan></text>

${steps
  .map((step) => {
    const secondLine = step.lines[1]
      ? `\n    <text x="1152" y="${step.y + 36}" font-family="${FONT_SANS}" font-size="22.5" font-weight="500" fill="${COLORS.textSecondary}">${escapeXml(step.lines[1])}</text>`
      : "";
    return [
      `    <circle cx="1114" cy="${step.y - 6}" r="20" fill="${COLORS.mixPillBg}" />`,
      `    <text x="1114" y="${step.y + 2}" text-anchor="middle" font-family="${FONT_SANS}" font-size="21" font-weight="700" fill="${COLORS.accentMac}">${step.num}</text>`,
      `    <text x="1152" y="${step.y + 2}" font-family="${FONT_SANS}" font-size="24" font-weight="700" fill="${COLORS.textPrimary}">${escapeXml(step.lead)}<tspan dx="12" font-size="22.5" font-weight="500" fill="${COLORS.textSecondary}">${escapeXml(step.lines[0])}</tspan></text>${secondLine}`,
    ].join("\n");
  })
  .join("\n")}
  </g>`;
}

function renderCloudMarks(cloudReferences) {
  const barTop = SCORE_SCALE.barTop;
  return cloudReferences
    .map((cloud) => {
      const x = roundCoord(scoreToX(cloud.score));
      const labelY = cloud.row === 1 ? 834 : 884;
      const tickTop = labelY + 14;
      const tickBottom = barTop - 8;
      const textX = roundCoord(x + cloud.labelOffsetX);
      return [
        `    <line x1="${x}" y1="${tickTop}" x2="${x}" y2="${tickBottom}" stroke="${COLORS.cloudTick}" stroke-width="3" stroke-linecap="round" />`,
        `    <text x="${textX}" y="${labelY}" text-anchor="${cloud.anchor}" font-family="${FONT_SANS}" font-size="21.5" font-weight="500" fill="${COLORS.textSecondary}">${escapeXml(cloud.name)} <tspan font-weight="700" fill="${COLORS.textPrimary}">${cloud.score.toFixed(1)}</tspan></text>`,
      ].join("\n");
    })
    .join("\n");
}

function renderScoreZones(zones) {
  const { barTop, barHeight } = SCORE_SCALE;
  const segments = zones.map((zone, index) => {
    const rawLeft = scoreToX(zone.min);
    const rawRight = scoreToX(zone.max);
    const x = roundCoord(index === 0 ? rawLeft : rawLeft + 2);
    const right = roundCoord(
      index === zones.length - 1 ? rawRight : rawRight - 2,
    );
    const width = roundCoord(right - x);
    const centerX = roundCoord(x + width / 2);
    return [
      `    <rect x="${x}" y="${barTop}" width="${width}" height="${barHeight}" rx="10" fill="${zone.fill}" />`,
      `    <text x="${centerX}" y="${barTop + 29}" text-anchor="middle" font-family="${FONT_SANS}" font-size="22.5" font-weight="700" fill="${COLORS.textPrimary}">${escapeXml(zone.label)}</text>`,
    ].join("\n");
  });

  const ticks = [
    { value: 25, anchor: "start" },
    { value: 35, anchor: "middle" },
    { value: 50, anchor: "middle" },
    { value: 60, anchor: "middle" },
    { value: 80, anchor: "end" },
  ].map((tick) => {
    const x = roundCoord(scoreToX(tick.value));
    return `    <text x="${x}" y="${barTop + barHeight + 28}" text-anchor="${tick.anchor}" font-family="${FONT_SANS}" font-size="19.5" font-weight="500" fill="${COLORS.textSubtle}">${tick.value}</text>`;
  });

  return [...segments, ...ticks].join("\n");
}

function renderTierMarkers(markerGroups) {
  return markerGroups
    .map((group) => {
      const uniqueColors = [
        ...new Set(group.members.map((member) => member.accent)),
      ];
      const cx = group.scoreX;
      const cy = group.markerY;
      const primaryColor = uniqueColors[0];
      const dataScores = group.members
        .map((member) => member.rawHardware)
        .join("; ");
      if (uniqueColors.length === 1) {
        return `    <circle cx="${cx}" cy="${cy}" r="6.2" fill="${primaryColor}" stroke="${COLORS.sectionBg}" stroke-width="2.2" data-marker-score="${group.score.toFixed(1)}" data-marker-tiers="${escapeXml(dataScores)}" />`;
      }
      // Mixed-color tie: outer ring shows second color while core shows first.
      return [
        `    <circle cx="${cx}" cy="${cy}" r="7.2" fill="${uniqueColors[1]}" stroke="${COLORS.sectionBg}" stroke-width="2.2" data-marker-score="${group.score.toFixed(1)}" data-marker-tiers="${escapeXml(dataScores)}" />`,
        `    <circle cx="${cx}" cy="${cy}" r="3.8" fill="${primaryColor}" />`,
      ].join("\n");
    })
    .join("\n");
}

function publisherSymbolId(publisher) {
  switch (publisher) {
    case "spark":
      return "logo-spark";
    case "thinkingmachines":
      return "logo-thinkingmachines";
    case "qwen":
      return "logo-qwen-bright";
    default:
      return "logo-default";
  }
}

function scorePillFill(accent) {
  if (accent === COLORS.accentMac) return "#2c3d6d";
  if (accent === COLORS.accentNvidiaMid) return "#22444d";
  return "#473c3c";
}

function renderMachineCards(cards) {
  return cards
    .map((card) => {
      const x = card.cardX;
      const y = card.cardY;
      const w = card.cardWidth;
      const h = card.cardHeight;
      const deviceIcon = card.platform === "mac" ? "icon-apple" : "icon-nvidia";
      const pubIcon = publisherSymbolId(card.publisher);
      const pillWidth = card.scoreDisplay.length >= 5 ? 68 : 60;
      const pillX = roundCoord(x + w - 14 - pillWidth);
      const pillY = roundCoord(y + 15);
      const pillFill = scorePillFill(card.accent);

      return [
        `    <g data-tier-slot="${card.slotIndex}" data-tier-hardware="${escapeXml(card.rawHardware)}" data-tier-label="${escapeXml(card.fullLabel)}" data-tier-model="${escapeXml(card.modelDisplay)}" data-tier-score="${card.score.toFixed(1)}" data-tier-score-x="${card.scoreX}">`,
        `      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${COLORS.machineCardBg}" stroke="${COLORS.cardBorder}" stroke-width="1.5" />`,
        `      <rect x="${roundCoord(x + 12)}" y="${y}" width="${roundCoord(w - 24)}" height="3" rx="1.5" fill="${card.accent}" opacity="0.85" />`,
        `      <circle cx="${card.targetX}" cy="${y}" r="4" fill="${card.accent}" stroke="${COLORS.sectionBg}" stroke-width="1.5" />`,
        `      <use href="#${deviceIcon}" x="${roundCoord(x + 14)}" y="${roundCoord(y + 18)}" width="21" height="21" />`,
        `      <text x="${roundCoord(x + 41)}" y="${roundCoord(y + 36)}" font-family="${FONT_SANS}" font-size="18.5" font-weight="700" fill="${card.accent}">${escapeXml(card.primaryLabel)}</text>`,
        `      <rect x="${pillX}" y="${pillY}" width="${pillWidth}" height="28" rx="7" fill="${pillFill}" />`,
        `      <text x="${roundCoord(pillX + pillWidth / 2)}" y="${roundCoord(pillY + 20)}" text-anchor="middle" font-family="${FONT_SANS}" font-size="18" font-weight="700" fill="${card.accent}">${escapeXml(card.scoreDisplay)}</text>`,
        `      <text x="${roundCoord(x + 41)}" y="${roundCoord(y + 59)}" font-family="${FONT_SANS}" font-size="14.5" font-weight="500" fill="${COLORS.textMuted}">${escapeXml(card.subLabel)}</text>`,
        `      <line x1="${roundCoord(x + 14)}" y1="${roundCoord(y + 74)}" x2="${roundCoord(x + w - 14)}" y2="${roundCoord(y + 74)}" stroke="${COLORS.divider}" stroke-width="1.2" />`,
        `      <use href="#${pubIcon}" x="${roundCoord(x + 14)}" y="${roundCoord(y + 87)}" width="22" height="22" />`,
        `      <text x="${roundCoord(x + 43)}" y="${roundCoord(y + 104)}" font-family="${FONT_SANS}" font-size="17.5" font-weight="600" fill="${COLORS.textPrimary}">${escapeXml(card.modelDisplay)}</text>`,
        `    </g>`,
      ].join("\n");
    })
    .join("\n");
}

function renderFootnotes(footnotes) {
  const parts = [];
  if (footnotes.hasEstimated) {
    parts.push(
      `<tspan fill="${COLORS.textSecondary}" font-weight="700">*</tspan> Estimated.`,
    );
  }
  if (footnotes.hasAlternative) {
    const ramClause =
      footnotes.hostRamSizes.length > 0
        ? ` Linux RTX tiers require ${footnotes.hostRamSizes.join("/")} GB host RAM.`
        : "";
    parts.push(
      `<tspan fill="${COLORS.textSecondary}" font-weight="700">\u2020</tspan> Measured alternative; default is ${escapeXml(footnotes.alternativeDefaultModel)}.${escapeXml(ramClause)}`,
    );
  } else if (footnotes.hostRamSizes.length > 0) {
    parts.push(
      `Linux RTX tiers require ${footnotes.hostRamSizes.join("/")} GB host RAM.`,
    );
  }
  return `    <text x="127" y="1282" font-family="${FONT_SANS}" font-size="16.5" font-weight="500" fill="${COLORS.textMuted}">${parts.join("   ")}</text>`;
}

function renderScoreMixFooter() {
  const pillY = 1336;
  const pillH = 44;
  const lossWidth = 228;
  const opStep = 34;
  const pillsTotal =
    SCORE_MIX_PARTS.reduce((sum, part) => sum + part.width, 0) +
    SCORE_MIX_PARTS.length * opStep +
    lossWidth;
  const leadWidth = 148;
  const rowWidth = leadWidth + pillsTotal;
  const startX = roundCoord(127 + (1738 - rowWidth) / 2);
  let cursorX = startX + leadWidth;

  const elements = [
    `    <line x1="127" y1="1308" x2="1865" y2="1308" stroke="${COLORS.divider}" stroke-width="2" />`,
    `    <use href="#icon-math" x="${startX}" y="1345" width="26" height="26" />`,
    `    <text x="${roundCoord(startX + 38)}" y="1366" font-family="${FONT_SANS}" font-size="22.5" font-weight="700" fill="${COLORS.textPrimary}">Score \u2248</text>`,
  ];

  for (let i = 0; i < SCORE_MIX_PARTS.length; i += 1) {
    const part = SCORE_MIX_PARTS[i];
    elements.push(
      `    <rect x="${cursorX}" y="${pillY}" width="${part.width}" height="${pillH}" rx="10" fill="${COLORS.mixPillBg}" />`,
      `    <text x="${roundCoord(cursorX + part.width / 2)}" y="${pillY + 29}" text-anchor="middle" font-family="${FONT_SANS}" font-size="21.5" font-weight="500" fill="${COLORS.textPrimary}"><tspan font-weight="700" fill="${COLORS.accentMac}">${part.pct}</tspan> ${escapeXml(part.label)}</text>`,
    );
    cursorX += part.width;
    const operator = i < SCORE_MIX_PARTS.length - 1 ? "+" : "\u2212";
    elements.push(
      `    <text x="${roundCoord(cursorX + opStep / 2)}" y="${pillY + 29}" text-anchor="middle" font-family="${FONT_SANS}" font-size="21.5" font-weight="600" fill="${COLORS.textSubtle}">${operator}</text>`,
    );
    cursorX += opStep;
  }

  elements.push(
    `    <rect x="${cursorX}" y="${pillY}" width="${lossWidth}" height="${pillH}" rx="10" fill="${COLORS.lossPillBg}" />`,
    `    <text x="${roundCoord(cursorX + lossWidth / 2)}" y="${pillY + 29}" text-anchor="middle" font-family="${FONT_SANS}" font-size="21.5" font-weight="500" fill="${COLORS.textPrimary}">compression loss</text>`,
  );

  return elements.join("\n");
}

export function renderModelAutopilotSvg(model) {
  const layout = computeTierLayout(model.tiers);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${CHART_WIDTH}" height="${CHART_HEIGHT}" viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}" role="img" aria-label="Model Autopilot: the smartest model your machine can run">
${renderSymbolDefs()}

  <!-- Outer card frame -->
  <rect x="36" y="36" width="1920" height="1412" rx="30" fill="${COLORS.outerCard}" filter="url(#card-shadow)" />

  <!-- Title and subtitle -->
  <g id="header">
    <text x="86" y="140" font-family="${FONT_SANS}" font-size="60" font-weight="800" letter-spacing="-0.8" fill="${COLORS.textPrimary}">Model Autopilot<tspan dx="28" font-size="38" font-weight="600" letter-spacing="0" fill="${COLORS.textSecondary}">The smartest model <tspan fill="${COLORS.accentMac}">your machine</tspan> can run</tspan></text>
  </g>

${renderTopSection()}

  <!-- Bottom section: What your machine gets -->
  <g id="section-bottom">
    <rect x="84" y="734" width="1824" height="684" rx="22" fill="${COLORS.sectionBg}" stroke="${COLORS.border}" stroke-width="2" />

    <use href="#icon-podium" x="126" y="762" width="32" height="32" />
    <text x="172" y="788" font-family="${FONT_SANS}" font-size="29" font-weight="700" fill="${COLORS.textPrimary}">What your machine gets<tspan dx="16" font-size="24" font-weight="500" fill="${COLORS.textMuted}">SimplexAI score, the same scale as cloud models</tspan></text>

    <!-- Cloud reference marks -->
${renderCloudMarks(model.cloudReferences)}

    <!-- Score zones and axis ticks -->
${renderScoreZones(model.zones)}

    <!-- Connector traces from exact score positions to machine cards -->
${layout.traces
  .map(
    (trace) =>
      `    <path d="${trace.pathD}" fill="none" stroke="${trace.accent}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" data-trace-hardware="${escapeXml(trace.rawHardware)}" />`,
  )
  .join("\n")}

    <!-- Exact score markers on the bar -->
${renderTierMarkers(layout.markerGroups)}

    <!-- Machine cards -->
${renderMachineCards(layout.cards)}

    <!-- Footnotes -->
${renderFootnotes(model.footnotes)}

    <!-- Score composition footer -->
${renderScoreMixFooter()}
  </g>
</svg>
`;
}

export function buildModelAutopilotAltText(model) {
  const cloudSummary = model.cloudReferences
    .map((cloud) => `${cloud.name} ${cloud.score.toFixed(1)}`)
    .join(", ");

  const machineSummary = model.tiers
    .map((tier) => {
      const scoreLabel = tier.isEstimated
        ? `${tier.scoreText}* (estimated)`
        : tier.scoreText;
      return `${tier.altLabel}, ${tier.modelDisplay}, ${scoreLabel}`;
    })
    .join("; ");

  const noteParts = [];
  if (model.footnotes.hasEstimated) {
    noteParts.push("* Estimated");
  }
  if (model.footnotes.hasAlternative) {
    noteParts.push(
      `\u2020 Measured alternative, default is ${model.footnotes.alternativeDefaultModel}`,
    );
  }
  if (model.footnotes.hostRamSizes.length > 0) {
    noteParts.push(
      `Linux RTX tiers require ${model.footnotes.hostRamSizes.join("/")} GB host RAM`,
    );
  }
  const notesSentence =
    noteParts.length > 0 ? ` Notes: ${noteParts.join("; ")}.` : "";

  return (
    "Model Autopilot: the smartest model your machine can run. " +
    "Top left, architecture search in our lab: 49 language models, the llama.cpp and PolyStrata engines, weights from IQ1_M to Q8_0, context from 64K to 256K with q8 or q4 KV, tested tier by tier on NVIDIA 8 to 96 GB and Mac 16 to 128 GB. It feeds the catalog. " +
    "Top right, recommendation on your computer at install: 1 detect your GPU, VRAM, RAM and bandwidth; 2 fit: weights and KV stay in memory with 64K context or more, and MoE experts can wait in RAM; 3 rank the smartest first by SimplexAI score, then the fastest; 4 install, counted only after it answers a real question. " +
    "Bottom, what your machine gets on the SimplexAI score scale, zoned Everyday helper 25 to 35, Capable assistant 35 to 50, Frontier class 50 to 60 and Cutting edge 60 to 80. " +
    `Cloud models above the scale: ${cloudSummary}. ` +
    `Machines below it, each with its device mark and its model publisher's mark: ${machineSummary}.${notesSentence} ` +
    "How the score is made, roughly: 38% coding, 19% research, 19% professional work, 14% knowledge and 10% human preference, minus the compression loss"
  );
}

export function extractReadmeAutopilotAltText(readmeMarkdown) {
  const match = README_AUTOPILOT_IMG_PATTERN.exec(readmeMarkdown);
  if (!match) {
    throw new Error(
      "Could not find assets/feature-model-autopilot.webp <img> tag in README.md",
    );
  }
  return match[2]
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function syncReadmeAutopilotAltText(readmeMarkdown, altText) {
  if (!README_AUTOPILOT_IMG_PATTERN.test(readmeMarkdown)) {
    throw new Error(
      "Could not find assets/feature-model-autopilot.webp <img> tag in README.md",
    );
  }
  const safeAlt = escapeXml(altText);
  return readmeMarkdown.replace(
    README_AUTOPILOT_IMG_PATTERN,
    (_match, prefix, _previousAlt, suffix) => `${prefix}${safeAlt}${suffix}`,
  );
}

export function computeSvgSha256(svgContent) {
  return createHash("sha256").update(svgContent, "utf8").digest("hex");
}

function buildChartXmpPacket(svgSha256) {
  return (
    '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    `<rdf:Description xmlns:linger="https://heylinger.com/ns/chart/1.0/" linger:svgSha256="${svgSha256}"/>` +
    "</rdf:RDF>" +
    "</x:xmpmeta>" +
    '<?xpacket end="r"?>'
  );
}

function parseWebpChunks(buffer) {
  if (
    buffer.length < 20 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WEBP"
  ) {
    throw new Error("File is not a valid RIFF/WEBP container");
  }
  const riffSize = buffer.readUInt32LE(4);
  const riffEnd = 8 + riffSize;
  if (riffEnd > buffer.length) {
    throw new Error("Truncated RIFF/WEBP container");
  }
  const chunks = [];
  let offset = 12;
  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      throw new Error("Truncated WebP chunk header");
    }
    const fourcc = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > riffEnd) {
      throw new Error(`Truncated WebP "${fourcc}" chunk payload`);
    }
    chunks.push({
      fourcc,
      payload: buffer.subarray(payloadStart, payloadEnd),
    });
    offset = payloadEnd + (size & 1);
  }
  return chunks;
}

function encodeWebpChunk(fourcc, payload) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, "ascii");
  header.writeUInt32LE(payload.length, 4);
  if ((payload.length & 1) === 1) {
    return Buffer.concat([header, payload, Buffer.from([0])]);
  }
  return Buffer.concat([header, payload]);
}

export function readWebpDimensions(buffer) {
  if (
    buffer.length < 20 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WEBP"
  ) {
    throw new Error("File is not a valid RIFF/WEBP container");
  }
  const chunkType = buffer.toString("ascii", 12, 16);
  if (chunkType === "VP8X") {
    if (buffer.length < 30) {
      throw new Error("Truncated VP8X header");
    }
    const width = 1 + buffer.readUIntLE(24, 3);
    const height = 1 + buffer.readUIntLE(27, 3);
    return { width, height };
  }
  if (chunkType === "VP8L") {
    if (buffer.length < 25) {
      throw new Error("Truncated VP8L header");
    }
    if (buffer[20] !== 0x2f) {
      throw new Error("Invalid VP8L signature byte");
    }
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (chunkType === "VP8 ") {
    if (buffer.length < 30) {
      throw new Error("Truncated VP8 header");
    }
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) {
      throw new Error("Invalid VP8 keyframe signature");
    }
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  throw new Error(`Unsupported WebP chunk type: ${chunkType}`);
}

export function stampWebpSvgSha256(webpBuffer, svgSha256) {
  if (!/^[0-9a-f]{64}$/.test(svgSha256)) {
    throw new Error(`Invalid SVG SHA-256 digest: "${svgSha256}"`);
  }
  const { width, height } = readWebpDimensions(webpBuffer);
  const chunks = parseWebpChunks(webpBuffer).filter(
    (chunk) => chunk.fourcc !== "XMP ",
  );
  if (chunks.length === 0) {
    throw new Error("WebP container has no image chunks");
  }

  const outputChunks = [];
  if (chunks[0].fourcc === "VP8X") {
    if (chunks[0].payload.length !== 10) {
      throw new Error(
        `Invalid VP8X chunk payload length: ${chunks[0].payload.length}`,
      );
    }
    const vp8xPayload = Buffer.from(chunks[0].payload);
    vp8xPayload[0] |= WEBP_VP8X_XMP_FLAG;
    outputChunks.push(encodeWebpChunk("VP8X", vp8xPayload));
    for (let i = 1; i < chunks.length; i += 1) {
      outputChunks.push(encodeWebpChunk(chunks[i].fourcc, chunks[i].payload));
    }
  } else {
    const vp8xPayload = Buffer.alloc(10);
    let flags = WEBP_VP8X_XMP_FLAG;
    if (
      chunks[0].fourcc === "VP8L" &&
      chunks[0].payload.length >= 5 &&
      ((chunks[0].payload.readUInt32LE(1) >> 28) & 1) === 1
    ) {
      flags |= WEBP_VP8X_ALPHA_FLAG;
    }
    vp8xPayload[0] = flags;
    vp8xPayload.writeUIntLE(width - 1, 4, 3);
    vp8xPayload.writeUIntLE(height - 1, 7, 3);
    outputChunks.push(encodeWebpChunk("VP8X", vp8xPayload));
    for (const chunk of chunks) {
      outputChunks.push(encodeWebpChunk(chunk.fourcc, chunk.payload));
    }
  }

  const xmpPayload = Buffer.from(buildChartXmpPacket(svgSha256), "utf8");
  outputChunks.push(encodeWebpChunk("XMP ", xmpPayload));

  const body = Buffer.concat(outputChunks);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write("RIFF", 0, 4, "ascii");
  riffHeader.writeUInt32LE(4 + body.length, 4);
  riffHeader.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([riffHeader, body]);
}

export function readWebpSvgSha256(webpBuffer) {
  const chunks = parseWebpChunks(webpBuffer);
  if (chunks.length === 0 || chunks[0].fourcc !== "VP8X") {
    return null;
  }
  if (
    chunks[0].payload.length !== 10 ||
    (chunks[0].payload[0] & WEBP_VP8X_XMP_FLAG) === 0
  ) {
    return null;
  }
  for (let i = 1; i < chunks.length; i += 1) {
    if (chunks[i].fourcc !== "XMP ") continue;
    const xmpText = chunks[i].payload.toString("utf8");
    const match = XMP_SVG_SHA256_PATTERN.exec(xmpText);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

function runRasterCommand(command, args) {
  try {
    execFileSync(command, args, { stdio: "pipe" });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      throw new Error(
        `Missing required rasterization tool "${command}". Install rsvg-convert (librsvg) and cwebp (webp) and re-run.`,
        { cause: error },
      );
    }
    const stderr =
      error && typeof error === "object" && error.stderr
        ? String(error.stderr).trim()
        : "";
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      stderr ? `${command} failed: ${stderr}` : `${command} failed: ${message}`,
      { cause: error },
    );
  }
}

export function rasterizeSvgToWebp(
  svgContent,
  svgSha256 = computeSvgSha256(svgContent),
) {
  const workDir = mkdtempSync(path.join(tmpdir(), "linger-autopilot-chart-"));
  const tempSvgPath = path.join(workDir, "feature-model-autopilot.svg");
  const tempPngPath = path.join(workDir, "feature-model-autopilot.png");
  const tempWebpPath = path.join(workDir, "feature-model-autopilot.webp");
  try {
    writeFileSync(tempSvgPath, svgContent, "utf8");
    runRasterCommand("rsvg-convert", [
      "--width",
      String(CHART_WIDTH),
      "--height",
      String(CHART_HEIGHT),
      "--output",
      tempPngPath,
      tempSvgPath,
    ]);
    runRasterCommand("cwebp", [
      "-quiet",
      "-q",
      "92",
      "-alpha_q",
      "100",
      "-m",
      "6",
      tempPngPath,
      "-o",
      tempWebpPath,
    ]);
    const rawWebp = readFileSync(tempWebpPath);
    return stampWebpSvgSha256(rawWebp, svgSha256);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function writeFileAtomically(targetPath, data) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tempPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
  try {
    if (typeof data === "string") {
      writeFileSync(tempPath, data, "utf8");
    } else {
      writeFileSync(tempPath, data);
    }
    renameSync(tempPath, targetPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function parseCliArgs(argv) {
  let mode = "write";
  let syncAlt = false;
  let root = REPO_ROOT;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--write") {
      mode = "write";
    } else if (arg === "--sync-alt") {
      syncAlt = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a path");
      root = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { mode, syncAlt, root };
}

function main(argv = process.argv.slice(2)) {
  const { mode, syncAlt, root } = parseCliArgs(argv);
  const readmePath = path.join(root, "README.md");
  const localInferencePath = path.join(root, "docs/local-inference.md");
  const svgPath = path.join(root, "assets/feature-model-autopilot.svg");
  const webpPath = path.join(root, "assets/feature-model-autopilot.webp");

  const readmeMarkdown = readFileSync(readmePath, "utf8");
  const localInferenceMarkdown = readFileSync(localInferencePath, "utf8");
  const model = buildModelAutopilotChartModel(
    readmeMarkdown,
    localInferenceMarkdown,
  );
  const expectedSvg = renderModelAutopilotSvg(model);
  const expectedSvgSha256 = computeSvgSha256(expectedSvg);
  const expectedAlt = buildModelAutopilotAltText(model);

  if (mode === "check") {
    const problems = [];
    let actualSvg = null;
    try {
      actualSvg = readFileSync(svgPath, "utf8");
    } catch {
      problems.push("assets/feature-model-autopilot.svg is missing");
    }
    if (actualSvg !== null && actualSvg !== expectedSvg) {
      problems.push(
        "assets/feature-model-autopilot.svg is out of sync with README.md public-tiers",
      );
    }
    const actualAlt = extractReadmeAutopilotAltText(readmeMarkdown);
    if (actualAlt !== expectedAlt) {
      problems.push(
        "README.md feature-model-autopilot.webp alt text is out of sync with public-tiers",
      );
    }
    try {
      const webpBytes = readFileSync(webpPath);
      const dims = readWebpDimensions(webpBytes);
      if (dims.width !== CHART_WIDTH || dims.height !== CHART_HEIGHT) {
        problems.push(
          `assets/feature-model-autopilot.webp is ${dims.width}x${dims.height}, expected ${CHART_WIDTH}x${CHART_HEIGHT}`,
        );
      }
      const actualSvgSha256 = readWebpSvgSha256(webpBytes);
      if (!actualSvgSha256) {
        problems.push(
          "assets/feature-model-autopilot.webp is missing embedded SVG SHA-256 XMP metadata",
        );
      } else if (actualSvgSha256 !== expectedSvgSha256) {
        problems.push(
          "assets/feature-model-autopilot.webp is out of sync with assets/feature-model-autopilot.svg (XMP SHA-256 mismatch)",
        );
      }
    } catch (error) {
      problems.push(
        `assets/feature-model-autopilot.webp check failed: ${error.message}`,
      );
    }
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem);
      console.error(
        "Run: node scripts/generate-model-autopilot-chart.mjs --write --sync-alt",
      );
      process.exit(1);
    }
    console.log(
      "Model Autopilot chart source, stamped WebP, and README alt text are in sync.",
    );
    return;
  }

  const updatedReadme = syncAlt
    ? syncReadmeAutopilotAltText(readmeMarkdown, expectedAlt)
    : readmeMarkdown;

  // Rasterize from a temp SVG before touching any repository file so a missing
  // rsvg-convert/cwebp binary never leaves a half-updated worktree.
  const stampedWebp = rasterizeSvgToWebp(expectedSvg, expectedSvgSha256);

  writeFileAtomically(svgPath, expectedSvg);
  writeFileAtomically(webpPath, stampedWebp);
  if (syncAlt && updatedReadme !== readmeMarkdown) {
    writeFileAtomically(readmePath, updatedReadme);
  }
  console.log(
    `Generated ${path.relative(root, svgPath)} and ${path.relative(root, webpPath)}${syncAlt ? " and synced README.md alt text" : ""}.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
