import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CachedToolCall {
  toolName: string;
  args: Record<string, any>;
}

export interface CachedIteration {
  /** SHA-256 hash of the screenshot taken BEFORE this iteration ran */
  screenshotHash: string;
  /** Filename of the stored screenshot PNG (relative to the run dir) */
  screenshotFile: string;
  /** Tool calls the AI made during this iteration */
  toolCalls: CachedToolCall[];
  /** Text the AI responded with */
  assistantText: string;
  /** Whether the AI made tool calls (vs. just a text response) */
  hadToolCalls: boolean;
}

export interface CachedRun {
  cacheKey: string;
  timestamp: number;
  testDescription: string;
  baseUrl: string;
  userName: string | null;
  iterations: CachedIteration[];
  testStatus: { status: "success" | "failure"; message: string };
  finalResponse: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const CACHE_DIR_NAME = ".cognita-cache";
const MAX_CACHED_RUNS = 5;

/** Minimum pixel similarity ratio to consider a screenshot a cache hit */
const DEFAULT_SIMILARITY_THRESHOLD = 0.99;

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function hashScreenshot(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function getCacheKey(baseUrl: string, userName: string | null, testDescription: string): string {
  const raw = [baseUrl, userName ?? "", testDescription].join("\n");
  return crypto.createHash("sha256").update(raw).digest("hex").substring(0, 16);
}

function getCacheKeyDir(cacheKey: string): string {
  return path.join(process.cwd(), CACHE_DIR_NAME, cacheKey);
}

function getRunDir(cacheKey: string, timestamp: number): string {
  return path.join(getCacheKeyDir(cacheKey), String(timestamp));
}

// ─── PNG pixel comparison ────────────────────────────────────────────────────

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode a PNG buffer into raw pixel data (RGBA/RGB/Gray).
 * Supports 8-bit color types 0 (gray), 2 (RGB), 4 (gray+alpha), 6 (RGBA).
 */
function decodePngPixels(png: Buffer): { width: number; height: number; pixels: Buffer } {
  // Verify PNG signature
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (png[i] !== sig[i]) throw new Error("Not a valid PNG");
  }

  let offset = 8;
  let width = 0,
    height = 0,
    colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      // data[8] = bitDepth (we assume 8)
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }

    offset += 12 + length;
  }

  let bytesPerPixel: number;
  switch (colorType) {
    case 0:
      bytesPerPixel = 1;
      break;
    case 2:
      bytesPerPixel = 3;
      break;
    case 4:
      bytesPerPixel = 2;
      break;
    case 6:
      bytesPerPixel = 4;
      break;
    default:
      throw new Error(`Unsupported PNG color type: ${colorType}`);
  }

  const compressed = Buffer.concat(idatChunks);
  const inflated = zlib.inflateSync(compressed);
  const rowBytes = width * bytesPerPixel;
  const pixels = Buffer.alloc(height * rowBytes);

  for (let y = 0; y < height; y++) {
    const filterType = inflated[y * (rowBytes + 1)];
    const rowStart = y * (rowBytes + 1) + 1;
    const outStart = y * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const raw = inflated[rowStart + x];
      const a = x >= bytesPerPixel ? pixels[outStart + x - bytesPerPixel] : 0;
      const b = y > 0 ? pixels[outStart - rowBytes + x] : 0;
      const c = x >= bytesPerPixel && y > 0 ? pixels[outStart - rowBytes + x - bytesPerPixel] : 0;

      let val: number;
      switch (filterType) {
        case 0:
          val = raw;
          break;
        case 1:
          val = (raw + a) & 0xff;
          break;
        case 2:
          val = (raw + b) & 0xff;
          break;
        case 3:
          val = (raw + Math.floor((a + b) / 2)) & 0xff;
          break;
        case 4:
          val = (raw + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          val = raw;
      }
      pixels[outStart + x] = val;
    }
  }

  return { width, height, pixels };
}

/**
 * Compare two PNG buffers and return the pixel similarity ratio (0–1).
 * Returns 0 for different dimensions. A pixel is "matching" if all its
 * channel values are identical.
 */
export function compareScreenshots(
  currentPng: Buffer,
  cachedPng: Buffer,
  threshold: number = DEFAULT_SIMILARITY_THRESHOLD,
): { match: boolean; similarity: number } {
  try {
    const current = decodePngPixels(currentPng);
    const cached = decodePngPixels(cachedPng);

    if (current.width !== cached.width || current.height !== cached.height) {
      return { match: false, similarity: 0 };
    }

    const totalPixels = current.width * current.height;
    const bytesPerPixel = current.pixels.length / totalPixels;
    let matchingPixels = 0;

    for (let i = 0; i < totalPixels; i++) {
      const off = i * bytesPerPixel;
      let same = true;
      for (let j = 0; j < bytesPerPixel; j++) {
        if (current.pixels[off + j] !== cached.pixels[off + j]) {
          same = false;
          break;
        }
      }
      if (same) matchingPixels++;
    }

    const similarity = matchingPixels / totalPixels;
    return { match: similarity >= threshold, similarity };
  } catch {
    return { match: false, similarity: 0 };
  }
}

// ─── Load ────────────────────────────────────────────────────────────────────

/**
 * Load all cached runs for a given cache key, sorted newest-first.
 */
export function loadAllRuns(cacheKey: string): CachedRun[] {
  const keyDir = getCacheKeyDir(cacheKey);
  if (!fs.existsSync(keyDir)) return [];

  const entries = fs.readdirSync(keyDir, { withFileTypes: true });
  const runs: CachedRun[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runFile = path.join(keyDir, entry.name, "run.json");
    if (!fs.existsSync(runFile)) continue;
    try {
      const raw = fs.readFileSync(runFile, "utf-8");
      runs.push(JSON.parse(raw) as CachedRun);
    } catch {
      // Skip corrupted files
    }
  }

  runs.sort((a, b) => b.timestamp - a.timestamp);
  return runs;
}

/**
 * Load a screenshot PNG from a cached run.
 */
export function loadRunScreenshot(cacheKey: string, run: CachedRun, filename: string): Buffer | null {
  const filepath = path.join(getRunDir(cacheKey, run.timestamp), filename);
  if (!fs.existsSync(filepath)) return null;
  try {
    return fs.readFileSync(filepath);
  } catch {
    return null;
  }
}

// ─── Save ────────────────────────────────────────────────────────────────────

/**
 * Save a run to cache. Keeps up to MAX_CACHED_RUNS per cache key,
 * pruning the oldest when the limit is exceeded.
 */
export function saveRun(cacheKey: string, run: CachedRun, screenshots: Map<string, Buffer>): void {
  const runDir = getRunDir(cacheKey, run.timestamp);

  fs.mkdirSync(runDir, { recursive: true });

  for (const [filename, buffer] of screenshots) {
    fs.writeFileSync(path.join(runDir, filename), buffer);
  }

  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(run, null, 2));

  pruneOldRuns(getCacheKeyDir(cacheKey));
}

function pruneOldRuns(keyDir: string): void {
  if (!fs.existsSync(keyDir)) return;

  const entries = fs
    .readdirSync(keyDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, ts: parseInt(e.name, 10) }))
    .filter((e) => !Number.isNaN(e.ts))
    .sort((a, b) => b.ts - a.ts);

  for (let i = MAX_CACHED_RUNS; i < entries.length; i++) {
    const dirToRemove = path.join(keyDir, entries[i].name);
    try {
      fs.rmSync(dirToRemove, { recursive: true, force: true });
    } catch {
      // Best effort
    }
  }
}
