import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { sseEvent } from '../sse-utils.js';
import {
  handlePiEvent,
  safeParse,
  mapUsage,
  createPiStreamState,
  resolvePiBin,
} from '../pi-provider.js';

// ── helper: build a minimal stream controller that captures enqueued chunks ──

function makeController(): { chunks: string[]; controller: ReadableStreamDefaultController<string> } {
  const chunks: string[] = [];
  const controller = {
    enqueue: (s: string) => { chunks.push(s); },
    close: () => {},
    error: () => {},
  } as unknown as ReadableStreamDefaultController<string>;
  return { chunks, controller };
}

function parseChunks(chunks: string[]): Array<{ type: string; data: any }> {
  return chunks.map(chunk => {
    const outer = JSON.parse(chunk.slice(6));
    let data = outer.data;
    // sseEvent JSON-stringifies object payloads — parse those back, but
    // keep plain strings (e.g. text deltas) as-is.
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { /* keep as string */ }
    }
    return { type: outer.type, data };
  });
}

// ── safeParse ──

describe('safeParse', () => {
  it('parses a valid JSON line', () => {
    assert.deepEqual(safeParse('{"type":"session","id":"abc"}'), { type: 'session', id: 'abc' });
  });

  it('returns undefined for non-JSON lines', () => {
    assert.equal(safeParse('not json'), undefined);
  });

  it('returns undefined for empty / whitespace lines', () => {
    assert.equal(safeParse(''), undefined);
    assert.equal(safeParse('   '), undefined);
  });

  it('returns undefined for partial JSON lines', () => {
    assert.equal(safeParse('{"type":"message_update",'), undefined);
  });
});

// ── mapUsage ──

describe('mapUsage', () => {
  it('maps pi usage fields to bridge shape', () => {
    const mapped = mapUsage({
      input: 10, output: 20, cacheRead: 5, cacheWrite: 3, totalTokens: 38,
      cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0.03, total: 0.38 },
    });
    assert.equal(mapped!.input_tokens, 10);
    assert.equal(mapped!.output_tokens, 20);
    assert.equal(mapped!.cache_read_input_tokens, 5);
    assert.equal(mapped!.cache_creation_input_tokens, 3);
    assert.equal(mapped!.cost_usd, 0.38);
  });

  it('handles undefined usage', () => {
    assert.equal(mapUsage(undefined), undefined);
  });

  it('extracts total from object cost (pi reports cost as { total, ... })', () => {
    const mapped = mapUsage({ input: 1, output: 2, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.5 } });
    assert.equal(mapped!.cost_usd, 0.5);
  });

  it('leaves cost_usd undefined when cost is neither number nor object', () => {
    const mapped = mapUsage({ input: 1, output: 2, cost: 'free' as unknown as number });
    assert.equal(mapped!.cost_usd, undefined);
  });
});

// ── handlePiEvent ──

const params = { prompt: 'test', sessionId: 'bridge-sess', sdkSessionId: 'cti-bridge-sess' } as any;

describe('handlePiEvent', () => {
  it('session event → status with session_id', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    handlePiEvent({ type: 'session', id: 'pi-sess-123' }, controller, state, params);
    const events = parseChunks(chunks);
    assert.equal(events[0].type, 'status');
    assert.equal(events[0].data.session_id, 'pi-sess-123');
    assert.equal(state.piSessionId, 'pi-sess-123');
  });

  it('message_start assistant → status with model', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    state.piSessionId = 'pi-sess-123';
    handlePiEvent({
      type: 'message_start',
      message: { role: 'assistant', model: 'deepseek-v4-flash', provider: 'deepseek' },
    }, controller, state, params);
    const events = parseChunks(chunks);
    assert.equal(events[0].type, 'status');
    assert.equal(events[0].data.model, 'deepseek-v4-flash');
    assert.equal(events[0].data.session_id, 'pi-sess-123');
  });

  it('text_delta → text SSE', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' },
    }, controller, state, params);
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'world' },
    }, controller, state, params);
    const events = parseChunks(chunks);
    assert.deepEqual(events.map(e => e.type), ['text', 'text']);
    assert.equal(events[0].data, 'Hello ');
    assert.equal(events[1].data, 'world');
  });

  it('toolcall_start/delta/end → exactly ONE tool_use with parsed args', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 1,
        partial: { content: [null, { type: 'toolCall', id: 'call_1', name: 'bash', arguments: {} }] },
      },
    }, controller, state, params);
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', delta: '{"command": "echo hi"}' },
    }, controller, state, params);
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        toolCall: { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'echo hi' } },
      },
    }, controller, state, params);

    const events = parseChunks(chunks);
    assert.equal(events.length, 1, 'should emit exactly one tool_use');
    assert.equal(events[0].type, 'tool_use');
    assert.equal(events[0].data.id, 'call_1');
    assert.equal(events[0].data.name, 'bash');
    assert.deepEqual(events[0].data.input, { command: 'echo hi' });
  });

  it('toolcall_end with unparseable args → falls back to {} input', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        partial: { content: [{ type: 'toolCall', id: 'call_2', name: 'write' }] },
      },
    }, controller, state, params);
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', delta: '{broken' },
    }, controller, state, params);
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_end', toolCall: { type: 'toolCall', id: 'call_2', name: 'write' } },
    }, controller, state, params);
    const events = parseChunks(chunks);
    assert.equal(events[0].type, 'tool_use');
    assert.deepEqual(events[0].data.input, {});
  });

  it('turn_end with toolResults → tool_result + result on success stopReason', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    state.piSessionId = 'pi-sess-123';

    // Turn 1: tool use turn (stopReason=toolUse) → tool_result, no result event
    handlePiEvent({
      type: 'turn_end',
      message: { stopReason: 'toolUse' },
      toolResults: [{
        toolCallId: 'call_1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'hello-pi\n' }],
        isError: false,
      }],
    }, controller, state, params);

    // Turn 2: final answer turn (stopReason=stop) → result with usage
    handlePiEvent({
      type: 'turn_end',
      message: {
        stopReason: 'stop',
        usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165, cost: { total: 0.01 } },
      },
      toolResults: [],
    }, controller, state, params);

    const events = parseChunks(chunks);
    assert.equal(events[0].type, 'tool_result');
    assert.equal(events[0].data.tool_use_id, 'call_1');
    assert.equal(events[0].data.content, 'hello-pi\n');
    assert.equal(events[0].data.is_error, false);

    assert.equal(events[1].type, 'result');
    assert.equal(events[1].data.session_id, 'pi-sess-123');
    assert.equal(events[1].data.usage.input_tokens, 100);
    assert.equal(events[1].data.usage.output_tokens, 50);
    assert.equal(events[1].data.usage.cache_read_input_tokens, 10);
    assert.equal(events[1].data.usage.cache_creation_input_tokens, 5);
    assert.equal(events[1].data.usage.cost_usd, 0.01);
    assert.equal(state.hasReceivedResult, true);
    assert.equal(state.hasEmittedResult, true);
  });

  it('only emits result once across multiple turns', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    state.piSessionId = 'pi-sess-123';
    for (let i = 0; i < 3; i++) {
      handlePiEvent({
        type: 'turn_end',
        message: { stopReason: 'stop', usage: { input: 1, output: 1 } },
        toolResults: [],
      }, controller, state, params);
    }
    const events = parseChunks(chunks);
    const results = events.filter(e => e.type === 'result');
    assert.equal(results.length, 1, 'result should only be emitted once');
  });

  it('tool_result maps is_error correctly', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    handlePiEvent({
      type: 'turn_end',
      message: { stopReason: 'toolUse' },
      toolResults: [{ toolCallId: 'c', toolName: 'bash', content: [{ type: 'text', text: 'oops' }], isError: true }],
    }, controller, state, params);
    const events = parseChunks(chunks);
    assert.equal(events[0].data.is_error, true);
  });

  it('thinking events are ignored', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    handlePiEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', delta: 'internal thought' },
    }, controller, state, params);
    assert.equal(chunks.length, 0);
  });

  it('unknown event types are ignored', () => {
    const { chunks, controller } = makeController();
    const state = createPiStreamState();
    handlePiEvent({ type: 'some_future_event_type' }, controller, state, params);
    handlePiEvent({ type: 'agent_start' }, controller, state, params);
    assert.equal(chunks.length, 0);
  });
});

// ── resolvePiBin ──

describe('resolvePiBin', () => {
  it('respects CTI_PI_BIN when it points to an executable', () => {
    const saved = process.env.CTI_PI_BIN;
    process.env.CTI_PI_BIN = '/bin/echo'; // guaranteed executable
    try {
      assert.equal(resolvePiBin(), '/bin/echo');
    } finally {
      process.env.CTI_PI_BIN = saved;
    }
  });

  it('falls back to a resolvable path', () => {
    const saved = process.env.CTI_PI_BIN;
    delete process.env.CTI_PI_BIN;
    try {
      const bin = resolvePiBin();
      assert.ok(typeof bin === 'string' && bin.length > 0);
    } finally {
      if (saved !== undefined) process.env.CTI_PI_BIN = saved;
    }
  });
});
