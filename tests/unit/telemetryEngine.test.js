import { assert } from 'chai';
import { TelemetryEngine } from '../../src/telemetry/telemetryEngine.js';
import { normalizeTelemetryConfig } from '../../src/telemetry/normalizeTelemetryConfig.js';
import { parseTraceparent } from '../../src/telemetry/traceContext.js';

function createEngine(overrides = {}) {
  /** @type {object[]} */
  const exported = [];
  const config = normalizeTelemetryConfig({
    enabled: true,
    protocol: 'http/json',
    endpoint: 'http://127.0.0.1:9/v1/traces',
    batchMaxSpans: 100,
    batchTimeoutMs: 60_000,
    ...overrides,
  });
  const sender = {
    send: async (spans) => {
      exported.push(...spans);
    },
    destroy() {},
  };
  const engine = new TelemetryEngine({
    config,
    packageVersion: '0.0.0-test',
    sender,
  });
  return { engine, exported, config };
}

function attr(span, key) {
  if (!span || !Array.isArray(span.attributes)) {
    throw new Error('span.attributes is required');
  }
  const found = span.attributes.find((a) => a.key === key);
  if (!found) {
    throw new Error(`missing attribute ${key} on ${span.name}`);
  }
  return found.value;
}

describe('TelemetryEngine', () => {
  it('creates TOOL spans with GenAI attributes and parent from traceparent', async () => {
    const { engine, exported } = createEngine();
    const parent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const span = engine.startToolSpan({
      toolName: 'hello',
      sessionId: 'sess-1',
      traceparent: parent,
      user: { sub: 'gh:1' },
      args: { name: 'Ada', password: 'secret' },
    });
    assert.ok(span);
    assert.strictEqual(span.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.strictEqual(span.parentSpanId, '00f067aa0ba902b7');
    assert.strictEqual(span.name, 'mcp.tool.hello');
    assert.include(span.attributes['input.value'], '[REDACTED]');
    assert.notInclude(span.attributes['input.value'], 'secret');

    engine.endToolSpan(span, {
      status: 'success',
      result: { ok: true },
      durationMs: 5,
    });
    await engine.shutdown();

    assert.strictEqual(exported.length, 1);
    const otlp = exported[0];
    assert.strictEqual(otlp.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.strictEqual(otlp.parentSpanId, '00f067aa0ba902b7');
    assert.strictEqual(otlp.status.code, 1);
    assert.strictEqual(attr(otlp, 'openinference.span.kind').stringValue, 'TOOL');
    assert.strictEqual(attr(otlp, 'user.id').stringValue, 'gh:1');
    assert.strictEqual(attr(otlp, 'auth.sub').stringValue, 'gh:1');
  });

  it('prefers userId over user.id over user.sub for user.id and keeps auth.sub', async () => {
    const { engine, exported } = createEngine();
    const withUserId = engine.startToolSpan({
      toolName: 'hello',
      userId: 'host-owner',
      user: { sub: 'google:1', id: 'ignored-when-userId' },
    });
    assert.strictEqual(withUserId.attributes['user.id'], 'host-owner');
    assert.strictEqual(withUserId.attributes['auth.sub'], 'google:1');
    engine.endToolSpan(withUserId, { status: 'success', result: {}, durationMs: 1 });

    const withUserDotId = engine.startAgentSpan({
      prompt: 'hi',
      user: { sub: 'google:2', id: 'host-from-user' },
    });
    assert.strictEqual(withUserDotId.attributes['user.id'], 'host-from-user');
    assert.strictEqual(withUserDotId.attributes['auth.sub'], 'google:2');
    engine.endAgentSpan(withUserDotId, { output: 'ok', rounds: 0 });

    const withSubOnly = engine.startToolSpan({
      toolName: 'hello',
      user: { sub: 'google:3' },
    });
    assert.strictEqual(withSubOnly.attributes['user.id'], 'google:3');
    assert.strictEqual(withSubOnly.attributes['auth.sub'], 'google:3');
    engine.endToolSpan(withSubOnly, { status: 'success', result: {}, durationMs: 1 });

    await engine.shutdown();
    assert.strictEqual(exported.length, 3);
  });

  it('omits input/output when capture flags are false', async () => {
    const { engine, exported } = createEngine({
      captureParameters: false,
      captureResults: false,
    });
    const span = engine.startToolSpan({
      toolName: 'hello',
      args: { a: 1 },
    });
    assert.isUndefined(span.attributes['input.value']);
    engine.endToolSpan(span, { status: 'success', result: { b: 2 }, durationMs: 1 });
    await engine.shutdown();
    assert.isUndefined(
      exported[0].attributes.find((a) => a.key === 'input.value')
    );
    assert.isUndefined(
      exported[0].attributes.find((a) => a.key === 'output.value')
    );
  });

  it('marks error TOOL spans with status ERROR', async () => {
    const { engine, exported } = createEngine();
    const span = engine.startToolSpan({ toolName: 'boom' });
    engine.endToolSpan(span, {
      status: 'error',
      errorData: { error: 'Tool execution failed', errorCode: -32603 },
      durationMs: 2,
    });
    await engine.shutdown();
    assert.strictEqual(exported[0].status.code, 2);
    const code = exported[0].attributes.find((a) => a.key === 'error.code');
    assert.strictEqual(code.value.intValue, '-32603');
  });

  it('nests TOOL under the AGENT span via its traceparent', async () => {
    const { engine, exported } = createEngine();
    const agent = engine.startAgentSpan({
      prompt: 'hi',
      genAiSystem: 'gemini',
      sessionId: 'sess-a',
    });
    assert.strictEqual(agent.name, 'agent.process_message');
    assert.strictEqual(agent.attributes['openinference.span.kind'], 'AGENT');
    assert.strictEqual(agent.attributes['langfuse.observation.type'], 'agent');
    assert.strictEqual(agent.attributes['gen_ai.operation.name'], 'process_message');
    assert.strictEqual(agent.attributes['mcp.session_id'], 'sess-a');

    const child = engine.startToolSpan({
      toolName: 'kb_search',
      traceparent: agent.traceparent,
      args: { q: 'x' },
    });
    assert.strictEqual(child.traceId, agent.traceId);
    assert.strictEqual(child.parentSpanId, agent.spanId);

    const parsed = parseTraceparent(agent.traceparent);
    assert.strictEqual(parsed.spanId, agent.spanId);

    engine.endToolSpan(child, { status: 'success', result: [], durationMs: 1 });
    engine.endAgentSpan(agent, { output: 'done', rounds: 1 });
    await engine.shutdown();

    assert.strictEqual(exported.length, 2);
    const chain = exported.find((s) => s.name === 'agent.process_message');
    const tool = exported.find((s) => s.name === 'mcp.tool.kb_search');
    assert.ok(chain);
    assert.ok(tool);
    assert.strictEqual(tool.parentSpanId, chain.spanId);
  });

  it('creates LLM spans with tokens and thought when present', async () => {
    const { engine, exported } = createEngine();
    const agent = engine.startAgentSpan({
      prompt: 'hi',
      genAiSystem: 'gemini',
      sessionId: 'sess-1',
    });
    const llm = engine.startLlmSpan({
      traceparent: agent.traceparent,
      genAiSystem: 'gemini',
      model: 'gemini-2.5-flash',
      round: 0,
      sessionId: 'sess-1',
    });
    assert.strictEqual(llm.name, 'generate-response');
    assert.strictEqual(llm.attributes['gen_ai.operation.name'], 'generateContent');
    assert.strictEqual(llm.attributes['openinference.span.kind'], 'LLM');
    assert.strictEqual(llm.parentSpanId, agent.spanId);

    engine.endLlmSpan(llm, {
      usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
      thought: 'Searching knowledge base.',
      output: { functionCalls: [{ name: 'kb_search', args: { q: 'x' } }] },
    });
    engine.endAgentSpan(agent, {
      output: 'done',
      rounds: 1,
      promptTokens: 10,
      completionTokens: 4,
      totalTokens: 14,
    });
    await engine.shutdown();

    const llmOut = exported.find((s) => s.name === 'generate-response');
    assert.ok(llmOut);
    assert.strictEqual(attr(llmOut, 'gen_ai.usage.input_tokens').intValue, '10');
    assert.strictEqual(attr(llmOut, 'gen_ai.thought').stringValue, 'Searching knowledge base.');
    const chain = exported.find((s) => s.name === 'agent.process_message');
    assert.strictEqual(attr(chain, 'gen_ai.usage.total_tokens').intValue, '14');
  });

  it('omits thought and output.value when captureResults is false', async () => {
    const { engine, exported } = createEngine({ captureResults: false });
    const agent = engine.startAgentSpan({ prompt: 'hi' });
    const llm = engine.startLlmSpan({
      traceparent: agent.traceparent,
      round: 0,
    });
    engine.endLlmSpan(llm, {
      usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
      thought: 'should not appear',
      output: 'reply',
    });
    engine.endAgentSpan(agent, { output: 'done', rounds: 0 });
    await engine.shutdown();

    const llmOut = exported.find((s) => s.name === 'generate-response');
    assert.ok(llmOut);
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'gen_ai.thought'));
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'output.value'));
    assert.strictEqual(attr(llmOut, 'gen_ai.usage.input_tokens').intValue, '3');
  });

  it('omits usage token attributes when usage is absent', async () => {
    const { engine, exported } = createEngine();
    const agent = engine.startAgentSpan({ prompt: 'hi' });
    const llm = engine.startLlmSpan({
      traceparent: agent.traceparent,
      round: 0,
    });
    engine.endLlmSpan(llm, { output: 'reply' });
    engine.endAgentSpan(agent, { output: 'done', rounds: 0 });
    await engine.shutdown();

    const llmOut = exported.find((s) => s.name === 'generate-response');
    assert.ok(llmOut);
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'gen_ai.usage.input_tokens'));
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'gen_ai.usage.output_tokens'));
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'gen_ai.usage.total_tokens'));
  });

  it('startLlmSpan records contents and systemInstruction when captureParameters is on', async () => {
    const { engine, exported } = createEngine();
    const agent = engine.startAgentSpan({ prompt: 'raw' });
    const contents = [
      { role: 'user', parts: [{ text: 'PREFIX\nhello' }] },
    ];
    const llm = engine.startLlmSpan({
      traceparent: agent.traceparent,
      round: 0,
      contents,
      systemInstruction: 'You are helpful.',
    });
    const expectedMessages = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'PREFIX\nhello' },
    ];
    assert.deepStrictEqual(JSON.parse(llm.attributes['input.value']), expectedMessages);
    assert.strictEqual(llm.attributes['input.mime_type'], 'application/json');
    assert.strictEqual(llm.attributes['gen_ai.system_instruction'], 'You are helpful.');

    engine.endLlmSpan(llm, { output: 'ok' });
    engine.endAgentSpan(agent, { output: 'ok', rounds: 0 });
    await engine.shutdown();

    const llmOut = exported.find((s) => s.name === 'generate-response');
    assert.deepStrictEqual(JSON.parse(attr(llmOut, 'input.value').stringValue), expectedMessages);
    assert.deepStrictEqual(JSON.parse(attr(llmOut, 'output.value').stringValue), {
      role: 'assistant',
      content: 'ok',
    });
    assert.strictEqual(attr(llmOut, 'gen_ai.system_instruction').stringValue, 'You are helpful.');
  });

  it('redacts sensitive tool-call arguments before serializing them as JSON strings', async () => {
    const { engine, exported } = createEngine();
    const agent = engine.startAgentSpan({ prompt: 'raw' });
    const llm = engine.startLlmSpan({
      traceparent: agent.traceparent,
      round: 1,
      contents: [
        { role: 'user', parts: [{ text: 'log in' }] },
        { role: 'model', parts: [{ functionCall: { name: 'login', args: { user: 'ada', password: 'hunter2' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'login', response: { token: 'tok-123', ok: true } } }] },
      ],
    });
    const input = JSON.parse(llm.attributes['input.value']);
    assert.strictEqual(input[1].tool_calls[0].function.arguments, '{"user":"ada","password":"[REDACTED]"}');
    assert.strictEqual(input[2].tool_call_id, input[1].tool_calls[0].id);
    assert.strictEqual(input[2].content, '{"token":"[REDACTED]","ok":true}');

    engine.endLlmSpan(llm, {
      output: { functionCalls: [{ name: 'login', args: { apiKey: 'k' } }] },
    });
    engine.endAgentSpan(agent, { output: 'ok', rounds: 1 });
    await engine.shutdown();

    const llmOut = exported.find((s) => s.name === 'generate-response');
    const output = JSON.parse(attr(llmOut, 'output.value').stringValue);
    assert.strictEqual(output.role, 'assistant');
    assert.strictEqual(output.tool_calls[0].id, 'call_1');
    assert.strictEqual(output.tool_calls[0].function.arguments, '{"apiKey":"[REDACTED]"}');
    assert.strictEqual(attr(llmOut, 'output.mime_type').stringValue, 'application/json');
    assert.notInclude(JSON.stringify(exported), 'hunter2');
  });

  it('keeps input.value valid JSON by shortening the system instruction first', () => {
    const { engine } = createEngine({ maxAttributeLength: 512 });
    const llm = engine.startLlmSpan({
      round: 0,
      contents: [{ role: 'user', parts: [{ text: 'short question' }] }],
      systemInstruction: 'S'.repeat(2000),
    });
    const input = JSON.parse(llm.attributes['input.value']);
    assert.isAtMost(llm.attributes['input.value'].length, 512);
    assert.strictEqual(input[0].role, 'system');
    assert.deepStrictEqual(input[1], { role: 'user', content: 'short question' });
  });

  it('continues output tool-call ids from the input even when captureParameters is false', async () => {
    const { engine, exported } = createEngine({ captureParameters: false });
    const llm = engine.startLlmSpan({
      round: 1,
      contents: [
        { role: 'model', parts: [{ functionCall: { name: 'a', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'a', response: {} } }] },
      ],
    });
    engine.endLlmSpan(llm, { output: { functionCalls: [{ name: 'b', args: {} }] } });
    await engine.shutdown();
    const llmOut = exported.find((s) => s.name === 'generate-response');
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'input.value'));
    const output = JSON.parse(attr(llmOut, 'output.value').stringValue);
    assert.strictEqual(output.tool_calls[0].id, 'call_1');
  });

  it('startLlmSpan omits input.value and system_instruction when captureParameters is false', async () => {
    const { engine, exported } = createEngine({ captureParameters: false });
    const agent = engine.startAgentSpan({ prompt: 'raw' });
    const llm = engine.startLlmSpan({
      traceparent: agent.traceparent,
      round: 0,
      contents: [{ role: 'user', parts: [{ text: 'secret' }] }],
      systemInstruction: 'hidden',
    });
    assert.isUndefined(llm.attributes['input.value']);
    assert.isUndefined(llm.attributes['gen_ai.system_instruction']);

    engine.endLlmSpan(llm, { output: 'ok' });
    engine.endAgentSpan(agent, { output: 'ok', rounds: 0 });
    await engine.shutdown();

    const llmOut = exported.find((s) => s.name === 'generate-response');
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'input.value'));
    assert.isUndefined(llmOut.attributes.find((a) => a.key === 'gen_ai.system_instruction'));
  });

  it('setSpanInput overwrites CHAIN input.value when captureParameters is on', () => {
    const { engine } = createEngine();
    const agent = engine.startAgentSpan({ prompt: 'raw' });
    assert.strictEqual(agent.attributes['input.value'], 'raw');
    const assembled = [
      { role: 'user', parts: [{ text: 'PREFIX\nraw' }] },
    ];
    engine.setSpanInput(agent, assembled);
    assert.deepStrictEqual(JSON.parse(agent.attributes['input.value']), assembled);
  });

  it('setSpanInput is a no-op when captureParameters is false', () => {
    const { engine } = createEngine({ captureParameters: false });
    const agent = engine.startAgentSpan({ prompt: 'raw' });
    assert.isUndefined(agent.attributes['input.value']);
    engine.setSpanInput(agent, [{ role: 'user', parts: [{ text: 'x' }] }]);
    assert.isUndefined(agent.attributes['input.value']);
  });

  it('recordEscalation emits TOOL child and annotates CHAIN parent', async () => {
    const { engine, exported } = createEngine();
    const agent = engine.startAgentSpan({
      prompt: 'hi',
      sessionId: 'sess-e',
    });
    engine.recordEscalation(agent, {
      reason: 'need filesystem',
      grantedTools: ['fs_read'],
      round: 1,
      sessionId: 'sess-e',
    });
    assert.strictEqual(agent.attributes['agent.escalated'], true);
    assert.strictEqual(agent.attributes['agent.escalation_reason'], 'need filesystem');

    engine.endAgentSpan(agent, {
      output: 'done',
      rounds: 2,
      selfCorrections: 1,
    });
    await engine.shutdown();

    const esc = exported.find((s) => s.name === 'mcp.tool.request_tools');
    assert.ok(esc);
    assert.strictEqual(esc.parentSpanId, agent.spanId);
    assert.strictEqual(attr(esc, 'openinference.span.kind').stringValue, 'TOOL');
    const chain = exported.find((s) => s.name === 'agent.process_message');
    assert.strictEqual(attr(chain, 'agent.escalated').boolValue, true);
    assert.strictEqual(attr(chain, 'agent.self_corrections').intValue, '1');
  });
});
