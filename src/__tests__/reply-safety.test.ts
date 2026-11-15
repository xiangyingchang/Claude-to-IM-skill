import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnJournal } from 'claude-to-im/src/lib/bridge/turn-journal.js';
import { classifyBridgeControl, guardBridgeControl, RESTART_REQUEST_FILE } from '../restart-guard.js';

const message = { messageId: 'test-1', address: { channelType: 'weixin', chatId: 'mock-chat' } };
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-reply-test-'));
  return { dir, file: path.join(dir, 'turns.json') };
}

describe('restart guard', () => {
  it('defers launchctl kickstart of its own bridge', () => {
    assert.equal(classifyBridgeControl('launchctl kickstart -k gui/501/com.claude-to-im.bridge'), 'restart');
  });
  it('blocks bootout and broad process termination', () => {
    assert.equal(classifyBridgeControl('launchctl bootout gui/501/com.claude-to-im.bridge'), 'stop');
    assert.equal(classifyBridgeControl('kill -9 1234', 1234), 'stop');
    assert.equal(classifyBridgeControl('pkill -f daemon.mjs'), 'stop');
    assert.equal(classifyBridgeControl('killall node'), 'stop');
  });
  it('allows status queries and unrelated restarts', () => {
    assert.equal(classifyBridgeControl('launchctl list | grep com.claude-to-im.bridge'), false);
    assert.equal(classifyBridgeControl('launchctl kickstart -k gui/501/com.example.unrelated'), false);
    assert.equal(classifyBridgeControl('node --check dist/daemon.mjs'), false);
  });
  it('PreToolUse denies even without canUseTool, registering deferred restart', async () => {
    const result = await guardBridgeControl({
      hook_event_name: 'PreToolUse', session_id: 'test', transcript_path: '/tmp/mock', cwd: '/tmp',
      tool_name: 'Bash', tool_input: { command: 'launchctl kickstart -k gui/501/com.claude-to-im.bridge' }, tool_use_id: 'test',
    }, 'test', { signal: new AbortController().signal });
    assert.ok('hookSpecificOutput' in result);
    assert.equal(result.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal((result.hookSpecificOutput as { permissionDecision: string }).permissionDecision, 'deny');
    assert.equal(JSON.parse(fs.readFileSync(RESTART_REQUEST_FILE, 'utf8')).source, 'sdk-guard');
    fs.unlinkSync(RESTART_REQUEST_FILE);
  });
});

describe('durable turn lifecycle', () => {
  it('notifies after process replacement without replaying user actions', async () => {
    const { dir, file } = fixture();
    try {
      new TurnJournal(file).set(message, 'processing');
      const restarted = new TurnJournal(file);
      const texts: string[] = [];
      await restarted.recover(async (_, text) => { texts.push(text); return { ok: true }; });
      assert.equal(texts.length, 1);
      assert.match(texts[0], /不会自动重跑/);
      assert.equal(new TurnJournal(file).get(message)?.phase, 'interrupted');
      await new TurnJournal(file).recover(async () => { assert.fail('duplicate notice'); });
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  it('never treats failed notice delivery as completed', async () => {
    const { dir, file } = fixture();
    try {
      const journal = new TurnJournal(file);
      journal.set(message, 'sending');
      await journal.recover(async (_, text) => {
        assert.match(text, /发送结果无法确认/);
        return { ok: false, error: 'offline' };
      });
      assert.equal(new TurnJournal(file).get(message)?.phase, 'sending');
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  it('does not replay a successfully sent reply on restart', async () => {
    const { dir, file } = fixture();
    try {
      new TurnJournal(file).set(message, 'sent');
      await new TurnJournal(file).recover(async () => { assert.fail('sent reply replayed'); });
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  it('persists queued messages and isolates same message id between chats', () => {
    const { dir, file } = fixture();
    try {
      const journal = new TurnJournal(file);
      journal.set(message, 'pending');
      journal.set({ ...message, address: { ...message.address, chatId: 'other-chat' } }, 'sent');
      const restarted = new TurnJournal(file);
      assert.equal(restarted.unfinished().length, 1);
      assert.equal(restarted.get(message)?.phase, 'pending');
      assert.ok(!fs.readFileSync(file, 'utf8').includes('正文'));
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
});
