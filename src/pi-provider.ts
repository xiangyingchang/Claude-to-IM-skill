/**
 * Pi Provider — LLMProvider implementation backed by the `pi` CLI
 * (@earendil-works/pi-coding-agent).
 *
 * Spawns `pi --print --mode json` as a subprocess and maps its NDJSON
 * stdout stream to the SSE events consumed by the bridge conversation
 * engine, making pi a drop-in alternative to the Claude Code and Codex
 * backends.
 *
 * Design notes (v1):
 * - The prompt is written to stdin (pi reads piped stdin) — this avoids
 *   ARG_MAX limits and shell quoting for long IM pastes.
 * - `tool_use` is emitted ONCE at `toolcall_end` with full parsed args.
 *   The conversation engine pushes a NEW tool_use block per event and
 *   only de-dups tool_result by id — emitting at both start and end would
 *   create a duplicate empty-input block.
 * - Tools are AUTO-APPROVED in `--print` mode: pi runs them without
 *   prompting. No `permission_request` is ever emitted; tool_use /
 *   tool_result still render for transparency.
 * - Session continuity: pi's `--session-id` is pinned to the bridge's
 *   persisted sdkSessionId (or the in-memory map), so consecutive
 *   messages in one conversation resume the same pi session.
 * - Image attachments are not supported in v1 (`--mode json` prompt is
 *   text); image files are skipped with a warning.
 */

import { spawn } from 'node:child_process';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

import type { LLMProvider, StreamChatParams } from 'claude-to-im/src/lib/bridge/host.js';
import type { PendingPermissions } from './permission-gateway.js';
import { sseEvent } from './sse-utils.js';
import { buildSubprocessEnv, classifyAuthError } from './llm-provider.js';

// ── pi CLI path resolution ──

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the `pi` CLI executable path.
 * Priority: CTI_PI_BIN env → PATH candidates → well-known install locations.
 */
export function resolvePiBin(): string {
  const fromEnv = process.env.CTI_PI_BIN;
  if (fromEnv) {
    if (isExecutable(fromEnv)) return fromEnv;
    console.warn(
      `[pi-provider] CTI_PI_BIN "${fromEnv}" is not executable; falling back to PATH lookup`,
    );
  }

  const candidates: string[] = [];
  try {
    candidates.push(...execSync('which -a pi', { encoding: 'utf-8', timeout: 3000 })
      .trim().split('\n').map(s => s.trim()).filter(Boolean));
  } catch { /* not on PATH */ }
  candidates.push(
    `${process.env.HOME}/.npm-global/bin/pi`,
    `${process.env.HOME}/.local/bin/pi`,
    '/usr/local/bin/pi',
    '/opt/homebrew/bin/pi',
  );

  for (const p of candidates) {
    if (p && isExecutable(p)) return p;
  }
  return 'pi';
}

// ── Usage mapping ──

/**
 * Map a pi usage object to the bridge result usage shape.
 * pi usage: { input, output, cacheRead, cacheWrite, totalTokens, cost }
 * bridge:   { input_tokens, output_tokens, cache_read_input_tokens,
 *             cache_creation_input_tokens, cost_usd }
 */
export function mapUsage(usage: Record<string, unknown> | undefined) {
  if (!usage) return undefined;
  // pi reports cost either as a plain number or as { total: number, ... }.
  let costUsd: number | undefined;
  if (typeof usage.cost === 'number') {
    costUsd = usage.cost;
  } else if (typeof usage.cost === 'object' && usage.cost !== null) {
    const total = (usage.cost as Record<string, unknown>).total;
    if (typeof total === 'number') costUsd = total;
  }
  return {
    input_tokens: (usage.input ?? 0) as number,
    output_tokens: (usage.output ?? 0) as number,
    cache_read_input_tokens: (usage.cacheRead ?? 0) as number,
    cache_creation_input_tokens: (usage.cacheWrite ?? 0) as number,
    cost_usd: costUsd,
  };
}

/** Success stop reasons from pi that mark a turn complete. */
const SUCCESS_STOP_REASONS = new Set(['stop', 'end_turn', 'done']);

// ── Stream state (shared between handler and watchdog) ──

export interface PiStreamState {
  lastEventAt: number;
  hasReceivedResult: boolean;
  hasEmittedResult: boolean;
  hasEmittedError: boolean;
  /** True once the controller has been closed — prevents double-close races. */
  controllerClosed: boolean;
  watchdogFired: boolean;
  /** Actual pi session id (from the `session` event). */
  piSessionId?: string;
  /** Tool call being streamed (between toolcall_start and toolcall_end). */
  toolId?: string;
  toolName?: string;
  toolArgsBuf: string;
  /** Ring buffer of recent stderr output. */
  stderrBuf: string;
}

export function createPiStreamState(): PiStreamState {
  return {
    lastEventAt: Date.now(),
    hasReceivedResult: false,
    hasEmittedResult: false,
    hasEmittedError: false,
    controllerClosed: false,
    watchdogFired: false,
    toolArgsBuf: '',
    stderrBuf: '',
  };
}

/** Close the controller exactly once, guarding against double-close races. */
function closeOnce(state: PiStreamState, controller: ReadableStreamDefaultController<string>): void {
  if (state.controllerClosed) return;
  state.controllerClosed = true;
  try {
    controller.close();
  } catch {
    // Already closed elsewhere — ignore.
  }
}

/**
 * Parse a line of pi NDJSON. Returns undefined for non-JSON / empty lines.
 */
export function safeParse(line: string): Record<string, any> | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/**
 * Map a single pi NDJSON event to SSE events on the controller.
 * Exported for unit testing (mirrors llm-provider.ts `handleMessage`).
 */
export function handlePiEvent(
  ev: Record<string, any>,
  controller: ReadableStreamDefaultController<string>,
  state: PiStreamState,
  params: StreamChatParams,
): void {
  state.lastEventAt = Date.now();

  switch (ev.type) {
    case 'session': {
      state.piSessionId = ev.id;
      controller.enqueue(sseEvent('status', { session_id: ev.id }));
      break;
    }

    case 'message_start': {
      // Assistant message carries model info; surface it (session already
      // emitted above). User message_start has no model.
      const m = ev.message;
      if (m?.role === 'assistant' && m?.model) {
        controller.enqueue(sseEvent('status', {
          session_id: state.piSessionId,
          model: m.model,
        }));
      }
      break;
    }

    case 'message_update': {
      const e = ev.assistantMessageEvent;
      if (!e) break;
      switch (e.type) {
        case 'text_delta': {
          if (e.delta) {
            controller.enqueue(sseEvent('text', e.delta));
          }
          break;
        }
        case 'toolcall_start': {
          const blocks = e.partial?.content;
          const tc = Array.isArray(blocks) ? blocks[e.contentIndex] : undefined;
          state.toolId = tc?.id;
          state.toolName = tc?.name;
          state.toolArgsBuf = '';
          break;
        }
        case 'toolcall_delta': {
          state.toolArgsBuf += e.delta ?? '';
          break;
        }
        case 'toolcall_end': {
          const tc = e.toolCall;
          const id = tc?.id || state.toolId;
          const name = tc?.name || state.toolName;
          // Prefer fully-formed arguments; fall back to accumulated buffer.
          let input: unknown = {};
          if (tc?.arguments) {
            input = tc.arguments;
          } else if (state.toolArgsBuf) {
            try { input = JSON.parse(state.toolArgsBuf); } catch { input = {}; }
          }
          if (id && name) {
            controller.enqueue(sseEvent('tool_use', { id, name, input }));
          }
          state.toolId = undefined;
          state.toolName = undefined;
          state.toolArgsBuf = '';
          break;
        }
        // thinking_* / text_start / text_end: internal, no passthrough in v1
      }
      break;
    }

    case 'turn_end': {
      // Emit tool results carried by this turn.
      const results = ev.toolResults;
      if (Array.isArray(results)) {
        for (const tr of results) {
          if (!tr.toolCallId) continue;
          let content = '';
          if (Array.isArray(tr.content)) {
            for (const c of tr.content) {
              if (c?.type === 'text') content += c.text;
              else if (c && typeof c === 'object') content += JSON.stringify(c);
            }
          } else if (typeof tr.content === 'string') {
            content = tr.content;
          }
          controller.enqueue(sseEvent('tool_result', {
            tool_use_id: tr.toolCallId,
            content: content || (tr.isError ? 'Exit code != 0' : 'Done'),
            is_error: !!tr.isError,
          }));
        }
      }
      // Final turn → emit result with usage.
      const stopReason = ev.message?.stopReason;
      if (SUCCESS_STOP_REASONS.has(stopReason) && !state.hasEmittedResult) {
        state.hasReceivedResult = true;
        state.hasEmittedResult = true;
        controller.enqueue(sseEvent('result', {
          session_id: state.piSessionId,
          usage: mapUsage(ev.message?.usage),
        }));
      }
      break;
    }

    case 'agent_end': {
      // willRetry=true means pi is retrying a transient API error — keep reading.
      // On final agent_end without a result, surface a best-effort error below
      // (handled by the stream close handler, which sees !hasReceivedResult).
      break;
    }

    case 'agent_settled': {
      state.lastEventAt = Date.now();
      break;
    }

    default:
      // Unknown event types are ignored (forward-compatible with pi upgrades).
      break;
  }
}

// ── Provider ──

export class PiProvider implements LLMProvider {
  /** bridge sessionId → pi session id (in-memory fallback when sdkSessionId is empty). */
  private sessionIds = new Map<string, string>();

  constructor(private pendingPerms: PendingPermissions) {}

  streamChat(params: StreamChatParams): ReadableStream<string> {
    const self = this;

    // Per-stream child handle, shared by the async worker (start) and the
    // stream's cancel() so either path can terminate the subprocess. Using
    // an object keeps each stream's child isolated from concurrent streams.
    const holder: { child?: ReturnType<typeof spawn>; cancelled: boolean } = { cancelled: false };
    /** Terminate the pi subprocess (SIGTERM → SIGKILL fallback). */
    const killChild = () => {
      if (!holder.child) return;
      try { holder.child.kill('SIGTERM'); } catch { /* already dead */ }
      setTimeout(() => { try { holder.child?.kill('SIGKILL'); } catch { /* ignore */ } }, 3000);
    };

    /** Enqueue an SSE event, no-op after the stream is cancelled/closed. */
    const emit = (controller: ReadableStreamDefaultController<string>, event: string) => {
      if (holder.cancelled) return;
      try {
        controller.enqueue(event);
      } catch {
        // Controller already closed/cancelled — ignore.
      }
    };

    return new ReadableStream<string>({
      start(controller) {
        (async () => {
          const state = createPiStreamState();
          const abortCtl = params.abortController ?? new AbortController();

          // ── Idle watchdog (mirrors llm-provider.ts) ──
          const IDLE_TIMEOUT_MS = Number(process.env.CTI_LLM_IDLE_TIMEOUT_MS) || 5 * 60 * 1000;
          const HEARTBEAT_MS = 60 * 1000;
          const TICK_MS = 30 * 1000;

          // ── Abort / cancel: kill the subprocess so it can't keep running
          // tools after the user cancels. This is a security/cleanup guard —
          // without it a cancelled message would leave pi executing bash/
          // edit/write in the background. ──
          const onAbort = () => killChild();
          abortCtl.signal.addEventListener('abort', onAbort);
          const watchdog = setInterval(() => {
            if (state.hasReceivedResult || state.watchdogFired) return;
            const idleMs = Date.now() - state.lastEventAt;
            if (idleMs >= IDLE_TIMEOUT_MS) {
              state.watchdogFired = true;
              clearInterval(watchdog);
              console.error(
                `[pi-provider] Idle timeout: ${Math.round(idleMs / 1000)}s without output. Aborting.`,
              );
              killChild();
              emit(controller, sseEvent(
                'error',
                `LLM 处理超时：${Math.round(idleMs / 60000)} 分钟无响应，已中止。请重试。`,
              ));
              closeOnce(state, controller);
            } else if (idleMs >= HEARTBEAT_MS) {
              console.warn(
                `[pi-provider] Stream idle ${Math.round(idleMs / 1000)}s ` +
                `(timeout at ${Math.round(IDLE_TIMEOUT_MS / 1000)}s)`,
              );
            }
          }, TICK_MS);

          // ── Resolve binary + args ──
          const bin = resolvePiBin();
          const piSessionId = params.sdkSessionId || self.sessionIds.get(params.sessionId);
          const args: string[] = ['--print', '--mode', 'json'];
          if (piSessionId) args.push('--session-id', piSessionId);
          const sessionDir = process.env.CTI_PI_SESSION_DIR;
          if (sessionDir) args.push('--session-dir', sessionDir);
          if (process.env.CTI_PI_PROVIDER) args.push('--provider', process.env.CTI_PI_PROVIDER);
          if (process.env.CTI_PI_MODEL) args.push('--model', process.env.CTI_PI_MODEL);
          if (process.env.CTI_PI_THINKING) args.push('--thinking', process.env.CTI_PI_THINKING);

          // ── Images: v1 does not support them — warn and proceed text-only ──
          const imageFiles = params.files?.filter(f => f.type.startsWith('image/')) ?? [];
          if (imageFiles.length > 0) {
            console.warn(
              `[pi-provider] Image attachments not supported in pi runtime; ` +
              `sending text only (${imageFiles.length} image(s) skipped)`,
            );
          }

          // ── Spawn ──
          try {
            holder.child = spawn(bin, args, {
              cwd: params.workingDirectory || process.cwd(),
              env: buildSubprocessEnv(),
              stdio: ['pipe', 'pipe', 'pipe'],
            });
          } catch (err) {
            clearInterval(watchdog);
            abortCtl.signal.removeEventListener('abort', onAbort);
            const message = err instanceof Error ? err.message : String(err);
            emit(controller, sseEvent('error', `Failed to start pi: ${message}`));
            closeOnce(state, controller);
            return;
          }

          if (!holder.child.stdout || !holder.child.stderr || !holder.child.stdin) {
            clearInterval(watchdog);
            abortCtl.signal.removeEventListener('abort', onAbort);
            emit(controller, sseEvent('error', 'Failed to start pi subprocess'));
            closeOnce(state, controller);
            return;
          }

          // ── stderr ring buffer (4 KB) for error diagnosis ──
          const MAX_STDERR = 4096;
          holder.child.stderr.on('data', (chunk: Buffer) => {
            state.stderrBuf += chunk.toString();
            if (state.stderrBuf.length > MAX_STDERR) {
              state.stderrBuf = state.stderrBuf.slice(-MAX_STDERR);
            }
          });

          holder.child.on('error', (err) => {
            if (state.watchdogFired || state.hasEmittedError) return;
            const msg = (err as NodeJS.ErrnoException)?.code === 'ENOENT'
              ? `pi CLI not found ("${bin}"). Install it or set CTI_PI_BIN=/path/to/pi.`
              : `pi 进程错误: ${err.message}`;
            state.hasEmittedError = true;
            emit(controller, sseEvent('error', msg));
            closeOnce(state, controller);
            clearInterval(watchdog);
          });

          holder.child.on('close', (code) => {
            if (state.watchdogFired || state.hasEmittedError) return;
            // Result already received → transport teardown, just close.
            if (state.hasReceivedResult) {
              clearInterval(watchdog);
              closeOnce(state, controller);
              return;
            }
            // Stream ended without a result — surface the error with stderr tail.
            state.hasEmittedError = true;
            clearInterval(watchdog);
            const stderrTail = state.stderrBuf.trim();
            const authKind = classifyAuthError(stderrTail);
            let message: string;
            if (authKind === 'cli') {
              message = 'pi 未登录或鉴权失败。请检查 pi 的 provider 配置（如 DEEPSEEK_API_KEY）。';
            } else if (authKind === 'api') {
              message = 'API 鉴权错误。检查 provider API key 是否正确，或账号是否可用。';
            } else {
              message = `pi 进程未返回结果就退出${code != null ? `（退出码 ${code}）` : ''}。`;
              if (stderrTail) message += `\nstderr: ${stderrTail.slice(-1024)}`;
              message += '\n运行 /claude-to-im doctor 诊断，或检查 provider 配置。';
            }
            emit(controller, sseEvent('error', message));
            closeOnce(state, controller);
          });

          // ── Write prompt, then EOF (pi reads piped stdin) ──
          try {
            holder.child.stdin.write(params.prompt);
            holder.child.stdin.end();
          } catch (err) {
            console.error('[pi-provider] Failed to write prompt:', err);
          }

          // ── Parse NDJSON stdout line-by-line ──
          const rl = readline.createInterface({ input: holder.child.stdout });
          for await (const line of rl) {
            if (state.watchdogFired) break;
            if (holder.cancelled) break;
            if (abortCtl.signal.aborted) break;
            const ev = safeParse(line);
            if (!ev) continue;
            // Remember the pi session id so a later message in this bridge
            // conversation can resume it even if sdkSessionId is missing.
            if (ev.type === 'session' && ev.id) {
              self.sessionIds.set(params.sessionId, ev.id);
              // Bound the in-memory map (conversations are bounded in practice,
              // but guard against unbounded growth on a long-running daemon).
              if (self.sessionIds.size > 500) self.sessionIds.clear();
            }
            handlePiEvent(ev, controller, state, params);
          }

          // ── Normal stream end (agent_settled) ──
          if (!holder.cancelled && !state.watchdogFired && !state.hasEmittedError) {
            if (!state.hasReceivedResult) {
              state.hasEmittedError = true;
              const stderrTail = state.stderrBuf.trim();
              let message = 'pi 进程未返回结果。';
              if (stderrTail) message += `\nstderr: ${stderrTail.slice(-1024)}`;
              emit(controller, sseEvent('error', message));
            }
            closeOnce(state, controller);
          }
          clearInterval(watchdog);
          abortCtl.signal.removeEventListener('abort', onAbort);
        })();
      },
      // If the consumer cancels the stream (e.g. bridge stops mid-turn),
      // terminate the subprocess so it can't keep running tools.
      cancel() {
        holder.cancelled = true;
        killChild();
      },
    });
  }
}
