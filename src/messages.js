export const Roles = Object.freeze({
  SYSTEM: 'system',
  USER: 'user',
  ASSISTANT: 'assistant',
  TOOL: 'tool',
});

export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

export function normalizeMessage(message, index) {
  if (!message || typeof message !== 'object') {
    throw new TypeError(`消息 #${index} 不是对象`);
  }
  const role = message.role;
  if (!Object.values(Roles).includes(role)) {
    throw new TypeError(`消息 #${index} 的 role 非法: ${role}`);
  }
  let tokens = message.tokens;
  if (tokens === undefined || tokens === null) {
    tokens = estimateTokens(message.content ?? '');
    if (Array.isArray(message.toolCalls)) {
      tokens += message.toolCalls.reduce(
        (sum, call) => sum + estimateTokens(call.name ?? '') + estimateTokens(call.arguments ?? ''),
        0,
      );
    }
  }
  if (!Number.isFinite(tokens) || tokens < 0) {
    throw new TypeError(`消息 #${index} 的 tokens 非法: ${tokens}`);
  }
  const normalized = {
    id: message.id ?? `m${index}`,
    role,
    tokens,
    content: message.content ?? '',
  };
  if (Array.isArray(message.toolCalls)) {
    normalized.toolCalls = message.toolCalls.map((call, callIndex) => {
      if (!call.id) throw new TypeError(`消息 #${index} 的第 ${callIndex} 个工具调用缺少 id`);
      return {
        id: call.id,
        name: call.name ?? 'unknown',
        arguments: call.arguments ?? '',
      };
    });
  }
  if (message.toolCallId !== undefined) {
    normalized.toolCallId = message.toolCallId;
  }
  return normalized;
}

export function normalizeMessages(messages) {
  if (!Array.isArray(messages)) throw new TypeError('messages 必须是数组');
  return messages.map((message, index) => normalizeMessage(message, index));
}
