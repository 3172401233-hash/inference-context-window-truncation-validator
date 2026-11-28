#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { simulateSession } from '../src/session.js';
import { runRequestWithRetries } from '../src/retry.js';

function printReport(outcome) {
  const { final, attempts, recovered } = outcome;
  console.log(`尝试次数: ${attempts.length}，恢复成功: ${recovered ? '是' : '否'}`);
  console.log(
    `token 使用: 系统 ${final.tokenUsage.system} + 消息 ${final.tokenUsage.messages} + 输出预留 ${final.tokenUsage.reserveForOutput} = ${final.tokenUsage.total} / 容量 ${final.tokenUsage.capacity}`,
  );
  console.log(`保留消息(${final.retained.length}): ${final.retained.map((m) => m.id).join(', ') || '(无)'}`);
  console.log(`丢弃消息(${final.dropped.length}): ${final.dropped.map((m) => m.id).join(', ') || '(无)'}`);
  if (final.repairedAway.length > 0) {
    console.log(`配对修复移除: ${final.repairedAway.map((m) => m.id).join(', ')}`);
  }
  if (final.restored.length > 0) {
    console.log(`配对修复回补: ${final.restored.map((m) => m.id).join(', ')}`);
  }
  if (final.incompleteToolCalls.length > 0) {
    console.log('不完整工具调用:');
    for (const item of final.incompleteToolCalls) {
      console.log(`  - [${item.kind}] ${item.detail}`);
    }
  }
  for (const risk of final.risks) {
    console.log(`风险 [${risk.severity}] ${risk.code}: ${risk.detail}`);
  }
  console.log('恢复策略建议:');
  for (const item of final.recovery) {
    console.log(`  - ${item.action}: ${item.detail}`);
  }
}

async function main() {
  const scenarioPath = process.argv[2];
  if (!scenarioPath) {
    console.error('用法: node bin/validate.js <scenario.json>');
    process.exit(1);
  }
  const scenario = JSON.parse(await readFile(scenarioPath, 'utf8'));
  if (Array.isArray(scenario.turns)) {
    const session = simulateSession(scenario);
    for (const request of session.requests) {
      console.log(`\n=== 第 ${request.turn} 轮 ===`);
      console.log(`尝试 ${request.attempts} 次，恢复成功: ${request.recovered ? '是' : '否'}`);
      console.log(`保留: ${request.retained.join(', ') || '(无)'}`);
      console.log(`丢弃: ${request.dropped.join(', ') || '(无)'}`);
      for (const risk of request.risks) {
        console.log(`风险 [${risk.severity}] ${risk.code}`);
      }
      console.log(`恢复策略: ${request.recovery.join(', ')}`);
    }
    return;
  }
  const outcome = runRequestWithRetries(scenario, { maxRetries: scenario.maxRetries ?? 3 });
  printReport(outcome);
}

main().catch((error) => {
  console.error(`验证失败: ${error.message}`);
  process.exit(1);
});
