/**
 * Daemon entry point for claude-to-im-skill.
 *
 * Assembles all DI implementations and starts the bridge.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync, spawnSync, spawn } from 'node:child_process';

import { initBridgeContext } from 'claude-to-im/src/lib/bridge/context.js';
import * as bridgeManager from 'claude-to-im/src/lib/bridge/bridge-manager.js';
// Side-effect import to trigger adapter self-registration
import 'claude-to-im/src/lib/bridge/adapters/index.js';
import './adapters/weixin-adapter.js';

import type { LLMProvider } from 'claude-to-im/src/lib/bridge/host.js';
import { loadConfig, saveConfig, configToSettings, CTI_HOME } from './config.js';
import type { Config } from './config.js';
import { JsonFileStore } from './store.js';
import { SDKLLMProvider, resolveClaudeCliPath, preflightCheck, buildSubprocessEnv } from './llm-provider.js';
import { PendingPermissions } from './permission-gateway.js';
import { setupLogger } from './logger.js';

const RUNTIME_DIR = path.join(CTI_HOME, 'runtime');
const STATUS_FILE = path.join(RUNTIME_DIR, 'status.json');
const PID_FILE = path.join(RUNTIME_DIR, 'bridge.pid');

/**
 * Resolve the LLM provider based on the runtime setting.
 * - 'claude' (default): uses Claude Code SDK via SDKLLMProvider
 * - 'codex': uses @openai/codex-sdk via CodexProvider
 * - 'auto': tries Claude first, falls back to Codex
 */
async function resolveProvider(config: Config, pendingPerms: PendingPermissions): Promise<LLMProvider> {
  const runtime = config.runtime;

  if (runtime === 'codex') {
    const { CodexProvider } = await import('./codex-provider.js');
    return new CodexProvider(pendingPerms);
  }

  if (runtime === 'pi') {
    const { PiProvider } = await import('./pi-provider.js');
    return new PiProvider(pendingPerms);
  }

  if (runtime === 'auto') {
    const cliPath = resolveClaudeCliPath();
    if (cliPath) {
      // Auto mode: preflight the resolved CLI before committing to it.
      const check = preflightCheck(cliPath);
      if (check.ok) {
        console.log(`[claude-to-im] Auto: using Claude CLI at ${cliPath} (${check.version})`);
        return new SDKLLMProvider(pendingPerms, cliPath, config.autoApprove);
      }
      // Preflight failed — fall through to Codex instead of silently using a broken CLI
      console.warn(
        `[claude-to-im] Auto: Claude CLI at ${cliPath} failed preflight: ${check.error}\n` +
        `  Falling back to Codex.`,
      );
    } else {
      console.log('[claude-to-im] Auto: Claude CLI not found, falling back to Codex');
    }
    const { CodexProvider } = await import('./codex-provider.js');
    return new CodexProvider(pendingPerms);
  }

  // Default: claude
  const cliPath = resolveClaudeCliPath();
  if (!cliPath) {
    console.error(
      '[claude-to-im] FATAL: Cannot find the `claude` CLI executable.\n' +
      '  Tried: CTI_CLAUDE_CODE_EXECUTABLE env, /usr/local/bin/claude, /opt/homebrew/bin/claude, ~/.npm-global/bin/claude, ~/.local/bin/claude\n' +
      '  Fix: Install Claude Code CLI (https://docs.anthropic.com/en/docs/claude-code) or set CTI_CLAUDE_CODE_EXECUTABLE=/path/to/claude\n' +
      '  Or: Set CTI_RUNTIME=codex to use Codex instead',
    );
    process.exit(1);
  }

  // Preflight: verify the CLI can actually run in the daemon environment.
  // In claude runtime this is fatal — starting with a broken CLI would just
  // defer the error to the first user message, which is harder to diagnose.
  const check = preflightCheck(cliPath);
  if (check.ok) {
    console.log(`[claude-to-im] CLI preflight OK: ${cliPath} (${check.version})`);
  } else {
    console.error(
      `[claude-to-im] FATAL: Claude CLI preflight check failed.\n` +
      `  Path: ${cliPath}\n` +
      `  Error: ${check.error}\n` +
      `  Fix:\n` +
      `    1. Install Claude Code CLI >= 2.x: https://docs.anthropic.com/en/docs/claude-code\n` +
      `    2. Or set CTI_CLAUDE_CODE_EXECUTABLE=/path/to/correct/claude\n` +
      `    3. Or set CTI_RUNTIME=auto to fall back to Codex`,
    );
    process.exit(1);
  }

  return new SDKLLMProvider(pendingPerms, cliPath, config.autoApprove);
}

interface StatusInfo {
  running: boolean;
  pid?: number;
  runId?: string;
  startedAt?: string;
  channels?: string[];
  lastExitReason?: string;
}

function writeStatus(info: StatusInfo): void {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  // Merge with existing status to preserve fields like lastExitReason
  let existing: Record<string, unknown> = {};
  try { existing = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf-8')); } catch { /* first write */ }
  const merged = { ...existing, ...info };
  const tmp = STATUS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf-8');
  fs.renameSync(tmp, STATUS_FILE);
}

/**
 * Resolve the Codex app-server port from env or default.
 */
function resolveCodexPort(): number {
  if (process.env.CTI_CODEX_PORT) return parseInt(process.env.CTI_CODEX_PORT, 10) || 10100;
  // Parse from CTI_CODEX_BASE_URL if present
  const baseUrl = process.env.CTI_CODEX_BASE_URL || '';
  const portMatch = baseUrl.match(/:(\d+)/);
  if (portMatch) return parseInt(portMatch[1], 10);
  return 10100;
}

/**
 * Fetch available models from the Codex app-server API.
 * Uses Node's built-in fetch — no external curl dependency.
 */
async function fetchCodexModels(): Promise<string[]> {
  try {
    const port = resolveCodexPort();
    const resp = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return [];
    const parsed = (await resp.json()) as { data?: Array<{ id: string }> };
    if (parsed.data && Array.isArray(parsed.data)) {
      return parsed.data.map((m) => m.id);
    }
    return [];
  } catch (err) {
    console.warn('[claude-to-im] Failed to fetch Codex models:', err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * Fetch available models for the pi runtime via `pi --list-models`.
 * pi prints a TSV table (provider<TAB>model<TAB>...); take the second column.
 */
async function fetchPiModels(): Promise<string[]> {
  try {
    const bin = process.env.CTI_PI_BIN || 'pi';
    const args = ['--list-models'];
    if (process.env.CTI_PI_PROVIDER) args.push('--provider', process.env.CTI_PI_PROVIDER);
    // Use spawnSync (arg array) instead of execSync (shell string) to avoid
    // quoting issues if the binary path or provider name contains spaces.
    const result = spawnSync(bin, args, {
      encoding: 'utf-8',
      timeout: 10_000,
      env: buildSubprocessEnv(),
    });
    if (result.status !== 0) return [];
    const models: string[] = [];
    for (const line of (result.stdout || '').split('\n')) {
      const cols = line.split('\t').map(s => s.trim()).filter(Boolean);
      if (cols.length >= 2 && cols[1] && cols[0].toLowerCase() !== 'provider') {
        models.push(cols[1]);
      }
    }
    return [...new Set(models)];
  } catch (err) {
    console.warn('[claude-to-im] Failed to fetch pi models:', err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * Fetch available models for Claude runtime.
 *
 * Strategy:
 * 1. If ANTHROPIC_BASE_URL is set (third-party API, e.g. DeepSeek), query
 *    {base_url}/models to get the actual available model IDs.
 * 2. Otherwise, parse `echo "/model" | claude -p` for Anthropic model aliases.
 */
async function fetchClaudeModels(): Promise<string[]> {
  const baseUrl = process.env.ANTHROPIC_BASE_URL || '';
  const apiKey = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || '';

  // Third-party API: try the /models endpoint
  if (baseUrl && apiKey) {
    try {
      const modelsUrl = baseUrl.replace(/\/+$/, '') + '/models';
      const resp = await fetch(modelsUrl, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (resp.ok) {
        const parsed = (await resp.json()) as { data?: Array<{ id: string }> };
        if (parsed.data && Array.isArray(parsed.data)) {
          const ids = parsed.data.map((m) => m.id).filter(Boolean);
          if (ids.length > 0) return ids;
        }
      }
    } catch (err) {
      console.warn('[claude-to-im] Third-party /models query failed, falling back to CLI:', err instanceof Error ? err.message : err);
    }
  }

  // Fallback: parse CLI /model output (returns Anthropic aliases like sonnet, opus, …)
  try {
    const cliPath = resolveClaudeCliPath();
    if (!cliPath) return [];
    const output = execSync(`echo "/model" | "${cliPath}" -p`, {
      encoding: 'utf-8',
      timeout: 10000,
      env: { ...process.env },
    });
    const match = output.match(/Available:\s*(.+)/i);
    if (!match) return [];
    return match[1]
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== 'or a full model ID' && !s.startsWith('or '));
  } catch (err) {
    console.warn('[claude-to-im] Failed to fetch Claude models:', err instanceof Error ? err.message : err);
    return [];
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  setupLogger();

  const runId = crypto.randomUUID();
  console.log(`[claude-to-im] Starting bridge (run_id: ${runId})`);

  const settings = configToSettings(config);
  const store = new JsonFileStore(settings);

  // ── Invalidate stale SDK sessions on startup ──
  // After a daemon restart, old SDK sessions are dead but bindings still
  // reference them. Clearing sdkSessionId forces new session creation on
  // the next message, preventing resume-of-dead-session hangs.
  for (const binding of store.listChannelBindings()) {
    if (binding.sdkSessionId) {
      store.updateChannelBinding(binding.id, { sdkSessionId: '' });
    }
  }

  const pendingPerms = new PendingPermissions();
  const llm = await resolveProvider(config, pendingPerms);
  console.log(`[claude-to-im] Runtime: ${config.runtime}`);

  const gateway = {
    resolvePendingPermission: (id: string, resolution: { behavior: 'allow' | 'deny'; message?: string }) =>
      pendingPerms.resolve(id, resolution),
  };

  initBridgeContext({
    store,
    llm,
    permissions: gateway,
    lifecycle: {
      onBridgeStart: () => {
        // Write authoritative PID from the actual process (not shell $!)
        fs.mkdirSync(RUNTIME_DIR, { recursive: true });
        fs.writeFileSync(PID_FILE, String(process.pid), 'utf-8');
        writeStatus({
          running: true,
          pid: process.pid,
          runId,
          startedAt: new Date().toISOString(),
          channels: config.enabledChannels,
        });
        console.log(`[claude-to-im] Bridge started (PID: ${process.pid}, channels: ${config.enabledChannels.join(', ')})`);
      },
      onBridgeStop: () => {
        writeStatus({ running: false });
        console.log('[claude-to-im] Bridge stopped');
      },
      onRuntimeChange: async (newRuntime: string) => {
        const validRuntimes = ['claude', 'codex', 'pi', 'auto'];
        if (!validRuntimes.includes(newRuntime)) {
          console.warn(`[claude-to-im] Invalid runtime: ${newRuntime}`);
          return null;
        }
        try {
          const updatedConfig = loadConfig();
          updatedConfig.runtime = newRuntime as Config['runtime'];
          saveConfig(updatedConfig);
          // Also update the in-memory store so /runtime (no args) reflects the change
          store.setSetting('bridge_runtime', newRuntime);
          console.log(`[claude-to-im] Runtime config updated to: ${newRuntime} (restart required to take effect)`);
          return newRuntime;
        } catch (err) {
          console.error('[claude-to-im] Failed to update runtime config:', err);
          return null;
        }
      },
      onRestartBridge: async () => {
        console.log('[claude-to-im] Restarting bridge to apply runtime change...');
        if (process.platform === 'darwin') {
          // launchctl kickstart restarts immediately, bypassing the plist's
          // ThrottleInterval (30s) KeepAlive delay. The detached child survives
          // the daemon being killed and completes the kickstart.
          const label = 'com.claude-to-im.bridge';
          try {
            const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
            const child = spawn('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], {
              detached: true,
              stdio: 'ignore',
            });
            child.unref();
            return;
          } catch (err) {
            console.warn('[claude-to-im] launchctl kickstart failed, falling back to exit:', err);
          }
        }
        // Non-macOS / kickstart failed: exit and let the supervisor respawn us.
        setTimeout(() => process.exit(0), 500);
      },
      onGetModels: async () => {
        const currentConfig = loadConfig();
        if (currentConfig.runtime === 'codex') {
          return await fetchCodexModels();
        }
        if (currentConfig.runtime === 'pi') {
          return await fetchPiModels();
        }
        return await fetchClaudeModels();
      },
    },
  });

  await bridgeManager.start();

  // Graceful shutdown
  let shuttingDown = false;
  const shutdown = async (signal?: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const reason = signal ? `signal: ${signal}` : 'shutdown requested';
    console.log(`[claude-to-im] Shutting down (${reason})...`);
    pendingPerms.denyAll();
    await bridgeManager.stop();
    writeStatus({ running: false, lastExitReason: reason });
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  // ── Exit diagnostics ──
  process.on('unhandledRejection', (reason) => {
    console.error('[claude-to-im] unhandledRejection:', reason instanceof Error ? reason.stack || reason.message : reason);
    writeStatus({ running: false, lastExitReason: `unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}` });
  });
  process.on('uncaughtException', (err) => {
    console.error('[claude-to-im] uncaughtException:', err.stack || err.message);
    writeStatus({ running: false, lastExitReason: `uncaughtException: ${err.message}` });
    process.exit(1);
  });
  process.on('beforeExit', (code) => {
    console.log(`[claude-to-im] beforeExit (code: ${code})`);
  });
  process.on('exit', (code) => {
    console.log(`[claude-to-im] exit (code: ${code})`);
  });

  // ── Heartbeat to keep event loop alive ──
  // setInterval is ref'd by default, preventing Node from exiting
  // when the event loop would otherwise be empty.
  setInterval(() => { /* keepalive */ }, 45_000);
}

main().catch((err) => {
  console.error('[claude-to-im] Fatal error:', err instanceof Error ? err.stack || err.message : err);
  try { writeStatus({ running: false, lastExitReason: `fatal: ${err instanceof Error ? err.message : String(err)}` }); } catch { /* ignore */ }
  process.exit(1);
});
