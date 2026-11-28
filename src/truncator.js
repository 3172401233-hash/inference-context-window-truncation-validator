import { Roles, normalizeMessages } from './messages.js';

export const RiskSeverity = Object.freeze({
  INFO: 'info',
  WARNING: 'warning',
  HIGH: 'high',
});

export const PairRepairMode = Object.freeze({
  NONE: 'none',
  DROP_ORPHANS: 'drop-orphans',
  RESTORE_PAIRS: 'restore-pairs',
});

export function normalizeStrategy(strategy = {}) {
  return {
    name: strategy.name ?? 'truncate-oldest',
    protectSystem: strategy.protectSystem ?? true,
    protectRecent: strategy.protectRecent ?? 0,
    pairRepair: strategy.pairRepair ?? PairRepairMode.DROP_ORPHANS,
  };
}

function collectPairs(messages) {
  const callsById = new Map();
  const resultsByCallId = new Map();
  for (const message of messages) {
    if (message.role === Roles.ASSISTANT && Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) {
        callsById.set(call.id, { call, message });
      }
    }
    if (message.role === Roles.TOOL && message.toolCallId !== undefined) {
      if (!resultsByCallId.has(message.toolCallId)) {
        resultsByCallId.set(message.toolCallId, []);
      }
      resultsByCallId.get(message.toolCallId).push(message);
    }
  }
  return { callsById, resultsByCallId };
}

export function findIncompleteToolCalls(messages) {
  const { callsById, resultsByCallId } = collectPairs(messages);
  const incomplete = [];
  for (const [callId, { call, message }] of callsById) {
    if (!resultsByCallId.has(callId)) {
      incomplete.push({
        kind: 'dangling-tool-call',
        callId,
        name: call.name,
        assistantMessageId: message.id,
        detail: `工具调用 ${call.name}(${callId}) 的结果消息缺失`,
      });
    }
  }
  for (const [callId, results] of resultsByCallId) {
    if (!callsById.has(callId)) {
      for (const result of results) {
        incomplete.push({
          kind: 'orphan-tool-result',
          callId,
          toolMessageId: result.id,
          detail: `工具结果 ${result.id} 对应的调用消息已被丢弃`,
        });
      }
    }
  }
  return incomplete;
}

function messageOrderKey(message) {
  const numeric = Number(String(message.id).replace(/^m/, ''));
  return Number.isFinite(numeric) ? numeric : 0;
}

function isPairMessage(message) {
  return (
    message.role === Roles.TOOL ||
    (message.role === Roles.ASSISTANT && Array.isArray(message.toolCalls) && message.toolCalls.length > 0)
  );
}

function repairPairs(retained, dropped, budgetLeft, mode, protectedIds) {
  if (mode === PairRepairMode.NONE) {
    return { retained: [...retained], dropped: [...dropped], removed: [], restored: [], remaining: budgetLeft };
  }

  if (mode === PairRepairMode.DROP_ORPHANS) {
    const incomplete = findIncompleteToolCalls(retained);
    const orphanResultIds = new Set(
      incomplete.filter((item) => item.kind === 'orphan-tool-result').map((item) => item.toolMessageId),
    );
    const danglingCallIds = new Set(
      incomplete.filter((item) => item.kind === 'dangling-tool-call').map((item) => item.callId),
    );
    const finalRetained = [];
    const removed = [];
    let remaining = budgetLeft;
    for (const message of retained) {
      const isOrphanResult = message.role === Roles.TOOL && orphanResultIds.has(message.id);
      const isDanglingCaller =
        message.role === Roles.ASSISTANT &&
        Array.isArray(message.toolCalls) &&
        message.toolCalls.some((call) => danglingCallIds.has(call.id));
      if (isOrphanResult || isDanglingCaller) {
        removed.push(message);
        remaining += message.tokens;
      } else {
        finalRetained.push(message);
      }
    }
    return { retained: finalRetained, dropped: [...dropped], removed, restored: [], remaining };
  }

  if (mode === PairRepairMode.RESTORE_PAIRS) {
    const repaired = [...retained];
    const keptDropped = [];
    const restored = [];
    const evicted = [];
    let remaining = budgetLeft;
    const incomplete = findIncompleteToolCalls(repaired);
    const neededCallIds = new Set(incomplete.map((item) => item.callId));
    const isNeeded = (message) =>
      (message.role === Roles.TOOL &&
        message.toolCallId !== undefined &&
        neededCallIds.has(message.toolCallId)) ||
      (message.role === Roles.ASSISTANT &&
        Array.isArray(message.toolCalls) &&
        message.toolCalls.some((call) => neededCallIds.has(call.id)));

    for (const message of dropped) {
      if (!isNeeded(message)) {
        keptDropped.push(message);
        continue;
      }
      if (message.tokens > remaining) {
        for (let index = 0; index < repaired.length && message.tokens > remaining; index += 1) {
          const victim = repaired[index];
          if (protectedIds.has(victim.id) || isPairMessage(victim) || isNeeded(victim)) continue;
          repaired.splice(index, 1);
          index -= 1;
          evicted.push(victim);
          remaining += victim.tokens;
        }
      }
      if (message.tokens <= remaining) {
        repaired.push(message);
        restored.push(message);
        remaining -= message.tokens;
      } else {
        keptDropped.push(message);
      }
    }
    repaired.sort((a, b) => messageOrderKey(a) - messageOrderKey(b));
    return {
      retained: repaired,
      dropped: [...keptDropped, ...evicted],
      removed: evicted,
      restored,
      remaining,
    };
  }

  throw new TypeError(`未知的配对修复模式: ${mode}`);
}

export function truncateConversation(input) {
  const {
    messages: rawMessages,
    systemPrompt = null,
    windowCapacity,
    reserveForOutput = 0,
  } = input;
  if (!Number.isFinite(windowCapacity) || windowCapacity <= 0) {
    throw new TypeError(`windowCapacity 非法: ${windowCapacity}`);
  }
  const strategy = normalizeStrategy(input.strategy);
  const messages = normalizeMessages(rawMessages);

  const systemTokens =
    systemPrompt === null
      ? 0
      : typeof systemPrompt === 'number'
        ? systemPrompt
        : (systemPrompt.tokens ?? 0);
  const budget = windowCapacity - reserveForOutput - (strategy.protectSystem ? systemTokens : 0);

  const risks = [];
  if (budget < 0) {
    risks.push({
      code: 'system-prompt-exceeds-window',
      severity: RiskSeverity.HIGH,
      detail: `系统提示(${systemTokens})与输出预留(${reserveForOutput})已超过窗口容量(${windowCapacity})`,
    });
  }

  const protectedCount = Math.min(strategy.protectRecent, messages.length);
  const protectedStart = messages.length - protectedCount;
  const protectedMessages = messages.slice(protectedStart);
  const protectedIds = new Set(protectedMessages.map((message) => message.id));
  const candidates = messages.slice(0, protectedStart);
  const protectedTokens = protectedMessages.reduce((sum, message) => sum + message.tokens, 0);

  if (protectedTokens > budget && budget >= 0) {
    risks.push({
      code: 'protected-recent-exceeds-budget',
      severity: RiskSeverity.HIGH,
      detail: `受保护的最近 ${protectedCount} 条消息共 ${protectedTokens} tokens，超过可用预算 ${budget}`,
    });
  }

  let used = Math.min(protectedTokens, Math.max(budget, 0));
  const keptCandidates = [];
  const dropped = [];
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const message = candidates[index];
    if (used + message.tokens <= budget) {
      keptCandidates.unshift(message);
      used += message.tokens;
    } else {
      dropped.unshift(message);
    }
  }

  const retainedBeforeRepair = [...keptCandidates, ...protectedMessages];
  const remaining = Math.max(budget - used, 0);
  const repair = repairPairs(retainedBeforeRepair, dropped, remaining, strategy.pairRepair, protectedIds);

  const incompleteToolCalls = findIncompleteToolCalls(repair.retained);
  if (incompleteToolCalls.length > 0) {
    risks.push({
      code: 'broken-tool-chain',
      severity: RiskSeverity.HIGH,
      detail: `保留的消息中存在 ${incompleteToolCalls.length} 个不完整的工具调用/结果配对`,
      items: incompleteToolCalls,
    });
  }

  const lostMessages = [...repair.dropped, ...repair.removed];
  const lostToolResults = lostMessages.filter((message) => message.role === Roles.TOOL);
  if (lostToolResults.length > 0) {
    risks.push({
      code: 'tool-output-loss',
      severity: RiskSeverity.WARNING,
      detail: `${lostToolResults.length} 条工具结果(${lostToolResults.reduce((sum, m) => sum + m.tokens, 0)} tokens)被丢弃，生成可能引用不到这些事实`,
      items: lostToolResults.map((message) => message.id),
    });
  }

  if (lostMessages.length > 0) {
    const lostTokens = lostMessages.reduce((sum, message) => sum + message.tokens, 0);
    risks.push({
      code: 'context-loss',
      severity: RiskSeverity.WARNING,
      detail: `${lostMessages.length} 条历史消息(${lostTokens} tokens)被截断，早期事实可能丢失`,
      items: lostMessages.map((message) => message.id),
    });
  }

  const retainedTokens = repair.retained.reduce((sum, message) => sum + message.tokens, 0);
  const totalUsed = retainedTokens + (strategy.protectSystem ? systemTokens : 0) + reserveForOutput;

  return {
    strategy,
    retained: repair.retained,
    dropped: repair.dropped,
    repairedAway: repair.removed,
    restored: repair.restored,
    incompleteToolCalls,
    tokenUsage: {
      system: strategy.protectSystem ? systemTokens : 0,
      messages: retainedTokens,
      reserveForOutput,
      total: totalUsed,
      capacity: windowCapacity,
      fits: totalUsed <= windowCapacity,
    },
    risks,
    recovery: suggestRecovery(risks, strategy),
  };
}

export function suggestRecovery(risks, strategy) {
  const suggestions = [];
  const codes = new Set(risks.map((risk) => risk.code));
  if (codes.has('broken-tool-chain')) {
    suggestions.push({
      action: 'repair-tool-pairs',
      detail: '启用 drop-orphans 移除孤儿工具结果/悬空调用，或 restore-pairs 在预算内回补配对消息',
    });
    suggestions.push({
      action: 'reissue-tool-calls',
      detail: '对结果已丢失的工具调用重新执行，以最新结果替换被截断的历史',
    });
  }
  if (codes.has('tool-output-loss') || codes.has('context-loss')) {
    suggestions.push({
      action: 'summarize-dropped',
      detail: '将被丢弃的消息压缩为一条摘要消息重新注入，保留关键事实',
    });
    suggestions.push({
      action: 'pin-critical-facts',
      detail: '把生成所依赖的事实写入受保护的系统提示或最近消息，避免被截断',
    });
  }
  if (codes.has('protected-recent-exceeds-budget') || codes.has('system-prompt-exceeds-window')) {
    suggestions.push({
      action: 'shrink-protected-set',
      detail: `减少 protectRecent(当前 ${strategy.protectRecent})或缩短系统提示/输出预留`,
    });
  }
  if (suggestions.length === 0) {
    suggestions.push({ action: 'none', detail: '当前请求无需恢复动作' });
  }
  return suggestions;
}
