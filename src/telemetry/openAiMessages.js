/**
 * Convert model-adapter request/response shapes into OpenAI-format chat messages
 * for LLM span `input.value` / `output.value`.
 *
 * OTLP backends that render chat (Langfuse, Phoenix, …) understand
 * `[{ role: 'system'|'user'|'assistant'|'tool', content }]`, with assistant
 * `tool_calls[].function.arguments` as a JSON string and tool results carrying the
 * matching `tool_call_id`. Gemini `contents` (`[{ role, parts }]`) are not rendered
 * as chat, so they are converted here.
 *
 * Gemini function calls usually have no id. Ids are then synthesized from the call's
 * position in the request (`call_0`, `call_1`, …). Each round's request is the previous
 * round's request plus new turns, so the same call keeps the same id across rounds,
 * and an LLM span's output ids match the next round's input ids.
 */

/**
 * @typedef {Object} OpenAiToolCall
 * @property {string} id
 * @property {'function'} type
 * @property {{ name: string, arguments: string }} function
 */

/**
 * @typedef {Object} OpenAiMessage
 * @property {'system'|'user'|'assistant'|'tool'} role
 * @property {string|null} content
 * @property {OpenAiToolCall[]} [tool_calls]
 * @property {string} [tool_call_id]
 * @property {string} [name]
 */

/**
 * @param {number} index
 * @returns {string}
 */
function syntheticToolCallId(index) {
  return `call_${index}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toJsonString(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined) {
    return '{}';
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * @param {unknown} role
 * @returns {'system'|'user'|'assistant'|'tool'}
 */
function mapRole(role) {
  if (role === 'model' || role === 'assistant') {
    return 'assistant';
  }
  if (role === 'system') {
    return 'system';
  }
  if (role === 'tool' || role === 'function') {
    return 'tool';
  }
  return 'user';
}

/**
 * Visible text of Gemini parts (thought parts excluded), or null when none.
 * @param {Array<unknown>} parts
 * @returns {string|null}
 */
function partsText(parts) {
  const chunks = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') {
      continue;
    }
    if (part.thought === true) {
      continue;
    }
    if (typeof part.text === 'string' && part.text.length > 0) {
      chunks.push(part.text);
    }
  }
  return chunks.length > 0 ? chunks.join('') : null;
}

/**
 * Tracks tool-call ids so tool results reference the call that produced them.
 */
class ToolCallIds {
  /**
   * @param {number} [offset=0] - number of calls already assigned
   */
  constructor(offset = 0) {
    this.count = offset;
    /** @type {Map<string, string[]>} */
    this.pendingByName = new Map();
    /** @type {string[]} */
    this.pending = [];
  }

  /**
   * @param {string} name
   * @param {unknown} explicitId
   * @returns {string}
   */
  assignCall(name, explicitId) {
    const id = typeof explicitId === 'string' && explicitId
      ? explicitId
      : syntheticToolCallId(this.count);
    this.count += 1;
    const queue = this.pendingByName.get(name) ?? [];
    queue.push(id);
    this.pendingByName.set(name, queue);
    this.pending.push(id);
    return id;
  }

  /**
   * @param {string} name
   * @param {unknown} explicitId
   * @returns {string}
   */
  resolveResult(name, explicitId) {
    if (typeof explicitId === 'string' && explicitId) {
      this._consume(explicitId);
      return explicitId;
    }
    const queue = this.pendingByName.get(name);
    const id = queue && queue.length > 0 ? queue[0] : this.pending[0];
    if (id === undefined) {
      const orphan = syntheticToolCallId(this.count);
      this.count += 1;
      return orphan;
    }
    this._consume(id);
    return id;
  }

  /**
   * @param {string} id
   * @private
   */
  _consume(id) {
    const at = this.pending.indexOf(id);
    if (at !== -1) {
      this.pending.splice(at, 1);
    }
    for (const [name, queue] of this.pendingByName) {
      const qi = queue.indexOf(id);
      if (qi !== -1) {
        queue.splice(qi, 1);
        if (queue.length === 0) {
          this.pendingByName.delete(name);
        }
        return;
      }
    }
  }
}

/**
 * @param {unknown} part
 * @returns {{ name: string, args: unknown, id?: unknown }|null}
 */
function functionCallOf(part) {
  if (!part || typeof part !== 'object' || !part.functionCall || typeof part.functionCall !== 'object') {
    return null;
  }
  return part.functionCall;
}

/**
 * @param {unknown} part
 * @returns {{ name: string, response: unknown, id?: unknown }|null}
 */
function functionResponseOf(part) {
  if (
    !part
    || typeof part !== 'object'
    || !part.functionResponse
    || typeof part.functionResponse !== 'object'
  ) {
    return null;
  }
  return part.functionResponse;
}

/**
 * Convert one Gemini `{ role, parts }` content into one or more OpenAI messages.
 * @param {{ role?: unknown, parts: Array<unknown> }} content
 * @param {ToolCallIds} ids
 * @returns {OpenAiMessage[]}
 */
function convertGeminiContent(content, ids) {
  const role = mapRole(content.role);
  const parts = content.parts;
  const text = partsText(parts);

  const calls = parts.map(functionCallOf).filter(Boolean);
  if (calls.length > 0) {
    /** @type {OpenAiMessage} */
    const message = {
      role: 'assistant',
      content: text,
      tool_calls: calls.map((fc) => {
        const name = String(fc.name ?? '');
        return {
          id: ids.assignCall(name, fc.id),
          type: 'function',
          function: { name, arguments: toJsonString(fc.args ?? {}) },
        };
      }),
    };
    return [message];
  }

  const responses = parts.map(functionResponseOf).filter(Boolean);
  if (responses.length > 0) {
    /** @type {OpenAiMessage[]} */
    const messages = responses.map((fr) => {
      const name = String(fr.name ?? '');
      return {
        role: 'tool',
        tool_call_id: ids.resolveResult(name, fr.id),
        name,
        content: toJsonString(fr.response ?? null),
      };
    });
    if (text !== null) {
      messages.push({ role: 'user', content: text });
    }
    return messages;
  }

  return [{ role, content: text ?? '' }];
}

/**
 * Convert model request contents (+ system instruction) into OpenAI-format messages.
 *
 * Accepts Gemini `[{ role, parts }]` contents. Entries already shaped as
 * `{ role, content }` pass through with Gemini role names mapped. A non-array
 * value becomes a single user message.
 *
 * @param {unknown} contents
 * @param {unknown} [systemInstruction]
 * @returns {{ messages: OpenAiMessage[], toolCallCount: number }}
 */
export function contentsToOpenAiMessages(contents, systemInstruction) {
  /** @type {OpenAiMessage[]} */
  const messages = [];
  if (typeof systemInstruction === 'string' && systemInstruction.trim().length > 0) {
    messages.push({ role: 'system', content: systemInstruction });
  }
  const ids = new ToolCallIds();

  if (contents === undefined || contents === null) {
    return { messages, toolCallCount: 0 };
  }
  if (!Array.isArray(contents)) {
    messages.push({ role: 'user', content: toJsonString(contents) });
    return { messages, toolCallCount: 0 };
  }

  for (const entry of contents) {
    if (typeof entry === 'string') {
      messages.push({ role: 'user', content: entry });
      continue;
    }
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    if (Array.isArray(entry.parts)) {
      messages.push(...convertGeminiContent(entry, ids));
      continue;
    }
    if ('content' in entry) {
      /** @type {OpenAiMessage} */
      const message = { ...entry, role: mapRole(entry.role) };
      if (Array.isArray(message.tool_calls)) {
        ids.count += message.tool_calls.length;
      }
      messages.push(message);
      continue;
    }
    messages.push({ role: mapRole(entry.role), content: toJsonString(entry) });
  }
  return { messages, toolCallCount: ids.count };
}

/**
 * Convert one model round's output into an OpenAI-format assistant message.
 *
 * @param {unknown} output - reply text, or `{ text?, functionCalls: [{ name, args, id? }] }`
 * @param {number} [toolCallOffset=0] - tool calls already present in this round's input
 * @returns {OpenAiMessage|null}
 */
export function outputToOpenAiMessage(output, toolCallOffset = 0) {
  if (output === undefined || output === null) {
    return null;
  }
  if (typeof output === 'string') {
    return { role: 'assistant', content: output };
  }
  if (typeof output !== 'object') {
    return { role: 'assistant', content: String(output) };
  }
  const functionCalls = Array.isArray(output.functionCalls) ? output.functionCalls : [];
  const text = typeof output.text === 'string' && output.text.length > 0 ? output.text : null;
  if (functionCalls.length === 0) {
    return { role: 'assistant', content: text ?? toJsonString(output) };
  }
  const ids = new ToolCallIds(toolCallOffset);
  return {
    role: 'assistant',
    content: text,
    tool_calls: functionCalls
      .filter((fc) => fc && typeof fc === 'object')
      .map((fc) => {
        const name = String(fc.name ?? '');
        return {
          id: ids.assignCall(name, fc.id),
          type: 'function',
          function: { name, arguments: toJsonString(fc.args ?? {}) },
        };
      }),
  };
}

const TRUNCATION_MARKER = '…[truncated]';

/**
 * Shrink a message list so its JSON fits in maxLength, preferring to cut the
 * (usually long, repeated every round) system message before conversation turns.
 *
 * 1. Shorten the leading system message's content.
 * 2. If still too long, drop the oldest non-system messages, keeping at least the last one.
 *
 * The caller still hard-truncates the result: a single message longer than maxLength
 * cannot be made to fit.
 *
 * @param {OpenAiMessage[]} messages
 * @param {number} maxLength
 * @returns {OpenAiMessage[]}
 */
export function fitMessagesToLength(messages, maxLength) {
  const size = (list) => JSON.stringify(list).length;
  if (size(messages) <= maxLength) {
    return messages;
  }
  let out = messages.slice();
  const first = out[0];
  if (first && first.role === 'system' && typeof first.content === 'string') {
    const withoutSystemContent = size([{ ...first, content: TRUNCATION_MARKER }, ...out.slice(1)]);
    const budget = maxLength - withoutSystemContent;
    // JSON escaping can grow content; trim until it fits.
    let keep = Math.max(0, Math.min(first.content.length, budget));
    let trimmed = { ...first, content: first.content.slice(0, keep) + TRUNCATION_MARKER };
    while (keep > 0 && size([trimmed, ...out.slice(1)]) > maxLength) {
      keep = Math.max(0, keep - Math.max(16, Math.ceil(keep / 8)));
      trimmed = { ...first, content: first.content.slice(0, keep) + TRUNCATION_MARKER };
    }
    out = [trimmed, ...out.slice(1)];
  }
  const hasSystem = out[0] && out[0].role === 'system';
  const minLength = hasSystem ? 2 : 1;
  while (out.length > minLength && size(out) > maxLength) {
    out.splice(hasSystem ? 1 : 0, 1);
  }
  return out;
}
