import { assert } from 'chai';
import { ExpressMcp, ModelAdapter } from '../../src/index.js';
import { AgentTool } from '../../src/tools/agent.js';
import { GoogleGrantTool } from '../../src/tools/googleGrant.js';
import {
  KnowledgeBaseGetTool,
  KnowledgeBaseListTool,
  KnowledgeBaseSearchTool
} from '../../src/tools/knowledgeBase.js';
import { ResetSessionTool, SessionTool } from '../../src/tools/session.js';
import { createTestAuthMcp } from '../authTestUtils.js';
import { getTestExpressMcpOptions } from '../config.js';

const cases = [
  { tool: new KnowledgeBaseSearchTool({}), title: 'Search documents', hints: [true, false, true, false] },
  { tool: new KnowledgeBaseListTool({}), title: 'List documents', hints: [true, false, true, false] },
  { tool: new KnowledgeBaseGetTool({}), title: 'Read a document', hints: [true, false, true, false] },
  { tool: new SessionTool(), title: 'Who am I', hints: [true, false, true, false] },
  { tool: new ResetSessionTool({}), title: 'Sign out this connection', hints: [false, true, false, false] },
  { tool: new GoogleGrantTool({}), title: 'Manage Google access', hints: [false, true, false, true] },
  { tool: new AgentTool({}), title: 'Ask the assistant', hints: [false, false, false, true] }
];

describe('built-in tool annotations', () => {
  for (const { tool, title, hints } of cases) {
    it(`${tool.name} describes itself`, () => {
      const [readOnlyHint, destructiveHint, idempotentHint, openWorldHint] = hints;
      const definition = tool.getDefinition();
      assert.strictEqual(definition.title, title);
      assert.deepStrictEqual(definition.annotations, {
        title,
        readOnlyHint,
        destructiveHint,
        idempotentHint,
        openWorldHint
      });
    });
  }

  it('sends the title of every registered tool in tools/list, prefixed or not', () => {
    const names = cases.map(({ tool }) => tool.name);
    for (const name of [undefined, 'svc']) {
      const expressMcp = createTestAuthMcp(
        {
          provider: 'google',
          googleExtraScopes: ['https://www.googleapis.com/auth/contacts.readonly'],
          idpTokenEncryptionKey: 'k'.repeat(32)
        },
        { name, enableKnowledgeBase: true, agent: { enabled: true, adapter: new ModelAdapter(), systemInstruction: 'test' } }
      );
      const definitions = expressMcp.toolRegistry.getToolDefinitions();
      assert.sameMembers(
        definitions.map((definition) => definition.name),
        names.map((toolName) => (name ? `${name}_${toolName}` : toolName))
      );
      for (const definition of definitions) {
        const originalName = name ? definition.name.slice(name.length + 1) : definition.name;
        const { title } = cases.find(({ tool }) => tool.name === originalName);
        assert.strictEqual(definition.title, title, definition.name);
        assert.strictEqual(definition.annotations.title, title, definition.name);
      }
    }
  });

  it('registers neither session tool without auth', () => {
    const expressMcp = new ExpressMcp(getTestExpressMcpOptions());
    assert.isFalse(expressMcp.hasRegisteredTool('session'));
    assert.isFalse(expressMcp.hasRegisteredTool('reset_session'));
  });

  it('keeps both session tools from the built-in agent', () => {
    for (const name of [undefined, 'svc']) {
      const expressMcp = createTestAuthMcp({}, {
        name,
        agent: { enabled: true, adapter: new ModelAdapter(), systemInstruction: 'test' }
      });
      for (const toolName of ['session', 'reset_session']) {
        assert.isTrue(expressMcp.hasRegisteredTool(toolName));
        assert.isFalse(expressMcp.agent._isToolAvailable(expressMcp.toolRegistry.resolveName(toolName)));
      }
    }
  });
});

describe('session tool inputs', () => {
  it('rejects reset_session', async () => {
    const tool = new SessionTool();
    assert.throws(() => tool.validateInput({ action: 'reset_session' }), /allowed values/);
    let error;
    try {
      await tool.execute({ action: 'reset_session' }, { user: { jti: 'j1' } });
    } catch (caught) {
      error = caught;
    }
    assert.strictEqual(error?.message, 'Unknown action: reset_session');
  });

  it('takes no arguments on reset_session', () => {
    const tool = new ResetSessionTool({});
    assert.doesNotThrow(() => tool.validateInput({}));
    assert.throws(() => tool.validateInput({ action: 'reset_session' }), /additional properties/);
  });
});
