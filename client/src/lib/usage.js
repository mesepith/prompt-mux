/** Token/cost formatting helpers for the usage badges. */

/** 1234 -> "1,234" (full, for the breakdown card) */
export function formatTokensFull(n) {
  return n == null ? '—' : n.toLocaleString('en-US');
}

/** 1234 -> "1.2k", 45200 -> "45k", 1200000 -> "1.2M" (compact, for pills) */
export function formatTokens(n) {
  if (n == null) return '—';
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

/** Cost in USD -> "$0.0034" style string. Returns null when unknown. */
export function formatCost(usd) {
  if (usd == null) return null;
  if (usd === 0) return '$0';
  if (usd < 0.0001) return '<$0.0001';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * Splits input tokens into the three rates they can bill at.
 *
 * Both `cachedInputTokens` (read back out of the cache) and `cacheWriteTokens`
 * (put INTO it on this call) are SUBSETS of `inputTokens` and are disjoint from
 * each other — the adapters normalize every vendor's shape to that — so the three
 * parts always add back up to the real prompt size.
 *
 * Clamping is not defensive tidiness: a provider reporting either subset larger
 * than the prompt would otherwise produce a negative fresh count, which reads as a
 * credit on the bill. Reads are clamped to the prompt, writes to what remains.
 */
export function splitInput(usage) {
  const input = usage?.inputTokens || 0;
  const cached = Math.min(Math.max(usage?.cachedInputTokens || 0, 0), input);
  const written = Math.min(Math.max(usage?.cacheWriteTokens || 0, 0), input - cached);
  return { fullPrice: input - cached - written, cachePrice: cached, writePrice: written };
}

/**
 * Estimated cost of one message. model.price = USD per 1M tokens
 * { in, out, cachedIn, cacheWrite }. Returns null when the model has no price data.
 *
 * Cache READS are billed at `cachedIn` when the model has that rate — without it,
 * a long chat is quoted at full price for history the vendor already cached and
 * charged a tenth for. When `cachedIn` is unknown, cached tokens fall back to the
 * full rate: overstating is safer than inventing a discount.
 *
 * Cache WRITES go the other way — vendors charge a premium (not a discount) to fill
 * the cache — so an unknown `cacheWrite` falls back to the base input rate, making
 * the quote a floor rather than a fiction. Messages stored before cache writes were
 * captured have no `cacheWriteTokens` at all, so they price exactly as they used to.
 */
export function messageCost(usage, model) {
  if (!usage || !model?.price) return null;
  const { fullPrice, cachePrice, writePrice } = splitInput(usage);
  const cachedRate =
    typeof model.price.cachedIn === 'number' ? model.price.cachedIn : model.price.in;
  const writeRate =
    typeof model.price.cacheWrite === 'number' ? model.price.cacheWrite : model.price.in;
  return (
    (fullPrice * model.price.in +
      cachePrice * cachedRate +
      writePrice * writeRate +
      usage.outputTokens * model.price.out) /
    1e6
  );
}
