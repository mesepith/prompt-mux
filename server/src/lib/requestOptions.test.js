/**
 * Unit tests for the request-body passthrough validator.
 * Run: npm --prefix server test
 *
 * This value is spread into a live provider request, so the cases worth pinning
 * are the ones that would break a chat rather than merely look untidy: a reserved
 * key that would hijack the SSE contract, a shape that cannot be spread at all,
 * and the never-throw guarantee the adapter relies on mid-stream.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_REQUEST_OPTIONS_CHARS,
  RESERVED_REQUEST_KEYS,
  normalizeRequestOptions,
  safeRequestOptions,
} from './requestOptions.js';

// The reason this module exists: pin one OpenRouter upstream provider to get its
// context window (Alibaba is the only endpoint serving qwen/qwen3.8-27b at 1M).
const PIN_ALIBABA = { provider: { only: ['Alibaba'], allow_fallbacks: false } };

test('the real case — an OpenRouter provider pin survives intact', () => {
  const { options, error } = normalizeRequestOptions(PIN_ALIBABA);
  assert.equal(error, null);
  assert.deepEqual(options, PIN_ALIBABA);
});

test('a JSON string is accepted, so the dashboard can post a textarea unparsed', () => {
  const { options, error } = normalizeRequestOptions(JSON.stringify(PIN_ALIBABA));
  assert.equal(error, null);
  assert.deepEqual(options, PIN_ALIBABA);
});

test('empty means "no options", not an error', () => {
  for (const value of [undefined, null, '', '   ']) {
    const { options, error } = normalizeRequestOptions(value);
    assert.equal(options, null, `${JSON.stringify(value)} -> null`);
    assert.equal(error, null, `${JSON.stringify(value)} -> no error`);
  }
});

test('every reserved key is refused by name', () => {
  // Each of these would break a chat rather than tune it: two would change what
  // is asked and of whom, two would silently kill streaming.
  for (const key of RESERVED_REQUEST_KEYS) {
    const { options, error } = normalizeRequestOptions({ [key]: 'x' });
    assert.equal(options, null, `${key} yields no options`);
    assert.match(error, new RegExp(`"${key}"`), `${key} is named in the error`);
  }
  assert.equal(RESERVED_REQUEST_KEYS.length, 4, 'model, messages, stream, stream_options');
});

test('a reserved key is refused even alongside a legitimate one', () => {
  // The whole object is rejected rather than partially applied: silently keeping
  // the good half would leave an admin believing the other half took effect.
  const { options, error } = normalizeRequestOptions({ ...PIN_ALIBABA, stream: false });
  assert.equal(options, null);
  assert.match(error, /"stream"/);
});

test('shapes that cannot be spread into a body are rejected', () => {
  for (const value of [42, true, '"just a string"', '[1,2,3]', [PIN_ALIBABA]]) {
    const { options, error } = normalizeRequestOptions(value);
    assert.equal(options, null, `${JSON.stringify(value)} yields no options`);
    assert.ok(error, `${JSON.stringify(value)} explains itself`);
  }
});

test('malformed JSON is reported as malformed, not as a bad shape', () => {
  const { error } = normalizeRequestOptions('{provider: Alibaba}');
  assert.match(error, /valid JSON/);
});

test('an oversized object is capped', () => {
  const big = { pad: 'x'.repeat(MAX_REQUEST_OPTIONS_CHARS) };
  const { options, error } = normalizeRequestOptions(big);
  assert.equal(options, null);
  assert.match(error, /too large/);
  // And the boundary is not off by a mile — a normal routing block is nowhere near.
  assert.ok(JSON.stringify(PIN_ALIBABA).length < MAX_REQUEST_OPTIONS_CHARS / 10);
});

test('undefined values are dropped rather than sent as nulls', () => {
  const { options } = normalizeRequestOptions({ provider: { only: ['Alibaba'] }, extra: undefined });
  assert.deepEqual(options, { provider: { only: ['Alibaba'] } });
});

test('it never throws, because the adapter calls it mid-request', () => {
  const circular = { provider: {} };
  circular.self = circular;
  assert.doesNotThrow(() => normalizeRequestOptions(circular));
  assert.equal(normalizeRequestOptions(circular).options, null);
  // A getter that blows up is the other way a stored value can be hostile.
  const hostile = {
    get provider() {
      throw new Error('nope');
    },
  };
  assert.doesNotThrow(() => normalizeRequestOptions(hostile));
});

test('safeRequestOptions is the silent half — object or null, no error channel', () => {
  assert.deepEqual(safeRequestOptions(PIN_ALIBABA), PIN_ALIBABA);
  assert.equal(safeRequestOptions({ stream: false }), null);
  assert.equal(safeRequestOptions('garbage'), null);
  assert.equal(safeRequestOptions(undefined), null);
});
