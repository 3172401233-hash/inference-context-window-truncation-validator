import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runRequestWithRetries, summarizeDropped } from '../src/retry.js';
import { simulateSession } from '../src/session.js';

const brokenChainRequest = {
  systemPrompt: { tokens: 50 },
  windowCapacity: 240,
  reserveForOutput: 50,
  strategy: { protectRecent: 2, pairRepair: 'none' },
  messages: [
    { id: 'm0', role: 'user', tokens: 40, content: '开始' },
    {
      id: 'm1',
      role: 'assistant',
      tokens: 50,
      toolCalls: [{ id: 'call-1', name: 'lookup', arguments: '{}' }],
    },
    { id: 'm2', role: 'tool', toolCallId: 'call-1', tokens: 60, content: '工具输出' },
    { id: 'm3', role: 'user', tokens: 40, content: '继续' },
    { id: 'm4', role: 'assistant', tokens: 40, content: '最近回复' },
  ],
};

describe('多轮重试', () => {
  it('首次高风险后通过配对修复恢复', () => {
    const outcome = runRequestWithRetries(brokenChainRequest, { maxRetries: 3 });
    assert.equal(outcome.recovered, true);
    assert.ok(outcome.attempts.length >= 2);
    const first = outcome.attempts[0].report;
    assert.ok(first.risks.some((risk) => risk.severity === 'high'));
    assert.equal(outcome.final.incompleteToolCalls.length, 0);
  });

  it('重试预算耗尽时返回未恢复及全部尝试记录', () => {
    const impossible = {
      messages: [
        { id: 'm0', role: 'user', tokens: 500, content: '超大消息' },
        { id: 'm1', role: 'assistant', tokens: 500, content: '超大回复' },
      ],
      systemPrompt: { tokens: 400 },
      windowCapacity: 240,
      reserveForOutput: 100,
      strategy: { protectRecent: 2 },
    };
    const outcome = runRequestWithRetries(impossible, { maxRetries: 2 });
    assert.equal(outcome.recovered, false);
    assert.equal(outcome.attempts.length, 3);
    assert.ok(outcome.final.risks.length > 0);
  });

  it('无风险请求一次通过，不产生额外尝试', () => {
    const outcome = runRequestWithRetries(
      {
        messages: [{ id: 'm0', role: 'user', tokens: 10, content: 'hi' }],
        windowCapacity: 1000,
      },
      { maxRetries: 3 },
    );
    assert.equal(outcome.attempts.length, 1);
    assert.equal(outcome.recovered, true);
  });

  it('摘要消息压缩被丢弃内容', () => {
    const summary = summarizeDropped(
      [
        { id: 'a', role: 'user', tokens: 100 },
        { id: 'b', role: 'tool', tokens: 300 },
      ],
      { ratio: 0.1 },
    );
    assert.equal(summary.tokens, 40);
    assert.deepEqual(summary.summarizedFrom, ['a', 'b']);
  });
});

describe('多轮会话模拟', () => {
  it('逐轮累积历史并在每轮输出保留/丢弃与风险', () => {
    const session = simulateSession({
      systemPrompt: { tokens: 50 },
      windowCapacity: 260,
      reserveForOutput: 40,
      strategy: { protectRecent: 1 },
      maxRetries: 2,
      turns: [
        { messages: [{ role: 'user', tokens: 60, content: '第 1 轮提问' }] },
        {
          messages: [
            { role: 'assistant', tokens: 60, content: '第 1 轮回答' },
            { role: 'user', tokens: 60, content: '第 2 轮提问' },
          ],
        },
        {
          messages: [
            { role: 'assistant', tokens: 60, content: '第 2 轮回答' },
            { role: 'user', tokens: 60, content: '第 3 轮提问' },
          ],
        },
      ],
    });
    assert.equal(session.requests.length, 3);
    assert.equal(session.requests[0].dropped.length, 0);
    assert.ok(session.requests[2].dropped.length > 0);
    for (const request of session.requests) {
      assert.ok(request.tokenUsage.capacity === 260);
      assert.ok(Array.isArray(request.recovery));
    }
  });

  it('拒绝空 turns', () => {
    assert.throws(() => simulateSession({ turns: [], windowCapacity: 100 }), /非空数组/);
  });
});
