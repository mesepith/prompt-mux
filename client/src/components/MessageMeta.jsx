import { ArrowDown, ArrowUp, Coins, Image as ImageIcon, Save, Sigma, Zap } from 'lucide-react';
import { useStore } from '../store/useStore.js';
import { formatCost, formatTokens, formatTokensFull, messageCost, splitInput } from '../lib/usage.js';

function UsageTable({ usage, model }) {
  if (!usage) return null;
  const total = usage.totalTokens ?? (usage.inputTokens || 0) + (usage.outputTokens || 0);
  // Cache hits are part of Input, so they get their own row at their own rate
  // rather than being folded in — otherwise the arithmetic in this table wouldn't
  // add up to the cost shown beside it.
  const { fullPrice, cachePrice, writePrice } = splitInput(usage);
  const cachedRate =
    typeof model?.price?.cachedIn === 'number' ? model.price.cachedIn : model?.price?.in;
  const writeRate =
    typeof model?.price?.cacheWrite === 'number' ? model.price.cacheWrite : model?.price?.in;
  const rows = [
    {
      label: cachePrice > 0 || writePrice > 0 ? 'Input (new)' : 'Input',
      tokens: fullPrice,
      rate: model?.price?.in,
      subtotal: model?.price ? (fullPrice * model.price.in) / 1e6 : null,
    },
    ...(cachePrice > 0
      ? [
          {
            label: 'Input (cached)',
            tokens: cachePrice,
            rate: cachedRate,
            subtotal: model?.price ? (cachePrice * cachedRate) / 1e6 : null,
          },
        ]
      : []),
    ...(writePrice > 0
      ? [
          {
            // Charged at a PREMIUM, not a discount — this is the turn that fills
            // the cache so the later ones can be cheap.
            label: 'Input (cache write)',
            tokens: writePrice,
            rate: writeRate,
            subtotal: model?.price ? (writePrice * writeRate) / 1e6 : null,
          },
        ]
      : []),
    // Last of the input rows, and deliberately so: images cut ACROSS the three
    // rates above rather than sitting inside any one of them. Directly under
    // "Input (new)" it read as a subdivision of that row, which it can exceed on a
    // cached turn.
    ...(usage.imageInputTokens > 0
      ? [
          {
            // "≈" whenever the figure is our own estimate rather than the
            // provider's count. Only Google reports it; presenting a guess in the
            // same style as a measurement would be the actual bug here.
            label: usage.imageTokensEstimated ? 'of input, images (est.)' : 'of input, images',
            tokens: usage.imageInputTokens,
            approx: Boolean(usage.imageTokensEstimated),
            rate: model?.price?.in,
            subtotal: null, // already inside the Input rows above — never re-billed
          },
        ]
      : []),
    {
      label: 'Output',
      tokens: usage.outputTokens,
      rate: model?.price?.out,
      subtotal: model?.price ? (usage.outputTokens * model.price.out) / 1e6 : null,
    },
  ];
  return (
    <table className="w-full text-[11px] tabular-nums">
      <tbody>
        {rows.map((r) => (
          <tr key={r.label} className="border-t border-white/[0.06] text-zinc-400">
            <td className="py-1.5">{r.label}</td>
            <td className="py-1.5 text-right text-zinc-200">
              {r.approx ? '≈' : ''}
              {formatTokensFull(r.tokens)}
            </td>
            <td className="py-1.5 text-right">{r.rate != null ? `$${r.rate}` : '—'}</td>
            <td className="py-1.5 text-right text-zinc-200">
              {r.subtotal != null ? formatCost(r.subtotal) : '—'}
            </td>
          </tr>
        ))}
        {usage.reasoningTokens > 0 && (
          <tr className="border-t border-white/[0.06] text-zinc-500">
            <td className="py-1.5" colSpan={2}>
              of which reasoning
            </td>
            <td className="py-1.5 text-right" colSpan={2}>
              {formatTokensFull(usage.reasoningTokens)}
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

function ModelHeader({ model, company, label }) {
  return (
    <div className="flex items-start gap-2.5">
      <span
        className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full"
        style={{ backgroundColor: company?.color || '#71717a' }}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-xs font-semibold text-zinc-100">
            {model?.name || 'Unknown model'}
          </span>
          <span className="shrink-0 text-[10px] text-zinc-500">{label}</span>
        </div>
        {model?.apiModel && (
          <div className="mt-0.5 font-mono text-[10px] text-zinc-500">{model.apiModel}</div>
        )}
      </div>
    </div>
  );
}

/**
 * Footer under every assistant message: model identity + token usage + cost.
 * Two-model image flow shows BOTH models (image understanding + reply) with
 * combined totals in the pill and per-model sections on hover.
 */
export default function MessageMeta({ message, isStreaming = false }) {
  const { modelById, companyForModel } = useStore();
  const model = modelById(message.modelId);
  const company = companyForModel(message.modelId);
  const visionModel = message.visionUsage ? modelById(message.visionUsage.modelId) : null;
  const visionCompany = message.visionUsage ? companyForModel(message.visionUsage.modelId) : null;
  const usage = message.usage;
  const visionUsage = message.visionUsage;
  if (!model && !usage) return null;

  const mainTotal = usage ? usage.totalTokens ?? (usage.inputTokens || 0) + (usage.outputTokens || 0) : 0;
  const visionTotal = visionUsage
    ? visionUsage.totalTokens ?? (visionUsage.inputTokens || 0) + (visionUsage.outputTokens || 0)
    : 0;
  const total = mainTotal + visionTotal;

  const mainCost = messageCost(usage, model);
  const visionCost = messageCost(visionUsage, visionModel);
  const cost = mainCost != null || visionCost != null ? (mainCost || 0) + (visionCost || 0) : null;
  const costStr = formatCost(cost);

  // Prompt-cache hits across both calls. `hasCacheRate` decides whether the saving
  // is real or merely reported: without price.cachedIn the hit is billed at the full
  // rate, and saying so is more use than hiding it.
  const cachedTokens =
    splitInput(usage).cachePrice + splitInput(visionUsage).cachePrice;
  const hasCacheRate = typeof model?.price?.cachedIn === 'number';
  // The other half of caching, and the half nobody expects: the turn that FILLS
  // the cache is charged a premium. Shown in amber rather than green because it is
  // a cost, not a saving.
  const writtenTokens =
    splitInput(usage).writePrice + splitInput(visionUsage).writePrice;
  const hasWriteRate = typeof model?.price?.cacheWrite === 'number';
  // Images are billed as ordinary input tokens, but they are a big enough slice of
  // a prompt to be worth calling out on the pill rather than only on hover.
  const imageTokens = (usage?.imageInputTokens || 0) + (visionUsage?.imageInputTokens || 0);
  const imageEstimated = Boolean(usage?.imageTokensEstimated || visionUsage?.imageTokensEstimated);
  const liveTokens = isStreaming ? Math.ceil(message.content.length / 4) : 0;

  return (
    <div className="group relative mt-2.5 inline-block">
      {/* Pill */}
      <div className="flex cursor-default items-center gap-2.5 rounded-full border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 text-[11px] font-medium tabular-nums text-zinc-500 transition-colors group-hover:border-indigo-500/30 group-hover:text-zinc-300">
        <span className="flex items-center gap-1.5 text-zinc-400">
          <span
            className={`h-1.5 w-1.5 rounded-full ${isStreaming ? 'animate-pulse' : ''}`}
            style={{ backgroundColor: company?.color || '#71717a' }}
          />
          {model?.name || message.modelId}
        </span>
        {visionModel && (
          <span className="flex items-center gap-1 text-zinc-500" title={`Images analyzed by ${visionModel.name}`}>
            <ImageIcon size={11} style={{ color: visionCompany?.color || '#71717a' }} />
            {visionModel.name}
          </span>
        )}

        {isStreaming && liveTokens > 10 && (
          <span className="flex items-center gap-1 border-l border-white/10 pl-2.5 text-indigo-300/80">
            ~{formatTokens(liveTokens)} tok
          </span>
        )}

        {!isStreaming && usage && (
          <>
            <span className="flex items-center gap-1 border-l border-white/10 pl-2.5" title="Input tokens">
              <ArrowUp size={11} className="text-sky-400/80" />
              {formatTokens((usage.inputTokens || 0) + (visionUsage?.inputTokens || 0))}
            </span>
            {/* On the pill, not only in the hover card: a cache hit is the main
                reason a long chat costs less than its token count suggests, and it
                is invisible if you have to know to hover to find it. */}
            {cachedTokens > 0 && (
              <span
                className="flex items-center gap-1 text-emerald-400/80"
                title={
                  hasCacheRate
                    ? `${formatTokensFull(cachedTokens)} of the input was served from the provider's cache, billed at the cheaper cached rate`
                    : `${formatTokensFull(cachedTokens)} of the input was cached by the provider, but this model has no cached-input price set — billed at the full rate. Set it in the admin Models editor to see the real saving.`
                }
              >
                <Zap size={11} />
                {formatTokens(cachedTokens)} cached
                {!hasCacheRate && <span className="text-amber-400/80">*</span>}
              </span>
            )}
            {writtenTokens > 0 && (
              <span
                className="flex items-center gap-1 text-amber-400/80"
                title={
                  hasWriteRate
                    ? `${formatTokensFull(writtenTokens)} of the input was written into the provider's cache, billed at the higher cache-write rate. Later turns that reuse it are charged the cheap cached rate instead.`
                    : `${formatTokensFull(writtenTokens)} of the input was written into the provider's cache. This model has no cache-write price set, so it is billed at the normal input rate here — the real charge may be higher. Set it in the admin Models editor.`
                }
              >
                <Save size={11} />
                {formatTokens(writtenTokens)} written
                {!hasWriteRate && <span className="text-amber-400/80">*</span>}
              </span>
            )}
            {imageTokens > 0 && (
              <span
                className="flex items-center gap-1 text-sky-300/80"
                title={
                  imageEstimated
                    ? `About ${formatTokensFull(imageTokens)} of the input tokens were the attached image(s). This provider does not report the figure, so it is estimated from the image dimensions — the real number is usually within a few percent. Images are billed as ordinary input tokens, not charged separately.`
                    : `${formatTokensFull(imageTokens)} of the input tokens were the attached image(s), as reported by the provider. Images are billed as ordinary input tokens, not charged separately.`
                }
              >
                <ImageIcon size={11} />
                {imageEstimated ? '≈' : ''}
                {formatTokens(imageTokens)} image
              </span>
            )}
            <span className="flex items-center gap-1" title="Output tokens">
              <ArrowDown size={11} className="text-violet-400/80" />
              {formatTokens((usage.outputTokens || 0) + (visionUsage?.outputTokens || 0))}
            </span>
            <span className="flex items-center gap-1" title="Total tokens">
              <Sigma size={11} />
              {formatTokens(total)}
            </span>
            {costStr && (
              <span className="flex items-center gap-1 font-semibold text-emerald-400/90" title="Estimated cost">
                <Coins size={11} />
                {costStr}
              </span>
            )}
          </>
        )}
      </div>

      {/* Hover detail card */}
      <div className="pointer-events-none absolute bottom-full left-0 z-40 mb-2 w-80 translate-y-1 rounded-xl border border-white/10 bg-surface-800 p-3.5 opacity-0 shadow-2xl shadow-black/60 transition-all duration-150 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100">
        {/* Image model section (two-model flow) */}
        {visionUsage && (
          <div className="mb-3">
            <ModelHeader model={visionModel} company={visionCompany} label="image understanding" />
            <div className="mt-1.5">
              <UsageTable usage={visionUsage} model={visionModel} />
            </div>
          </div>
        )}

        {/* Reply model section */}
        <div className={visionUsage ? 'border-t border-white/10 pt-2.5' : ''}>
          <ModelHeader
            model={model}
            company={company}
            label={company?.name.replace(' (no key needed)', '') || ''}
          />
          {model?.tagline && (
            <p className="mb-1 mt-1 pl-5 text-[11px] leading-4 text-zinc-400">{model.tagline}</p>
          )}
          {usage ? (
            <div className="mt-1.5">
              <UsageTable usage={usage} model={model} />
            </div>
          ) : (
            <p className="mt-1.5 pl-5 text-[10px] leading-4 text-zinc-600">
              {isStreaming ? 'Generating… usage appears when the reply completes.' : 'No usage data recorded for this message.'}
            </p>
          )}
        </div>

        {/* Grand total */}
        {(usage || visionUsage) && (
          <div className="mt-2 flex items-center justify-between border-t border-white/10 pt-2 text-[11px] font-semibold text-zinc-200 tabular-nums">
            <span>Total · {formatTokensFull(total)} tokens</span>
            <span className="text-emerald-400">{costStr || '—'}</span>
          </div>
        )}

        {usage && !model?.price && !visionUsage && (
          <p className="mt-1.5 text-[10px] leading-4 text-zinc-600">
            No price data for this model — an admin can set it in the dashboard to see cost estimates.
          </p>
        )}
        {(usage || visionUsage) && (
          <p className="mt-1.5 text-[10px] text-zinc-600">
            Provider-reported usage, priced at this model's rates
            {imageEstimated ? '. Image tokens are estimated from the image size' : ''}.
          </p>
        )}
      </div>
    </div>
  );
}
