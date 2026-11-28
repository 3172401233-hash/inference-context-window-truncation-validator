import { PairRepairMode, RiskSeverity, truncateConversation } from './truncator.js';

export function hasHighRisk(report) {
  return report.risks.some((risk) => risk.severity === RiskSeverity.HIGH);
}

export function summarizeDropped(dropped, { ratio = 0.2, minTokens = 8 } = {}) {
  const droppedTokens = dropped.reduce((sum, message) => sum + message.tokens, 0);
  const summaryTokens = Math.max(minTokens, Math.ceil(droppedTokens * ratio));
  const roles = [...new Set(dropped.map((message) => message.role))].join(',');
  return {
    id: 'summary-of-dropped',
    role: 'system',
    tokens: summaryTokens,
    content: `[摘要] 压缩了 ${dropped.length} 条被截断消息(角色: ${roles}，原 ${droppedTokens} tokens)`,
    summarizedFrom: dropped.map((message) => message.id),
  };
}

function nextAttemptRequest(request, report, attemptIndex) {
  const strategy = { ...request.strategy };
  if (attemptIndex === 1) {
    strategy.pairRepair = PairRepairMode.RESTORE_PAIRS;
    return { ...request, strategy };
  }
  if (attemptIndex === 2) {
    strategy.pairRepair = PairRepairMode.DROP_ORPHANS;
    return { ...request, strategy };
  }
  if (attemptIndex === 3) {
    const lost = [...report.dropped, ...report.repairedAway];
    const summary = summarizeDropped(lost.length > 0 ? lost : request.messages.slice(0, 1));
    return {
      ...request,
      strategy,
      messages: [summary, ...request.messages],
    };
  }
  const protectRecent = Math.max(0, (strategy.protectRecent ?? 0) - 1);
  return { ...request, strategy: { ...strategy, protectRecent } };
}

export function runRequestWithRetries(request, { maxRetries = 3 } = {}) {
  const attempts = [];
  let current = request;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const report = truncateConversation(current);
    attempts.push({ attempt, request: current, report });
    if (!hasHighRisk(report) || attempt === maxRetries) {
      return {
        recovered: !hasHighRisk(report),
        attempts,
        final: report,
      };
    }
    current = nextAttemptRequest(request, report, attempt + 1);
  }
  return { recovered: false, attempts, final: attempts[attempts.length - 1].report };
}
