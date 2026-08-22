import OpenAI from 'openai';
import { cacheWriteFromOpenAIUsage, cachedFromOpenAIUsage } from '../lib/cachedTokens.js';
import { safeRequestOptions } from '../lib/requestOptions.js';

/**
 * Unified streaming interface. All providers implement:
 *   streamChat({ apiKey, baseURL?, apiModel, messages, system, signal, onToken })
 *     -> Promise<{ content, usage }>
 * messages = [{ role: 'user'|'assistant', content, images?: [dataUrl] }]
 * onToken(delta) is called for every streamed chunk.
 */

// OpenAI format: text-only messages stay plain strings; messages with images
// become content-part arrays with image_url parts (data URLs are accepted).
function toOpenAIMessage(m) {
  if (!m.images?.length) return { role: m.role, content: m.content };
  return {
    role: m.role,
    content: [
      { type: 'text', text: m.content || '' },
      ...m.images.map((url) => ({ type: 'image_url', image_url: { url } })),
    ],
  };
}

/**
 * @param {object} [args.extraBody] the model row's `requestOptions` — extra body
 *   fields for gateways whose options are not part of the OpenAI format. Spread
 *   FIRST, so every field below overrides it: a model row can pin an OpenRouter
 *   upstream provider (the only way to ask for its context window) but can never
 *   hijack `model`, `messages` or the streaming flags the SSE route depends on.
 *   `max_tokens` is the useful exception — it is only set here when a caller asked
 *   for a cap, so a row MAY carry one, which is also how you bound OpenRouter's
 *   credit pre-authorization on a thin balance.
 */
export async function streamChat({
  apiKey,
  baseURL,
  apiModel,
  messages,
  system,
  signal,
  onToken,
  maxTokens,
  extraBody,
}) {
  const client = new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) });
  const stream = await client.chat.completions.create(
    {
      ...(safeRequestOptions(extraBody) || {}),
      model: apiModel,
      stream: true,
      // Only set when a caller needs a hard cap (the dashboard's key test asks for
      // a single token). Left unset for chat so each model uses its own default.
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      // Ask OpenAI-compatible APIs to include a usage object in the final chunk.
      stream_options: { include_usage: true },
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...messages.map(toOpenAIMessage),
      ],
    },
    { signal }
  );

  let content = '';
  let usage = null;
  for await (const chunk of stream) {
    if (chunk.usage) {
      usage = {
        inputTokens: chunk.usage.prompt_tokens ?? 0,
        outputTokens: chunk.usage.completion_tokens ?? 0,
        totalTokens: chunk.usage.total_tokens ?? 0,
        reasoningTokens: chunk.usage.completion_tokens_details?.reasoning_tokens ?? 0,
        // A SUBSET of inputTokens, not an addition. OpenAI-compatible vendors
        // cache long prefixes automatically — without reading this back the app
        // bills already-cached tokens at full price and overstates every long chat.
        cachedInputTokens: cachedFromOpenAIUsage(chunk.usage),
        // Also a subset, and disjoint from the one above: the tokens this call put
        // INTO the cache. Filling the cache can cost more than plain input, so
        // ignoring it understates exactly the turns that start a long conversation.
        cacheWriteTokens: cacheWriteFromOpenAIUsage(chunk.usage),
      };
    }
    const delta = chunk.choices?.[0]?.delta?.content || '';
    if (delta) {
      content += delta;
      onToken(delta);
    }
  }
  return { content, usage };
}
