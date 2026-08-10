/**
 * Unit tests for one turn's usage roll-up.
 * Run: npm --prefix server test
 *
 * The property that matters: after summing, the three input rates still partition
 * inputTokens exactly. A turn that made three calls must bill for three calls, and
 * an image estimate must never turn into a second charge.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { sumCalls, withImageEstimate } from './turnUsage.js';

/* ------------------------------------------------------------------ fixtures */

function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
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
function pngUrl(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const buf = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.alloc((w * 3 + 1) * h))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

const OPENAI = { id: 'gpt-5.6-luna', company: 'openai' };
const GOOGLE = { id: 'gemini-3.1-flash-lite', company: 'google' };

/* ------------------------------------------------------------------ summing */

test('a single-call turn sums to itself', () => {
  const u = sumCalls([{ inputTokens: 100, outputTokens: 20, totalTokens: 120 }]);
  assert.equal(u.inputTokens, 100);
  assert.equal(u.outputTokens, 20);
  assert.equal(u.totalTokens, 120);
});

test('a patch + repair + rewrite turn bills for all three calls', () => {
  const u = sumCalls([
    { inputTokens: 5000, outputTokens: 100, totalTokens: 5100 },
    { inputTokens: 5200, outputTokens: 80, totalTokens: 5280 },
    { inputTokens: 5300, outputTokens: 4000, totalTokens: 9300 },
  ]);
  assert.equal(u.inputTokens, 15_500);
  assert.equal(u.outputTokens, 4_180);
  assert.equal(u.totalTokens, 19_680);
});

test('the three input rates still partition the summed input exactly', () => {
  const u = sumCalls([
    { inputTokens: 5000, cacheWriteTokens: 4800, outputTokens: 10 },
    { inputTokens: 5200, cachedInputTokens: 4800, outputTokens: 10 },
  ]);
  assert.equal(u.inputTokens, 10_200);
  assert.equal(u.cachedInputTokens, 4_800);
  assert.equal(u.cacheWriteTokens, 4_800);
  const fresh = u.inputTokens - u.cachedInputTokens - u.cacheWriteTokens;
  assert.equal(fresh, 600);
  assert.equal(fresh + u.cachedInputTokens + u.cacheWriteTokens, u.inputTokens);
});

test('a turn with no cache activity carries no cache keys at all', () => {
  const u = sumCalls([{ inputTokens: 100, outputTokens: 10 }]);
  assert.ok(!('cachedInputTokens' in u), 'absent, not zero — old messages look the same');
  assert.ok(!('cacheWriteTokens' in u));
});

test('totalTokens is never an undercount when one call omits it', () => {
  // Summing only the reported totals would give 120, less than the turn spent.
  const u = sumCalls([
    { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    { inputTokens: 900, outputTokens: 50 },
  ]);
  assert.equal(u.totalTokens, 1_070);
  assert.ok(u.totalTokens >= u.inputTokens + u.outputTokens);
});

test('no calls means null, not an empty bill', () => {
  assert.equal(sumCalls([]), null);
  assert.equal(sumCalls([null, undefined]), null);
  assert.equal(sumCalls(null), null);
});

test('a negative or nonsense figure from one call cannot poison the sum', () => {
  const u = sumCalls([
    { inputTokens: 100, outputTokens: 10 },
    { inputTokens: -50, outputTokens: 'nonsense' },
  ]);
  assert.equal(u.inputTokens, 100);
  assert.equal(u.outputTokens, 10);
});

/* --------------------------------------------------------- image estimation */

test('an estimate is added when the provider reports no image tokens', () => {
  const u = withImageEstimate({ inputTokens: 2000, outputTokens: 10 }, [pngUrl(1024, 1024)], OPENAI);
  assert.equal(u.imageInputTokens, 1229, 'the measured figure for a 1024x1024 image');
  assert.equal(u.imageTokensEstimated, true);
});

test('a reported figure is never overwritten by an estimate', () => {
  const reported = { inputTokens: 2000, outputTokens: 10, imageInputTokens: 1089 };
  const u = withImageEstimate(reported, [pngUrl(1024, 1024)], GOOGLE);
  assert.equal(u.imageInputTokens, 1089);
  assert.ok(!u.imageTokensEstimated, 'a measurement must not be relabelled as a guess');
});

test('Google gets no estimate even when it reports nothing', () => {
  // It is absent from the estimator table on purpose: if its own reporting breaks,
  // showing nothing beats showing a number we invented.
  const u = withImageEstimate({ inputTokens: 2000, outputTokens: 10 }, [pngUrl(1024, 1024)], GOOGLE);
  assert.ok(!('imageInputTokens' in u));
});

test('the estimate is clamped so a subset can never exceed the prompt', () => {
  const u = withImageEstimate({ inputTokens: 50, outputTokens: 1 }, [pngUrl(1024, 1024)], OPENAI);
  assert.equal(u.imageInputTokens, 50);
  assert.ok(u.imageInputTokens <= u.inputTokens);
});

test('a turn with no images is left exactly as it was', () => {
  const original = { inputTokens: 100, outputTokens: 10 };
  assert.equal(withImageEstimate(original, [], OPENAI), original);
  assert.equal(withImageEstimate(original, null, OPENAI), original);
});

test('image tokens are reported, never added to the prompt', () => {
  const u = withImageEstimate({ inputTokens: 2000, outputTokens: 10 }, [pngUrl(512, 512)], OPENAI);
  assert.equal(u.inputTokens, 2000, 'the estimate must not inflate the input it describes');
});

test('summing preserves the estimated flag across calls', () => {
  const u = sumCalls([
    { inputTokens: 100, outputTokens: 5, imageInputTokens: 300, imageTokensEstimated: true },
    { inputTokens: 100, outputTokens: 5 },
  ]);
  assert.equal(u.imageInputTokens, 300);
  assert.equal(u.imageTokensEstimated, true);
});

/* --------------------------- multi-call turns and the estimate (regression) */

/**
 * A turn that makes several calls re-sends the whole prompt, images included, on
 * every one of them. The estimated path must therefore sum like the reported path
 * — estimating once for the whole turn under-counted by the call count, and made
 * an OpenAI turn disagree with an identical Gemini turn by 3x.
 */
test('a 3-call turn is charged for the image three times, like the provider charges', () => {
  const IMG = pngUrl(1024, 768);
  const perImage = 922; // measured
  const calls = [
    { inputTokens: 6000, outputTokens: 1500 },
    { inputTokens: 6500, outputTokens: 1600 },
    { inputTokens: 6500, outputTokens: 1600 },
  ];
  // What the route now does: estimate each call, THEN sum.
  const estimated = sumCalls(calls.map((u) => withImageEstimate(u, [IMG], OPENAI)));
  assert.equal(estimated.imageInputTokens, perImage * 3);
  assert.equal(estimated.imageTokensEstimated, true);
});

test('the estimated and reported paths agree on the same turn shape', () => {
  const IMG = pngUrl(1024, 768);
  const calls = [
    { inputTokens: 6000, outputTokens: 1500 },
    { inputTokens: 6500, outputTokens: 1600 },
  ];
  const estimated = sumCalls(calls.map((u) => withImageEstimate(u, [IMG], OPENAI)));
  // A provider that reports the figure itself puts it on every call.
  const reported = sumCalls(calls.map((u) => ({ ...u, imageInputTokens: 922 })));
  assert.equal(estimated.imageInputTokens, reported.imageInputTokens);
});

test('a single-call turn is unchanged by summing per call', () => {
  const IMG = pngUrl(1024, 1024);
  const one = sumCalls([{ inputTokens: 2000, outputTokens: 10 }].map((u) => withImageEstimate(u, [IMG], OPENAI)));
  assert.equal(one.imageInputTokens, 1229);
});

test('per-call estimates stay clamped to each call\'s own input', () => {
  const IMG = pngUrl(1024, 1024);
  const summed = sumCalls([{ inputTokens: 50, outputTokens: 1 }, { inputTokens: 50, outputTokens: 1 }]
    .map((u) => withImageEstimate(u, [IMG], OPENAI)));
  assert.equal(summed.imageInputTokens, 100, 'each call clamped to its own 50');
  assert.ok(summed.imageInputTokens <= summed.inputTokens);
});
