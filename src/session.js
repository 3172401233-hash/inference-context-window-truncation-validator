import { normalizeMessages } from './messages.js';
import { runRequestWithRetries } from './retry.js';

export function simulateSession(input) {
  const {
    turns,
    systemPrompt = null,
    windowCapacity,
    reserveForOutput = 0,
    strategy = {},
    maxRetries = 3,
  } = input;
  if (!Array.isArray(turns) || turns.length === 0) {
    throw new TypeError('turns 必须是非空数组');
  }

  let history = [];
  const requests = [];
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const incoming = normalizeMessages(turns[turnIndex].messages ?? []).map((message, offset) => ({
      ...message,
      id: `t${turnIndex}-${message.id ?? offset}`,
    }));
    history = [...history, ...incoming];
    const outcome = runRequestWithRetries(
      { messages: history, systemPrompt, windowCapacity, reserveForOutput, strategy },
      { maxRetries },
    );
    requests.push({
      turn: turnIndex,
      attempts: outcome.attempts.length,
      recovered: outcome.recovered,
      retained: outcome.final.retained.map((message) => message.id),
      dropped: outcome.final.dropped.map((message) => message.id),
      incompleteToolCalls: outcome.final.incompleteToolCalls,
      risks: outcome.final.risks.map((risk) => ({ code: risk.code, severity: risk.severity })),
      recovery: outcome.final.recovery.map((item) => item.action),
      tokenUsage: outcome.final.tokenUsage,
    });
    history = outcome.final.retained;
  }
  return { requests, finalHistory: history };
}
