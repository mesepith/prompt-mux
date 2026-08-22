/**
 * `LlmModel.requestOptions` — extra JSON merged into the provider request body.
 *
 * The escape hatch for options that are real but are NOT part of the OpenAI wire
 * format, so they cannot live in `apiModel`. The case this exists for: OpenRouter
 * is a gateway, and the same model id is served by several upstream providers with
 * different context windows. `qwen/qwen3.8-27b` is 256k on six of them and 1M on
 * Alibaba's, and the only way to ask for one is a `provider` block in the body —
 * verified 2026-08-21: `provider: { only: ['Alibaba'] }` answers with
 * `provider: "Alibaba"`, while `model: 'qwen/qwen3.8-27b@alibaba'` is a 400.
 *
 * Keeping it as free-form data on the model row is what preserves the registry's
 * whole point: a 1M-context variant is a second ROW (same `apiModel`, different
 * `requestOptions`), not a code change, and the next gateway option — `:nitro`,
 * `sort: 'price'`, a provider blocklist — needs no code either.
 *
 * RESERVED keys are refused. The adapter re-applies the fields it owns *after*
 * this object, so it can never actually be hijacked — but silently ignoring an
 * admin's edit is worse than telling them it won't work.
 */

/**
 * Fields the adapters build themselves. `messages` and `model` decide what is
 * being asked and of whom; `stream` and `stream_options` are the SSE contract the
 * whole route depends on, and turning either off would hang every chat.
 */
export const RESERVED_REQUEST_KEYS = ['model', 'messages', 'stream', 'stream_options'];

/** Serialized cap. Generous for a routing block, small enough to bound a body. */
export const MAX_REQUEST_OPTIONS_CHARS = 2000;

/**
 * Normalizes a stored or admin-supplied value.
 *
 * Never throws: the admin route turns `error` into a 400, while the adapter reads
 * `options` and ignores `error`, because a malformed value written straight into
 * Mongo must not take down a live stream. Accepts a JSON *string* so the dashboard
 * can post a textarea's contents unparsed.
 *
 * @param {unknown} value
 * @returns {{ options: object|null, error: string|null }}
 */
export function normalizeRequestOptions(value) {
  if (value === undefined || value === null || value === '') return { options: null, error: null };

  let parsed = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { options: null, error: null };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { options: null, error: 'requestOptions must be valid JSON.' };
    }
  }

  // Arrays and null are typeof 'object' — neither can be spread into a body.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { options: null, error: 'requestOptions must be a JSON object, like {"provider":{…}}.' };
  }

  let json;
  try {
    json = JSON.stringify(parsed);
  } catch {
    // Circular, or a BSON type that will not serialize.
    return { options: null, error: 'requestOptions must be plain JSON data.' };
  }
  if (json === undefined) {
    return { options: null, error: 'requestOptions must be plain JSON data.' };
  }
  if (json.length > MAX_REQUEST_OPTIONS_CHARS) {
    return {
      options: null,
      error: `requestOptions is too large — the cap is ${MAX_REQUEST_OPTIONS_CHARS} characters of JSON.`,
    };
  }

  const reserved = RESERVED_REQUEST_KEYS.filter((key) => Object.hasOwn(parsed, key));
  if (reserved.length) {
    return {
      options: null,
      error: `requestOptions cannot set ${reserved.map((k) => `"${k}"`).join(', ')} — the adapter builds ${
        reserved.length > 1 ? 'those' : 'that'
      } itself.`,
    };
  }

  // Re-parsed rather than returned as-is: drops undefined values, prototype
  // oddities and Mongoose document wrappers, leaving plain JSON for the body.
  return { options: JSON.parse(json), error: null };
}

/** The adapter's view: an object safe to spread, or null. Silent by design. */
export function safeRequestOptions(value) {
  return normalizeRequestOptions(value).options;
}
