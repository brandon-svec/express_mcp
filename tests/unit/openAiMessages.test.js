import { assert } from 'chai';
import {
  contentsToOpenAiMessages,
  outputToOpenAiMessage,
  fitMessagesToLength,
} from '../../src/telemetry/openAiMessages.js';

describe('openAiMessages', () => {
  describe('contentsToOpenAiMessages', () => {
    it('puts the system instruction first and maps Gemini roles', () => {
      const { messages, toolCallCount } = contentsToOpenAiMessages(
        [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'model', parts: [{ text: 'hel' }, { text: 'lo' }] },
        ],
        'Be brief.',
      );
      assert.deepStrictEqual(messages, [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ]);
      assert.strictEqual(toolCallCount, 0);
    });

    it('omits a blank system instruction', () => {
      const { messages } = contentsToOpenAiMessages([{ role: 'user', parts: [{ text: 'x' }] }], '  ');
      assert.deepStrictEqual(messages, [{ role: 'user', content: 'x' }]);
    });

    it('converts function calls and responses with matching synthetic ids', () => {
      const { messages, toolCallCount } = contentsToOpenAiMessages([
        { role: 'user', parts: [{ text: 'weather?' }] },
        {
          role: 'model',
          parts: [
            { thought: true, text: 'thinking…' },
            { text: 'Checking.' },
            { functionCall: { name: 'weather', args: { city: 'Paris' } }, thoughtSignature: 'sig' },
            { functionCall: { name: 'time', args: { tz: 'CET' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'time', response: { now: '10:00' } } },
            { functionResponse: { name: 'weather', response: { temp: 20 } } },
          ],
        },
        { role: 'model', parts: [{ functionCall: { name: 'weather', args: { city: 'Rome' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'weather', response: { temp: 25 } } }] },
      ]);
      assert.strictEqual(toolCallCount, 3);
      assert.deepStrictEqual(messages, [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: 'Checking.',
          tool_calls: [
            { id: 'call_0', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
            { id: 'call_1', type: 'function', function: { name: 'time', arguments: '{"tz":"CET"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'time', content: '{"now":"10:00"}' },
        { role: 'tool', tool_call_id: 'call_0', name: 'weather', content: '{"temp":20}' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_2', type: 'function', function: { name: 'weather', arguments: '{"city":"Rome"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_2', name: 'weather', content: '{"temp":25}' },
      ]);
    });

    it('prefers explicit function call ids', () => {
      const { messages } = contentsToOpenAiMessages([
        { role: 'model', parts: [{ functionCall: { id: 'abc', name: 'f', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { id: 'abc', name: 'f', response: { ok: true } } }] },
      ]);
      assert.strictEqual(messages[0].tool_calls[0].id, 'abc');
      assert.strictEqual(messages[1].tool_call_id, 'abc');
    });

    it('passes through OpenAI-shaped entries and wraps non-array input', () => {
      const passthrough = contentsToOpenAiMessages([
        { role: 'model', content: 'already chat' },
        'plain string',
      ]);
      assert.deepStrictEqual(passthrough.messages, [
        { role: 'assistant', content: 'already chat' },
        { role: 'user', content: 'plain string' },
      ]);
      const scalar = contentsToOpenAiMessages({ prompt: 'x' }, 'sys');
      assert.deepStrictEqual(scalar.messages, [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '{"prompt":"x"}' },
      ]);
    });
  });

  describe('outputToOpenAiMessage', () => {
    it('wraps reply text as an assistant message', () => {
      assert.deepStrictEqual(outputToOpenAiMessage('done'), { role: 'assistant', content: 'done' });
      assert.isNull(outputToOpenAiMessage(undefined));
    });

    it('converts function calls, continuing ids from the input offset', () => {
      const message = outputToOpenAiMessage(
        { text: 'Let me check.', functionCalls: [{ name: 'kb', args: { q: 'x' } }, { id: 'own', name: 'kb', args: {} }] },
        2,
      );
      assert.deepStrictEqual(message, {
        role: 'assistant',
        content: 'Let me check.',
        tool_calls: [
          { id: 'call_2', type: 'function', function: { name: 'kb', arguments: '{"q":"x"}' } },
          { id: 'own', type: 'function', function: { name: 'kb', arguments: '{}' } },
        ],
      });
    });
  });

  describe('fitMessagesToLength', () => {
    it('returns messages unchanged when they fit', () => {
      const messages = [{ role: 'user', content: 'hi' }];
      assert.strictEqual(fitMessagesToLength(messages, 1000), messages);
    });

    it('shortens the system message before dropping conversation turns', () => {
      const messages = [
        { role: 'system', content: 'S'.repeat(5000) },
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'answer' },
      ];
      const fitted = fitMessagesToLength(messages, 300);
      const json = JSON.stringify(fitted);
      assert.isAtMost(json.length, 300);
      assert.doesNotThrow(() => JSON.parse(json));
      assert.match(fitted[0].content, /^S+…\[truncated]$/);
      assert.deepStrictEqual(fitted.slice(1), messages.slice(1));
    });

    it('drops the oldest turns when the conversation alone is too long', () => {
      const messages = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'a'.repeat(200) },
        { role: 'assistant', content: 'b'.repeat(200) },
        { role: 'user', content: 'latest' },
      ];
      const fitted = fitMessagesToLength(messages, 150);
      assert.isAtMost(JSON.stringify(fitted).length, 150);
      assert.strictEqual(fitted[0].role, 'system');
      assert.deepStrictEqual(fitted[fitted.length - 1], { role: 'user', content: 'latest' });
    });
  });
});
