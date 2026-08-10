import Anthropic from '@anthropic-ai/sdk';
import { parseDataUrl } from '../lib/images.js';

const CACHE = { cache_control: { type: 'ephemeral' } };

// Anthropic format: image blocks with base64 sources, then the text block.
//
// `m.cacheBoundary` marks the end of the reusable prefix (see the caller). Unlike
// every OpenAI-compatible vendor, Anthropic caches nothing unless asked, so this
// marker is the whole difference between paying full price for a growing chat
// history every turn and paying ~10% for the part already sent. Content blocks
// are the only place the flag can go, so a plain string message is promoted to a
// one-block array when it carries the boundary.
export function toAnthropicMessage(m) {
  if (!m.images?.length) {
    return m.cacheBoundary
      ? { role: m.role, content: [{ type: 'text', text: m.content || '', ...CACHE }] }
      : { role: m.role, content: m.content };
  }
  return {
    role: m.role,
    content: [
      ...m.images.map((url) => {
        const { mimeType, base64 } = parseDataUrl(url);
        return { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } };
      }),
      { type: 'text', text: m.content || '', ...(m.cacheBoundary ? CACHE : {}) },
    ],
  };
}

/**
 * Anthropic's `message_start` usage block -> this app's shape.
 *
 * Extracted so the one rule that makes Anthropic agree with every other provider
 * is directly testable. Its `input_tokens` EXCLUDES both cached and newly-written
 * tokens, where everyone else's `prompt_tokens` includes them, so they are added
 * back: `inputTokens` must always mean "the whole prompt", with the two cache
 * figures as subsets of it. Get this wrong and a cache hit looks like the prompt
 * shrank, which reads as a discount that was never given.
 *
 * Measured: a first call reports `cache_creation_input_tokens: 38000` with
 * `cache_read_input_tokens: 0`, and the repeat reports the mirror image. Both must
 * come out at the same 38,009-token prompt.
 */
export function normalizeAnthropicUsage(u) {
  const n = (value) => (typeof value === 'number' && value > 0 ? Math.round(value) : 0);
  const read = n(u?.cache_read_input_tokens);
  // Writing the cache is billed at a premium over ordinary input, and the 1-hour
  // cache costs more than the 5-minute one. This app only ever asks for the
  // 5-minute (ephemeral) cache, so a single write figure is enough — if a 1-hour
  // breakpoint is ever added, `u.cache_creation` splits the two out.
  const written = n(u?.cache_creation_input_tokens);
  return {
    inputTokens: n(u?.input_tokens) + read + written,
    cachedInputTokens: read,
    cacheWriteTokens: written,
  };
}

export async function streamChat({ apiKey, baseURL, apiModel, messages, system, signal, onToken, maxTokens }) {
  // baseURL lets an admin point this adapter at an Anthropic-compatible gateway
  // (added from the dashboard as a new company) without a code change.
  const client = new Anthropic({ apiKey, ...(baseURL ? { baseURL } : {}) });
  const stream = await client.messages.create(
    {
      model: apiModel,
      max_tokens: maxTokens || 8192,
      ...(system ? { system } : {}),
      messages: messages.map(toAnthropicMessage),
      stream: true,
    },
    { signal }
  );

  let content = '';
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  for await (const event of stream) {
    if (event.type === 'message_start') {
      ({ inputTokens, cachedInputTokens, cacheWriteTokens } = normalizeAnthropicUsage(
        event.message?.usage
      ));
    } else if (event.type === 'message_delta') {
      // output_tokens is cumulative across message_delta events
      outputTokens = event.usage?.output_tokens ?? outputTokens;
    } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      content += event.delta.text;
      onToken(event.delta.text);
    }
  }
  const usage =
    inputTokens || outputTokens
      ? {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          cachedInputTokens,
          cacheWriteTokens,
        }
      : null;
  return { content, usage };
}
