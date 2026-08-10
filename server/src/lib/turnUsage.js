/**
 * Rolling one chat TURN's provider calls up into the single usage record stored
 * on the message.
 *
 * A turn is not always one call. A patch edit can be a patch, then a repair, then
 * a full rewrite, and every one of those is billed. Cost tracking is per message,
 * so they have to add up — reporting only the last call's usage under-reports
 * exactly the turns that went wrong and cost the most.
 *
 * Extracted from the chat route so the arithmetic is testable on its own. It is
 * pure: no request, no database, no provider.
 */
import { estimateImageTokens } from './imageTokens.js';

const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Adds up every call made for one turn. Returns null when there is nothing to
 * report, so "no usage" stays distinguishable from "zero tokens".
 */
export function sumCalls(calls) {
  const items = (Array.isArray(calls) ? calls : []).filter(Boolean);
  if (!items.length) return null;
  const add = (key) => items.reduce((n, u) => n + num(u[key]), 0);
  const reasoning = add('reasoningTokens');
  const cached = add('cachedInputTokens');
  const written = add('cacheWriteTokens');
  const imageIn = add('imageInputTokens');
  const input = add('inputTokens');
  const output = add('outputTokens');
  return {
    inputTokens: input,
    outputTokens: output,
    // Summed like the rest: a repair call re-reads the same prefix, so its hit
    // belongs to the same turn's bill.
    ...(cached ? { cachedInputTokens: cached } : {}),
    // Ditto for the write side — the first call of a turn may fill the cache that
    // its own repair call then reads.
    ...(written ? { cacheWriteTokens: written } : {}),
    ...(imageIn ? { imageInputTokens: imageIn } : {}),
    // A summed figure is estimated if ANY leg was: a total is only as measured as
    // its least measured part.
    ...(imageIn && items.some((u) => u.imageTokensEstimated)
      ? { imageTokensEstimated: true }
      : {}),
    // max, not `||`: when one call reports totalTokens and another doesn't,
    // summing the reported ones alone is a truthy UNDERCOUNT, and the cost shown
    // to the user would be less than the turn actually spent.
    totalTokens: Math.max(add('totalTokens'), input + output),
    ...(reasoning ? { reasoningTokens: reasoning } : {}),
  };
}

/**
 * Fills in image tokens when the provider didn't report any.
 *
 * Google reports the real figure and is left alone — an estimate must never
 * overwrite a measurement, and the two are flagged apart so the UI can say which
 * is which. Keyed on the model's COMPANY rather than its adapter: the
 * OpenAI-compatible vendors share a wire protocol but each ships its own vision
 * encoder, and their counts for one image differ by up to 18%.
 */
export function withImageEstimate(usage, imageUrls, forModel) {
  if (!usage || num(usage.imageInputTokens) > 0) return usage;
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) return usage;
  const estimate = estimateImageTokens(imageUrls, forModel?.company, forModel?.id);
  if (!estimate) return usage;
  return {
    ...usage,
    // Clamped: a subset of the prompt can never exceed it, and an estimate that
    // claimed to be larger than the input would make the breakdown nonsense.
    imageInputTokens: Math.min(estimate, num(usage.inputTokens) || estimate),
    imageTokensEstimated: true,
  };
}
