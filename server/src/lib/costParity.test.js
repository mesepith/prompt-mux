/**
 * The client badge and the admin report must quote the same number.
 * Run: npm --prefix server test
 *
 * `client/src/lib/usage.js#messageCost` and `server/src/lib/usageReport.js#costOfCall`
 * are two implementations of one piece of arithmetic. Both files' comments say they
 * must not drift; until this file existed, nothing checked it. A drift here is the
 * worst kind of bug in this app — the user reads one price in the chat and the
 * admin reads a different one for the same message, and neither can tell who is
 * wrong.
 *
 * Importing the client module directly from the server test is deliberate: a copy
 * of the fixtures on each side would pass happily while the two formulas diverged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { messageCost } from '../../../client/src/lib/usage.js';
import { costOfCall, round6 } from './usageReport.js';

const PRICE = { in: 3, out: 15, cachedIn: 0.3, cacheWrite: 3.75 };
const NO_CACHE_RATES = { in: 1.5, out: 7.5 };
const priceOf = (id) => (id === 'plain' ? NO_CACHE_RATES : PRICE);

/** Every shape of usage this app can store, including the awkward ones. */
const CASES = [
  ['no caching at all', { inputTokens: 6379, outputTokens: 5025 }],
  ['a plain cache hit', { inputTokens: 10_000, cachedInputTokens: 8_000, outputTokens: 1_000 }],
  ['a first turn that fills the cache', { inputTokens: 10_000, cacheWriteTokens: 9_500, outputTokens: 200 }],
  ['reads and writes in one turn', { inputTokens: 10_000, cachedInputTokens: 6_000, cacheWriteTokens: 3_000, outputTokens: 400 }],
  ['a fully cached prompt', { inputTokens: 10_000, cachedInputTokens: 10_000, outputTokens: 50 }],
  ['an over-reported hit', { inputTokens: 100, cachedInputTokens: 999, outputTokens: 0 }],
  ['both subsets over-reported', { inputTokens: 100, cachedInputTokens: 80, cacheWriteTokens: 999, outputTokens: 0 }],
  ['a negative hit', { inputTokens: 500, cachedInputTokens: -20, outputTokens: 10 }],
  ['zero everything', { inputTokens: 0, outputTokens: 0 }],
  ['an image turn', { inputTokens: 2000, imageInputTokens: 1229, imageTokensEstimated: true, outputTokens: 30 }],
  ['reasoning tokens present', { inputTokens: 900, outputTokens: 700, reasoningTokens: 400 }],
];

test('client and server price every usage shape identically', () => {
  for (const [label, usage] of CASES) {
    const client = messageCost(usage, { price: PRICE });
    const server = costOfCall('m', usage, priceOf).costUsd;
    assert.equal(round6(client), server, label);
  }
});

test('they agree when the model publishes no cache rates', () => {
  for (const [label, usage] of CASES) {
    const client = messageCost(usage, { price: NO_CACHE_RATES });
    const server = costOfCall('plain', usage, priceOf).costUsd;
    assert.equal(round6(client), server, label);
  }
});

test('both refuse to price a model with no price at all', () => {
  const usage = { inputTokens: 100, outputTokens: 100 };
  assert.equal(messageCost(usage, {}), null);
  assert.equal(costOfCall('x', usage, () => null).costUsd, null);
});

test('both treat a genuinely free model as free, not unknown', () => {
  const free = { in: 0, out: 0 };
  assert.equal(messageCost({ inputTokens: 500, outputTokens: 500 }, { price: free }), 0);
  assert.equal(costOfCall('f', { inputTokens: 500, outputTokens: 500 }, () => free).costUsd, 0);
});
