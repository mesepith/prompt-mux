/**
 * How many input tokens an attached image costs.
 *
 * An image is not billed as some separate "image charge" — every provider chops it
 * into ordinary input tokens and bills them at the normal input rate. A single phone
 * screenshot is routinely 1,500–2,500 tokens, which is more than most people's
 * entire question, so leaving it invisible makes a bill impossible to reason about.
 *
 * Only Google tells us the number (`promptTokensDetails[].modality === 'IMAGE'`).
 * Everyone else folds it silently into the prompt total, so for those we estimate
 * from the image's own pixel dimensions and mark the result as an estimate — the UI
 * shows a reported figure plainly and an estimated one with a "≈". Guessing quietly
 * would be worse than not showing it at all.
 *
 * None of these formulas comes from a vendor's documentation. Each was fitted to
 * measurements taken against the live API and reproduces every one of them exactly;
 * the measurements are kept in IMAGE_TOKEN_FIXTURES so a future change to a formula
 * has to face the same evidence. Anthropic's published `width*height/750` rule was
 * measured to be 115% wrong on large images and is deliberately NOT used.
 */

/** Long edge Anthropic scales down to before tokenizing. */
const ANTHROPIC_MAX_EDGE = 1568;
/** And a total-pixel ceiling, which is the one that usually binds: a 39x39 grid. */
const ANTHROPIC_CELL = 28;
const ANTHROPIC_MAX_PIXELS = (39 * ANTHROPIC_CELL) ** 2; // 1,192,464
/** Fixed per-image overhead, identical on Haiku 4.5 and Sonnet 5. */
const ANTHROPIC_OVERHEAD = 3;
/** OpenAI patch models cut the image into 32x32 patches. */
const OPENAI_PATCH = 32;
/** Multiplier applied to patch count, and the flat cap that overtakes it. */
const OPENAI_PER_PATCH = 1.2;
const OPENAI_CAP_OFFSET = 305;
/** Mistral, Z.ai and Moonshot all use a 28px grid — with three different rules. */
const MISTRAL_CELL = 28;
const ZAI_CELL = 28;
const MOONSHOT_CELL = 28;
/** Z.ai scales anything smaller than this up before counting (112x112). */
const ZAI_MIN_PIXELS = 12_544;
/** Kimi K2.6's flat per-image overhead; K3's varies with the dimensions' digits. */
const MOONSHOT_FLAT_OVERHEAD = 4;
const MOONSHOT_BASE_OVERHEAD = 6;

/**
 * Width/height of a base64 image data URL, without decoding the pixels and without
 * a dependency. Returns null when the header cannot be read — callers must treat
 * that as "unknown", never as zero.
 *
 * Only the first few dozen bytes are needed, so this decodes a short prefix rather
 * than the whole (potentially 5 MB) attachment.
 */
export function imageSize(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  let head;
  try {
    // 1.5 KB of base64 decodes to ~1 KB — far more than any header needs, but JPEG
    // can carry a long EXIF block before its first SOF marker, so leave room.
    head = Buffer.from(dataUrl.slice(comma + 1, comma + 1 + 65_536), 'base64');
  } catch {
    return null;
  }
  return pngSize(head) || jpegSize(head) || gifSize(head) || webpSize(head) || null;
}

const ok = (w, h) =>
  Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w < 100_000 && h < 100_000
    ? { width: w, height: h }
    : null;

/** PNG: 8-byte signature, then the IHDR chunk whose first 8 bytes are w,h big-endian. */
function pngSize(b) {
  if (b.length < 24) return null;
  if (b.readUInt32BE(0) !== 0x89504e47 || b.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  if (b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return ok(b.readUInt32BE(16), b.readUInt32BE(20));
}

/**
 * JPEG: walk the marker segments to the first SOFn. Height comes BEFORE width,
 * which is the usual place to get this wrong.
 */
function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++; // resync past padding rather than giving up
      continue;
    }
    const marker = b[i + 1];
    // Standalone markers carry no length payload.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of header section
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    // SOF0..SOF15, excluding DHT (c4), JPG (c8) and DAC (cc) which share the range.
    const isSOF =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSOF) {
      if (i + 9 >= b.length) return null;
      return ok(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
    }
    i += 2 + len;
  }
  return null;
}

/** GIF: "GIF87a"/"GIF89a" then width,height as little-endian uint16. */
function gifSize(b) {
  if (b.length < 10) return null;
  const sig = b.toString('latin1', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  return ok(b.readUInt16LE(6), b.readUInt16LE(8));
}

/** WebP has three container flavours, each storing the size somewhere different. */
function webpSize(b) {
  if (b.length < 30) return null;
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = b.toString('latin1', 12, 16);

  if (chunk === 'VP8 ') {
    // Lossy: 3-byte frame tag, then the 3-byte sync code 9d 01 2a, then 14-bit dims.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
  }
  if (chunk === 'VP8L') {
    // Lossless: signature byte 0x2f, then 14 bits width-1 and 14 bits height-1.
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
  }
  if (chunk === 'VP8X') {
    // Extended: 24-bit canvas width-1 / height-1, little-endian.
    return ok(
      1 + (b[24] | (b[25] << 8) | (b[26] << 16)),
      1 + (b[27] | (b[28] << 8) | (b[29] << 16))
    );
  }
  return null;
}

/**
 * OpenAI patch models (the GPT-5.x family).
 *
 * Fitted to real measurements, not the docs. Below ~1,525 patches the cost is
 * 1.2 tokens per 32x32 patch; above that a flat +305 overtakes it, which is what
 * their downscale-to-fit cap works out to. `min` of the two reproduces every
 * measured point exactly, including the bend. Verified identical on sol, terra
 * and luna, so it is an OpenAI-wide rule rather than a per-model one.
 */
export function openaiImageTokens(width, height) {
  const patches = Math.ceil(width / OPENAI_PATCH) * Math.ceil(height / OPENAI_PATCH);
  return Math.min(Math.ceil(patches * OPENAI_PER_PATCH), patches + OPENAI_CAP_OFFSET);
}

/**
 * Mistral (Pixtral): a 28px grid plus one [IMG_BREAK] per ROW and one [IMG_END].
 *
 * The per-row term is why this is not symmetric — 1024x512 costs 722 and
 * 512x1024 costs 740, which no width/height-symmetric formula can produce.
 */
export function mistralImageTokens(width, height) {
  const cols = Math.ceil(width / MISTRAL_CELL);
  const rows = Math.ceil(height / MISTRAL_CELL);
  return cols * rows + rows;
}

/**
 * Z.ai / GLM (Qwen2-VL "smart resize"): the 28px grid is rounded to the NEAREST
 * multiple, not up, and tiny images are scaled UP to a floor of 12,544 pixels
 * before counting. Both were pinned down by measurement: 290x290 costs the same
 * as 280x280 (ceil would charge more), and 32x32 costs the same as 64x64.
 */
export function zaiImageTokens(width, height) {
  let w = width;
  let h = height;
  const pixels = w * h;
  if (pixels > 0 && pixels < ZAI_MIN_PIXELS) {
    // Aspect-preserving, and a global pixel floor rather than a per-axis clamp.
    const scale = Math.sqrt(ZAI_MIN_PIXELS / pixels);
    w *= scale;
    h *= scale;
  }
  const cols = Math.max(1, Math.round(w / ZAI_CELL));
  const rows = Math.max(1, Math.round(h / ZAI_CELL));
  return cols * rows + 2;
}

/**
 * Moonshot / Kimi: the same 28px ceil grid for every model, but the fixed
 * overhead differs per model, so this one cannot be a single vendor constant.
 *
 * K3's overhead drifts with image size because Moonshot appears to put the pixel
 * dimensions into the prompt as text — 999x999 and 1000x1000 share an identical
 * grid yet differ by 2 tokens, which only a digit count explains.
 */
export function moonshotImageTokens(width, height, modelSlug = '') {
  const grid = Math.ceil(width / MOONSHOT_CELL) * Math.ceil(height / MOONSHOT_CELL);
  // K2.6 charges a flat overhead; the K2.7 line is untested and follows K3, the
  // flagship, since the two measured models bracket it.
  if (/k2\.6/i.test(modelSlug)) return grid + MOONSHOT_FLAT_OVERHEAD;
  const digits = (n) => (String(Math.round(n)).length >= 4 ? 2 : 1);
  return grid + MOONSHOT_BASE_OVERHEAD + digits(width) + digits(height);
}

/**
 * Anthropic: a 28px grid plus a fixed overhead of 3, after TWO independent
 * downscales — whichever binds harder.
 *
 * The documented `width*height/750` rule is not what the API bills. Measured, it is
 * 50% low on a small image and **115% high** on anything past about 1.2 megapixels,
 * because the real ceiling is a total-pixel budget far below the documented 1568px
 * long edge: every square image from 1092px upwards plateaus at exactly 1,524
 * tokens.
 *
 * Both clamps are needed, and one measurement proves it. A 3000x400 strip is only
 * 1.2 MP, so the pixel budget barely touches it, yet it measured 451 tokens where
 * the pixel budget alone predicts 1,608 — the long edge is what binds there. A
 * 2400x1200 image is the mirror case, where the pixel budget binds and the long
 * edge does not. Taking the smaller of the two scales reproduces all 14
 * measurements exactly (see IMAGE_TOKEN_FIXTURES.anthropic).
 *
 * Rounding to whole pixels before dividing is load-bearing rather than cosmetic:
 * scaling 1120px lands on 1092.06, and one ceil later that is a 40x40 grid instead
 * of 39x39 — 79 tokens of pure floating-point error.
 */
export function anthropicImageTokens(width, height) {
  const pixels = width * height;
  if (!(pixels > 0)) return ANTHROPIC_OVERHEAD;
  const scale = Math.min(
    1,
    ANTHROPIC_MAX_EDGE / Math.max(width, height),
    Math.sqrt(ANTHROPIC_MAX_PIXELS / pixels)
  );
  const cols = Math.ceil(Math.round(width * scale) / ANTHROPIC_CELL);
  const rows = Math.ceil(Math.round(height * scale) / ANTHROPIC_CELL);
  return cols * rows + ANTHROPIC_OVERHEAD;
}

/**
 * Per-VENDOR estimators, keyed on company slug.
 *
 * This is the one place the app's usual "route on adapter, so a new
 * OpenAI-compatible vendor needs no code" rule does NOT hold. Those vendors speak
 * OpenAI's wire protocol but each ships its own vision encoder, and the numbers
 * are far apart: on a 1536x1536 image OpenAI charges 2,609 tokens, Kimi 3,035,
 * Z.ai 3,027 and Mistral 3,080. Applying OpenAI's formula to Mistral under-bills
 * it by about 15%, and the gap widens with image size.
 *
 * Absent on purpose:
 *   google     — reports the real figure, and an estimate must never overwrite a
 *                measurement.
 *   qwen       — never measured (the account is blocked on both endpoints), so it
 *                gets no estimate rather than a borrowed one.
 *   openrouter — a gateway, so one model id is served by whichever upstream provider
 *                it routes to. There is no single vision encoder to fit a formula to,
 *                and this one can never be filled in by measuring harder.
 */
const ESTIMATORS = {
  openai: openaiImageTokens,
  mistral: mistralImageTokens,
  zai: zaiImageTokens,
  moonshot: moonshotImageTokens,
  anthropic: anthropicImageTokens,
};

/** Vendors we can estimate for at all. */
export function canEstimateImageTokens(company) {
  return Object.hasOwn(ESTIMATORS, company);
}

/**
 * Estimated image tokens for a set of attachments on one message.
 *
 * Returns null — not 0 — when nothing can be estimated, so a caller can tell
 * "no images" apart from "images we could not measure". A single unreadable header
 * makes the whole figure null rather than an undercount: a number that is quietly
 * too low is worse than no number, because it reads as authoritative. Same reason
 * an unknown vendor gets nothing instead of the OpenAI formula.
 */
export function estimateImageTokens(dataUrls, company, modelSlug = '') {
  const estimator = ESTIMATORS[company];
  if (!estimator || !Array.isArray(dataUrls) || dataUrls.length === 0) return null;
  let total = 0;
  for (const url of dataUrls) {
    const size = imageSize(url);
    if (!size) return null;
    total += estimator(size.width, size.height, modelSlug);
  }
  return total > 0 ? total : null;
}

/**
 * The measurements the OpenAI formula was fitted to, kept next to it so a future
 * change to the formula has to face the same evidence. [width, height, tokens],
 * taken against gpt-5.6-sol by differencing prompt_tokens against a text-only call.
 */
export const IMAGE_TOKEN_FIXTURES = {
  // gpt-5.6-sol, plus 256x256 and confirmation on terra and luna.
  openai: [
    [64, 64, 5],
    [200, 200, 59],
    [256, 256, 77],
    [512, 512, 308],
    [768, 768, 692],
    [1024, 1024, 1229],
    [1024, 512, 615],
    [1152, 1152, 1556],
    [1280, 1280, 1905],
    [1408, 1408, 2241],
    [1536, 1536, 2609],
    [1600, 1600, 2805],
    [1792, 1792, 3441],
    [2048, 2048, 4401],
  ],
  // mistral-small-2603. The 1024x512 / 512x1024 pair is the one that proves the
  // per-row term — swap them and a symmetric formula gives the same answer twice.
  mistral: [
    [64, 64, 12],
    [256, 256, 110],
    [512, 512, 380],
    [1024, 1024, 1406],
    [1536, 1536, 3080],
    [1024, 512, 722],
    [512, 1024, 740],
  ],
  // glm-4.6v. 290x290 pins "round, not ceil"; 32x32 and 64x64 pin the pixel floor.
  zai: [
    [32, 32, 18],
    [64, 64, 18],
    [290, 290, 102],
    [512, 512, 326],
    [900, 900, 1026],
    [1024, 1024, 1371],
    [1536, 1536, 3027],
    [1024, 512, 668],
    [64, 512, 38],
  ],
  // kimi-k3. 999x999 vs 1000x1000 share a grid but differ by 2 — the digit term.
  'moonshot/kimi-k3': [
    [64, 64, 17],
    [512, 512, 369],
    [900, 900, 1097],
    [999, 999, 1304],
    [1000, 1000, 1306],
    [1024, 1024, 1379],
    [1536, 1536, 3035],
    [1024, 512, 712],
  ],
  // claude-haiku-4.5, cross-checked against claude-sonnet-5 at 512 and 1024 (both
  // identical, so this is vendor-wide). The last three rows are the ones that pin
  // the two clamps apart: 3000x400 is long-edge-bound, 2400x1200 is pixel-bound,
  // and 1120x1120 only lands on 1524 if the scaled size is rounded to whole pixels.
  anthropic: [
    [64, 64, 12],
    [256, 256, 103],
    [512, 512, 364],
    [1024, 1024, 1372],
    [1024, 512, 706],
    [512, 1024, 706],
    [1092, 1092, 1524],
    [1120, 1120, 1524],
    [1400, 1400, 1524],
    [1568, 1568, 1524],
    [2400, 2400, 1524],
    [2400, 1200, 1571],
    [1568, 784, 1571],
    [3000, 400, 451],
  ],
  // kimi-k2.6, whose overhead is flat where K3's drifts.
  'moonshot/kimi-k2.6': [
    [64, 64, 13],
    [512, 512, 365],
    [999, 999, 1300],
    [1000, 1000, 1300],
    [1024, 512, 707],
  ],
};
