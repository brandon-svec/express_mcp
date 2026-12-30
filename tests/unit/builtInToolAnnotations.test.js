import { assert } from 'chai';
import { AgentTool } from '../../src/tools/agent.js';
import { GoogleGrantTool } from '../../src/tools/googleGrant.js';
import {
  KnowledgeBaseGetTool,
  KnowledgeBaseListTool,
  KnowledgeBaseSearchTool
} from '../../src/tools/knowledgeBase.js';
import { SessionTool } from '../../src/tools/session.js';

const cases = [
  { tool: new KnowledgeBaseSearchTool({}), hints: [true, false, true, false] },
  { tool: new KnowledgeBaseListTool({}), hints: [true, false, true, false] },
  { tool: new KnowledgeBaseGetTool({}), hints: [true, false, true, false] },
  { tool: new SessionTool({}), hints: [false, true, false, false] },
  { tool: new GoogleGrantTool({}), hints: [false, true, false, true] },
  { tool: new AgentTool({}), hints: [false, false, false, true] }
];

describe('built-in tool annotations', () => {
  for (const { tool, hints } of cases) {
    it(`${tool.name} describes itself`, () => {
      const [readOnlyHint, destructiveHint, idempotentHint, openWorldHint] = hints;
      assert.deepStrictEqual(tool.getDefinition().annotations, {
        readOnlyHint,
        destructiveHint,
        idempotentHint,
        openWorldHint
      });
    });
  }
});
