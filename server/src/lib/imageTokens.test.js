import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  IMAGE_TOKEN_FIXTURES,
  anthropicImageTokens,
  canEstimateImageTokens,
  estimateImageTokens,
  imageSize,
  mistralImageTokens,
  moonshotImageTokens,
  openaiImageTokens,
  zaiImageTokens,
} from './imageTokens.js';

/* ---------------------------------------------------------- header builders */

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A real, structurally valid PNG — not just a plausible header. */
function png(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** JPEG with an APP0 block before the SOF0, so the marker walk is exercised. */
function jpeg(w, h, { exifBytes = 0, marker = 0xc0 } = {}) {
  const app0 = Buffer.concat([
    Buffer.from([0xff, 0xe0]),
    (() => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(14 + exifBytes);
      return len;
    })(),
    Buffer.from('JFIF\0'),
    Buffer.alloc(7 + exifBytes),
  ]);
  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = marker;
  sof.writeUInt16BE(9, 2); // segment length
  sof[4] = 8; // precision
  sof.writeUInt16BE(h, 5); // height FIRST
  sof.writeUInt16BE(w, 7);
  sof[9] = 1;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xda])]);
}

function gif(w, h) {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'latin1');
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b;
}

function webpLossy(w, h) {
  const b = Buffer.alloc(40);
  b.write('RIFF', 0, 'latin1');
  b.write('WEBP', 8, 'latin1');
  b.write('VP8 ', 12, 'latin1');
  b[23] = 0x9d;
  b[24] = 0x01;
  b[25] = 0x2a;
  b.writeUInt16LE(w, 26);
  b.writeUInt16LE(h, 28);
  return b;
}

function webpLossless(w, h) {
  const b = Buffer.alloc(40);
  b.write('RIFF', 0, 'latin1');
  b.write('WEBP', 8, 'latin1');
  b.write('VP8L', 12, 'latin1');
  b[20] = 0x2f;
  b.writeUInt32LE(((h - 1) << 14) | (w - 1), 21);
  return b;
}

function webpExtended(w, h) {
  const b = Buffer.alloc(40);
  b.write('RIFF', 0, 'latin1');
  b.write('WEBP', 8, 'latin1');
  b.write('VP8X', 12, 'latin1');
  const cw = w - 1;
  const ch = h - 1;
  b[24] = cw & 0xff;
  b[25] = (cw >> 8) & 0xff;
  b[26] = (cw >> 16) & 0xff;
  b[27] = ch & 0xff;
  b[28] = (ch >> 8) & 0xff;
  b[29] = (ch >> 16) & 0xff;
  return b;
}

const url = (buf, mime) => `data:${mime};base64,${buf.toString('base64')}`;

/* ------------------------------------------------------------- dimensions */

test('imageSize reads PNG dimensions', () => {
  assert.deepEqual(imageSize(url(png(640, 480), 'image/png')), { width: 640, height: 480 });
});

test('imageSize reads JPEG dimensions past a preceding APP0 segment', () => {
  assert.deepEqual(imageSize(url(jpeg(1920, 1080), 'image/jpeg')), { width: 1920, height: 1080 });
});

test('imageSize survives a long EXIF block before the SOF marker', () => {
  assert.deepEqual(imageSize(url(jpeg(800, 600, { exifBytes: 4000 }), 'image/jpeg')), {
    width: 800,
    height: 600,
  });
});

test('imageSize does not mistake DHT/DAC markers for a frame header', () => {
  // 0xc4 sits inside the SOFn numeric range but is a Huffman table, not a frame.
  assert.equal(imageSize(url(jpeg(300, 200, { marker: 0xc4 }), 'image/jpeg')), null);
});

test('JPEG height is read before width, not the other way round', () => {
  // A square image would hide a swap, so this one is deliberately not square.
  const size = imageSize(url(jpeg(1000, 250), 'image/jpeg'));
  assert.deepEqual(size, { width: 1000, height: 250 });
});

test('imageSize reads GIF dimensions (little-endian)', () => {
  assert.deepEqual(imageSize(url(gif(300, 200), 'image/gif')), { width: 300, height: 200 });
});

test('imageSize reads all three WebP container flavours', () => {
  assert.deepEqual(imageSize(url(webpLossy(640, 360), 'image/webp')), { width: 640, height: 360 });
  assert.deepEqual(imageSize(url(webpLossless(500, 250), 'image/webp')), { width: 500, height: 250 });
  assert.deepEqual(imageSize(url(webpExtended(4000, 3000), 'image/webp')), { width: 4000, height: 3000 });
});

test('imageSize returns null for junk rather than guessing', () => {
  assert.equal(imageSize('data:image/png;base64,bm90YXBuZw=='), null);
  assert.equal(imageSize('not a data url'), null);
  assert.equal(imageSize(''), null);
  assert.equal(imageSize(null), null);
  assert.equal(imageSize(undefined), null);
});

/* ----------------------------------------------------------- the formulas */

test('every vendor estimate reproduces the measurements it was fitted to', () => {
  const cases = [
    ['openai', (w, h) => openaiImageTokens(w, h)],
    ['mistral', (w, h) => mistralImageTokens(w, h)],
    ['zai', (w, h) => zaiImageTokens(w, h)],
    ['moonshot/kimi-k3', (w, h) => moonshotImageTokens(w, h, 'kimi-k3')],
    ['moonshot/kimi-k2.6', (w, h) => moonshotImageTokens(w, h, 'kimi-k2.6')],
    ['anthropic', (w, h) => anthropicImageTokens(w, h)],
  ];
  let checked = 0;
  for (const [key, fn] of cases) {
    for (const [w, h, expected] of IMAGE_TOKEN_FIXTURES[key]) {
      assert.equal(fn(w, h), expected, `${key} ${w}x${h}`);
      checked++;
    }
  }
  assert.equal(checked, 57, 'every recorded measurement is exercised');
});

test('the vendors are genuinely different, so one formula cannot serve them all', () => {
  // Measured on a 1536x1536 image. Using OpenAI's number for Mistral would
  // under-bill it by ~15%, which is the whole reason these are keyed per vendor.
  assert.equal(openaiImageTokens(1536, 1536), 2609);
  assert.equal(mistralImageTokens(1536, 1536), 3080);
  assert.equal(zaiImageTokens(1536, 1536), 3027);
  assert.equal(moonshotImageTokens(1536, 1536, 'kimi-k3'), 3035);
});

test('Mistral charges per row, so a landscape and a portrait image differ', () => {
  assert.notEqual(mistralImageTokens(1024, 512), mistralImageTokens(512, 1024));
});

test('Z.ai rounds to the nearest cell rather than always up', () => {
  // 290/28 = 10.36. Rounding up would cost 11 cells a side and 19 more tokens.
  assert.equal(zaiImageTokens(290, 290), zaiImageTokens(280, 280));
  assert.ok(zaiImageTokens(290, 290) < (11 * 11 + 2));
});

test('Z.ai scales tiny images up to its pixel floor instead of charging near-zero', () => {
  assert.equal(zaiImageTokens(32, 32), zaiImageTokens(64, 64));
  assert.equal(zaiImageTokens(1, 1), 18);
});

test('Kimi K3 and K2.6 have different per-image overheads', () => {
  assert.notEqual(
    moonshotImageTokens(512, 512, 'kimi-k3'),
    moonshotImageTokens(512, 512, 'kimi-k2.6')
  );
});

test('the OpenAI estimate bends at the cap instead of growing without limit', () => {
  // Below the bend it is 1.2 per patch; above it, the flat +305 branch wins.
  assert.equal(openaiImageTokens(1024, 1024), Math.ceil(1024 * 1.2));
  assert.equal(openaiImageTokens(2048, 2048), 4096 + 305);
});

test('image token estimates rise with area', () => {
  assert.ok(openaiImageTokens(512, 512) < openaiImageTokens(1024, 1024));
  assert.ok(anthropicImageTokens(512, 512) < anthropicImageTokens(1024, 1024));
});

test('Anthropic plateaus at its measured ceiling, not the documented one', () => {
  // Every square image from 1092px up bills the same 1,524 tokens. The published
  // width*height/750 rule would charge 3,279 for a 1568px square — 115% too much.
  for (const side of [1092, 1120, 1400, 1568, 2400, 6272]) {
    assert.equal(anthropicImageTokens(side, side), 1524, `${side}px square`);
  }
});

test('Anthropic applies BOTH clamps, whichever binds harder', () => {
  // A 3000x400 strip is only 1.2 MP, so the pixel budget barely bites — the long
  // edge is what limits it. Measured 451; the pixel budget alone predicts 1,608.
  assert.equal(anthropicImageTokens(3000, 400), 451);
  // The mirror case: 2400x1200 is well inside the long-edge limit after scaling,
  // and the pixel budget is what binds. Measured 1,571.
  assert.equal(anthropicImageTokens(2400, 1200), 1571);
});

test('Anthropic rounds to whole pixels before gridding', () => {
  // 1120 * scale lands on 1092.06; one ceil later that is a 40x40 grid instead of
  // 39x39, which is 79 tokens of floating-point error.
  assert.equal(anthropicImageTokens(1120, 1120), anthropicImageTokens(1092, 1092));
});

test('a zero-sized image costs only the per-image overhead, and does not divide by zero', () => {
  assert.equal(anthropicImageTokens(0, 0), 3);
  assert.ok(Number.isFinite(anthropicImageTokens(0, 100)));
});

/* --------------------------------------------------------- the estimator */

test('estimateImageTokens sums across several attachments', () => {
  const a = url(png(512, 512), 'image/png');
  const b = url(png(256, 256), 'image/png');
  assert.equal(
    estimateImageTokens([a, b], 'openai'),
    openaiImageTokens(512, 512) + openaiImageTokens(256, 256)
  );
});

test('estimateImageTokens returns null for Google, which reports the real figure', () => {
  assert.equal(canEstimateImageTokens('google'), false);
  assert.equal(canEstimateImageTokens('qwen'), false, 'never measured, so never guessed');
  assert.equal(
    canEstimateImageTokens('openrouter'),
    false,
    'a gateway routes to a different vision encoder per request'
  );
  assert.equal(estimateImageTokens([url(png(512, 512), 'image/png')], 'google'), null);
});

test('one unreadable image nulls the whole estimate rather than undercounting', () => {
  const good = url(png(512, 512), 'image/png');
  assert.equal(estimateImageTokens([good, 'data:image/png;base64,junk'], 'openai'), null);
});

test('estimateImageTokens returns null, not 0, when there are no images', () => {
  assert.equal(estimateImageTokens([], 'openai'), null);
  assert.equal(estimateImageTokens(null, 'openai'), null);
});

test('an unknown vendor yields no estimate instead of a wrong one', () => {
  // Deliberately NOT falling back to OpenAI's formula: these vendors speak the
  // same wire protocol but tokenize images completely differently.
  assert.equal(estimateImageTokens([url(png(512, 512), 'image/png')], 'mystery'), null);
  assert.equal(estimateImageTokens([url(png(512, 512), 'image/png')], 'qwen'), null);
});
