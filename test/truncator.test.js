import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PairRepairMode,
  findIncompleteToolCalls,
  truncateConversation,
} from '../src/truncator.js';

function buildLongConversation(count, tokensEach) {
  const messages = [];
  for (let index = 0; index < count; index += 1) {
    messages.push({
      id: `m${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      tokens: tokensEach,
      content: `消息 ${index}`,
    });
  }
  return messages;
}

describe('超长对话截断', () => {
  it('只截断最旧消息并保留最近消息', () => {
    const messages = buildLongConversation(20, 100);
    const report = truncateConversation({
      messages,
      systemPrompt: { tokens: 100 },
      windowCapacity: 1000,
      reserveForOutput: 100,
      strategy: { protectRecent: 2 },
    });
    const retainedIds = report.retained.map((message) => message.id);
    assert.deepEqual(retainedIds, ['m12', 'm13', 'm14', 'm15', 'm16', 'm17', 'm18', 'm19']);
    assert.equal(report.dropped.length, 12);
    assert.equal(report.dropped[0].id, 'm0');
    assert.equal(report.tokenUsage.total, 100 + 800 + 100);
    assert.equal(report.tokenUsage.fits, true);
  });

  it('窗口足够大时不丢弃任何消息', () => {
    const messages = buildLongConversation(4, 50);
    const report = truncateConversation({
      messages,
      systemPrompt: { tokens: 50 },
      windowCapacity: 1000,
    });
    assert.equal(report.retained.length, 4);
    assert.equal(report.dropped.length, 0);
    assert.deepEqual(report.risks, []);
  });

  it('受保护的最近消息即使超预算也被保留并标记风险', () => {
    const messages = buildLongConversation(6, 100);
    const report = truncateConversation({
      messages,
      windowCapacity: 250,
      strategy: { protectRecent: 3 },
    });
    const retainedIds = report.retained.map((message) => message.id);
    assert.ok(retainedIds.includes('m3'));
    assert.ok(retainedIds.includes('m4'));
    assert.ok(retainedIds.includes('m5'));
    assert.ok(report.risks.some((risk) => risk.code === 'protected-recent-exceeds-budget'));
  });

  it('系统提示超过窗口时报告高风险', () => {
    const report = truncateConversation({
      messages: buildLongConversation(2, 10),
      systemPrompt: { tokens: 900 },
      windowCapacity: 500,
      reserveForOutput: 100,
    });
    assert.ok(report.risks.some((risk) => risk.code === 'system-prompt-exceeds-window'));
  });

  it('上下文丢失风险包含被丢弃消息 id', () => {
    const messages = buildLongConversation(10, 100);
    const report = truncateConversation({ messages, windowCapacity: 400 });
    const contextLoss = report.risks.find((risk) => risk.code === 'context-loss');
    assert.ok(contextLoss);
    assert.deepEqual(contextLoss.items, report.dropped.map((message) => message.id));
  });
});

describe('工具调用与结果配对', () => {
  const toolChain = [
    { id: 'm0', role: 'user', tokens: 50, content: '查一下数据' },
    {
      id: 'm1',
      role: 'assistant',
      tokens: 60,
      toolCalls: [{ id: 'call-1', name: 'query', arguments: '{}' }],
    },
    { id: 'm2', role: 'tool', toolCallId: 'call-1', tokens: 400, content: '大量工具输出' },
    { id: 'm3', role: 'assistant', tokens: 50, content: '回答' },
  ];

  it('检测悬空调用：结果被截断而调用保留', () => {
    const incomplete = findIncompleteToolCalls([toolChain[1], toolChain[3]]);
    assert.equal(incomplete.length, 1);
    assert.equal(incomplete[0].kind, 'dangling-tool-call');
    assert.equal(incomplete[0].callId, 'call-1');
  });

  it('检测孤儿结果：调用被截断而结果保留', () => {
    const incomplete = findIncompleteToolCalls([toolChain[2], toolChain[3]]);
    assert.equal(incomplete.length, 1);
    assert.equal(incomplete[0].kind, 'orphan-tool-result');
  });

  it('drop-orphans 模式移除不完整配对', () => {
    const report = truncateConversation({
      messages: toolChain,
      windowCapacity: 160,
      strategy: { protectRecent: 2, pairRepair: PairRepairMode.DROP_ORPHANS },
    });
    assert.equal(report.incompleteToolCalls.length, 0);
    assert.ok(!report.risks.some((risk) => risk.code === 'broken-tool-chain'));
  });

  it('restore-pairs 模式驱逐可牺牲消息回补配对', () => {
    const messages = [
      { id: 'm0', role: 'user', tokens: 50, content: '旧问题' },
      {
        id: 'm1',
        role: 'assistant',
        tokens: 60,
        toolCalls: [{ id: 'call-1', name: 'query', arguments: '{}' }],
      },
      { id: 'm2', role: 'tool', toolCallId: 'call-1', tokens: 100, content: '工具输出' },
      { id: 'm3', role: 'user', tokens: 60, content: '可牺牲的旧追问' },
      { id: 'm4', role: 'assistant', tokens: 50, content: '最近回复' },
    ];
    const report = truncateConversation({
      messages,
      windowCapacity: 220,
      strategy: { protectRecent: 1, pairRepair: PairRepairMode.RESTORE_PAIRS },
    });
    const retainedIds = report.retained.map((message) => message.id);
    assert.deepEqual(retainedIds, ['m1', 'm2', 'm4']);
    assert.equal(report.incompleteToolCalls.length, 0);
    assert.deepEqual(report.restored.map((message) => message.id), ['m1']);
    assert.ok(report.dropped.some((message) => message.id === 'm3'));
  });

  it('工具结果被截断时报告 tool-output-loss 风险', () => {
    const messages = [
      toolChain[0],
      toolChain[1],
      toolChain[2],
      toolChain[3],
      { id: 'm4', role: 'user', tokens: 50, content: '新问题' },
      { id: 'm5', role: 'assistant', tokens: 50, content: '新回答' },
    ];
    const report = truncateConversation({
      messages,
      windowCapacity: 300,
      strategy: { protectRecent: 2, pairRepair: PairRepairMode.NONE },
    });
    assert.ok(report.dropped.some((message) => message.id === 'm2'));
    assert.ok(report.risks.some((risk) => risk.code === 'tool-output-loss'));
    assert.ok(report.risks.some((risk) => risk.code === 'broken-tool-chain'));
    assert.ok(report.recovery.some((item) => item.action === 'reissue-tool-calls'));
  });
});

describe('输入校验', () => {
  it('拒绝非法角色与非法容量', () => {
    assert.throws(
      () => truncateConversation({ messages: [{ role: 'ghost', tokens: 1 }], windowCapacity: 100 }),
      /role 非法/,
    );
    assert.throws(
      () => truncateConversation({ messages: [], windowCapacity: 0 }),
      /windowCapacity 非法/,
    );
  });
});
