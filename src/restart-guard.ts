import fs from 'node:fs';
import path from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { CTI_HOME } from './config.js';

export const RESTART_REQUEST_FILE = path.join(CTI_HOME, 'runtime', 'restart-request.json');

export function requestDeferredRestart(source: string): void {
  fs.mkdirSync(path.dirname(RESTART_REQUEST_FILE), { recursive: true });
  const temp = `${RESTART_REQUEST_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ requestedAt: new Date().toISOString(), source }), { mode: 0o600 });
  fs.renameSync(temp, RESTART_REQUEST_FILE);
}

export function classifyBridgeControl(command: string, bridgePid = process.pid): 'restart' | 'stop' | false {
  const ownTarget = /com\.claude-to-im\.bridge|start-bridge\.sh|claude-to-im[^\n]*(?:daemon\.mjs|bridge\.pid|daemon\.sh)|daemon\.sh\s+(?:restart|stop)/i.test(command);
  if (ownTarget && /\b(?:kickstart|restart)\b/i.test(command)) return 'restart';
  if (ownTarget && /\b(?:bootout|unload|stop|kill|pkill|killall)\b/i.test(command)) return 'stop';
  if (/\b(?:kill|pkill|killall)\b/.test(command) && (
    new RegExp(`\\b${bridgePid}\\b`).test(command) || /\b(?:node|claude)\b|daemon\.mjs|bridge\.pid/.test(command)
  )) return 'stop';
  return false;
}

export const guardBridgeControl: HookCallback = async (input) => {
  if (input.hook_event_name !== 'PreToolUse' || !/^(Bash|BashTool|Shell|execute_command)$/i.test(input.tool_name)) return {};
  const toolInput = input.tool_input as Record<string, unknown>;
  const command = String(toolInput.command ?? toolInput.cmd ?? '');
  const action = classifyBridgeControl(command);
  if (!action) return {};
  if (action === 'restart') requestDeferredRestart('sdk-guard');
  return { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: action === 'restart'
      ? '已登记延后重启请求，原命令未执行。请立即完成当前任务并给用户最终回复；桥接服务会在所有回复发送成功且空闲后自行重启。不要再次执行重启、kill或停用命令。'
      : '禁止从IM会话停用或杀死承载自身的桥接服务，这会丢失回复。请先给用户最终回复，停用操作由独立维护入口完成。',
  } };
};
