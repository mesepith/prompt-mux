/**
 * Reading cache-hit token counts back out of a provider's usage object.
 *
 * Prompt caching is what stops a long chat from paying full price to re-read its
 * own history every turn — measured on a real chat here, 53% of all input tokens
 * paid for were text already sent in an earlier turn.
 *
 * Every vendor reports the hit under a different name, and this app routes on
 * `company.adapter` precisely so a new OpenAI-compatible vendor needs no code
 * (AGENTS.md). So this sniffs the known shapes rather than switching on who the
 * company is:
 *
 *   OpenAI / Qwen / Mistral / GLM   usage.prompt_tokens_details.cached_tokens
 *   DeepSeek                        usage.prompt_cache_hit_tokens
 *   some gateways                   usage.cached_tokens
 *   Anthropic                       usage.cache_read_input_tokens (handled in its adapter)
 *   Google                          usageMetadata.cachedContentTokenCount (ditto)
 *
 * A vendor that reports nothing simply yields 0, which prices exactly as before —
 * so adding a field name here can only ever make a bill more accurate.
 */

const num = (value) => (typeof value === 'number' && value > 0 ? Math.round(value) : 0);

/** Cached (already-seen) prompt tokens in an OpenAI-compatible usage object. */
export function cachedFromOpenAIUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return (
    num(usage.prompt_tokens_details?.cached_tokens) ||
    num(usage.prompt_cache_hit_tokens) ||
    num(usage.cached_tokens) ||
    num(usage.promptTokensDetails?.cachedTokens) ||
    0
  );
}

/**
 * Tokens written INTO the cache on this call, in an OpenAI-compatible usage object.
 *
 * Measured on gpt-5.6-sol: a first call reported
 * `prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 30510 }` and the
 * repeat reported `{ cached_tokens: 30503, cache_write_tokens: 7 }`, with
 * prompt_tokens identical both times — so reads and writes are disjoint subsets of
 * the prompt, not additions to it.
 *
 * Writes are the part of caching nobody sees: the turn that FILLS the cache can be
 * charged a premium over ordinary input, so a chat looks cheaper than it billed
 * unless this is counted. Vendors that don't report it yield 0 and price exactly as
 * before.
 */
export function cacheWriteFromOpenAIUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return (
    num(usage.prompt_tokens_details?.cache_write_tokens) ||
    num(usage.prompt_tokens_details?.cache_creation_tokens) ||
    num(usage.cache_write_tokens) ||
    num(usage.promptTokensDetails?.cacheWriteTokens) ||
    0
  );
}

/**
 * Splits input tokens into the three rates they can bill at: fresh, cache-read and
 * cache-write. Kept here so the client badge, the admin report and any future
 * consumer agree.
 *
 * Both `cachedInputTokens` and `cacheWriteTokens` are SUBSETS of `inputTokens` —
 * never additions — and are disjoint from each other, so the three parts always add
 * back up to the true prompt size. That invariant is enforced rather than assumed:
 * reads are clamped to the prompt and writes to whatever is left, so a vendor
 * over-reporting either one can never produce a negative fresh count (which would
 * show up as a credit on someone's bill).
 */
export function billableInput(usage) {
  const input = num(usage?.inputTokens);
  const cached = Math.min(num(usage?.cachedInputTokens), input);
  const written = Math.min(num(usage?.cacheWriteTokens), input - cached);
  return { fullPrice: input - cached - written, cachePrice: cached, writePrice: written };
}
