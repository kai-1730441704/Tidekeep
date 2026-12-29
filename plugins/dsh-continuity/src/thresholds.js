const DEFAULT_THRESHOLD_RATIO = 0.80;
const DEFAULT_HEADROOM_TOKENS = 65_536;

export function thresholds({ contextWindow, reservedCompletionTokens = 0,
  headroomTokens = DEFAULT_HEADROOM_TOKENS, thresholdRatio = DEFAULT_THRESHOLD_RATIO }) {
  if (![contextWindow, reservedCompletionTokens, headroomTokens].every(Number.isSafeInteger)
      || contextWindow <= 0 || reservedCompletionTokens < 0 || headroomTokens < 0
      || !(thresholdRatio > 0 && thresholdRatio <= 1)) return;
  const messageBudget = contextWindow - reservedCompletionTokens;
  const pressureBudget = messageBudget - headroomTokens;
  if (pressureBudget <= 0) return;
  const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget));
  if (thresholdTokens < 1) return;
  return { contextWindow, reservedCompletionTokens, headroomTokens, thresholdRatio, messageBudget, pressureBudget,
    thresholdTokens, softTokens: Math.floor(thresholdTokens * 0.80), hardTokens: Math.floor(thresholdTokens * 0.96) };
}

export async function measurePressure({ agent, signal, tokenMeter, llm, policy = {}, v4Host = false }) {
  const header = agent.session.requestHeader?.()?.config;
  const route = header?.provider && header?.model ? header : agent.options;
  if (!route?.provider || !route?.model || !tokenMeter?.measure || !llm?.resolveModelInfo) return;
  const { provider, model } = route;
  const { totalTokens: currentTokens } = tokenMeter.measure(agent.session);
  if (!Number.isFinite(currentTokens) || currentTokens < 0) return;
  const info = await llm.resolveModelInfo(provider, model, signal);
  const modelPolicy = policy?.modelPolicies?.find((entry) => entry.provider === provider && entry.model === model);
  const v4Policy = Boolean(v4Host) || (typeof policy === 'object' && policy !== null && (
    'quoteBeforeSummary' in policy || 'includeFailedToolCalls' in policy
    || 'summaryToolResultLimits' in policy || 'maxSummaryOmissions' in policy
  ));
  const budget = thresholds({
    contextWindow: info?.context?.contextWindow,
    reservedCompletionTokens: v4Policy ? 0 : (route.maxTokens ?? info?.defaultMaxTokens ?? 0),
    thresholdRatio: modelPolicy?.thresholdRatio ?? policy?.thresholdRatio ?? (v4Policy ? 0.90 : undefined),
    headroomTokens: modelPolicy?.headroomTokens ?? policy?.headroomTokens ?? (v4Policy ? 32_768 : undefined),
  });
  if (budget) return { ...budget, provider, model, currentTokens };
}
