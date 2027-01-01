import { Router } from 'express';
import pino from 'pino';
import { readFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ToolRegistry } from './toolRegistry.js';
import { ToolExecution } from './toolExecution.js';
import { HookRegistry } from './hookRegistry.js';
import { KnowledgeBase } from './knowledgeBase.js';
import { ResourceRegistry } from './resourceRegistry.js';
import { AuthManager } from './authManager.js';
import { userLogFields } from '../authz.js';
import { buildAuthOptions } from '../buildAuthOptions.js';
import { normalizeAuthProviders, validateAuthOptions } from '../authConfig.js';
import { 
  KnowledgeBaseSearchTool,
  KnowledgeBaseListTool,
  KnowledgeBaseGetTool
} from '../tools/knowledgeBase.js';
import { ResetSessionTool, SessionTool } from '../tools/session.js';
import { GoogleGrantTool } from '../tools/googleGrant.js';
import { Agent } from '../agents/agent.js';
import { buildDomainExpertManifest } from '../agents/manifest.js';
import { GeminiAdapter } from '../agents/geminiAdapter.js';
import { InMemoryHistoryStore } from '../agents/historyStore.js';
import { AgentTool } from '../tools/agent.js';
import {
  normalizeTelemetryConfig,
  TelemetryEngine,
} from '../telemetry/index.js';
import { parseDurationToSeconds } from '../stores/sessionTtl.js';
import {
  ownsMcpTransportSession,
  replayMcpTransportInitialize,
} from '../mcpTransportRecovery.js';
import {
  hasInitialize,
  isAnonymousRequest,
  isPublicBody,
  normalizePublicAccess,
} from '../publicAccess.js';

const packageVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

/**
 * ExpressMcp class that provides MCP functionality
 */
export class ExpressMcp {
  /**
   * Create a new ExpressMcp instance
   * @param {Object} [options={}] - Configuration options
   * @param {string} [options.name] - Name for this ExpressMcp instance (used in logging and as MCP serverInfo.name)
   * @param {string} [options.version] - Host application version reported as MCP serverInfo.version
   * @param {boolean} [options.exposeLibraryDetails=false] - Let visitors tell that this library runs the server
   *   (default server name and version, Cursor-specific wording, identity provider User-Agent and more; see README)
   * @param {string} [options.description] - Description appended to knowledge base and agent_ask tool descriptions
   * @param {boolean} [options.enableKnowledgeBase=true] - Whether to register knowledge base tools (kb_search, kb_list, kb_get)
   * @param {Object} [options.logger] - Custom logger instance (must have info, warn, error, debug methods)
   * @param {Object} [options.loggerOptions] - Pino logger options (used only if logger is not provided)
   *   - Use enabled: true/false to control logging
   *   - Tool arguments are never logged for security reasons
   * @param {Object} [options.auth] - Optional OAuth SSO (normalized via buildAuthOptions)
   * @param {boolean} [options.auth.enabled=false] - Enable Bearer JWT auth on MCP routes
   * @param {string} [options.auth.baseUrl] - Public origin; issuer derived as baseUrl + resourcePath
   * @param {string} [options.auth.callbackUrl] - OAuth redirect URI (e.g. https://host/mcp/auth/callback)
   * @param {string} [options.auth.jwtSecret] - Secret for signing MCP session JWTs
   * @param {string} [options.auth.jwtExpiresIn] - JWT expiry (e.g. `7d`)
   * @param {string} [options.auth.sessionSecret] - express-session secret for OAuth handshake
   * @param {Object} [options.auth.providers] - { github|google: { clientId, clientSecret }, apple: { clientId, teamId, keyId, privateKey } }
   * @param {string} [options.auth.provider] - Single-provider shorthand name
   * @param {string} [options.auth.clientId] - Single-provider client ID
   * @param {string} [options.auth.clientSecret] - Single-provider client secret
   * @param {string} [options.auth.issuer] - Override derived issuer
   * @param {string} [options.auth.resourcePath] - MCP mount path (default `/mcp`)
   * @param {string[]} [options.auth.allowedUsers] - Optional allowlist; `[]` = any authenticated user
   * @param {Object} [options.agent] - Optional generic LLM agent over the tool registry
   * @param {boolean} [options.agent.enabled=false] - Enable the in-process agent
   * @param {boolean} [options.agent.exposeTool=true] - Register agent_ask MCP tool when enabled
   * @param {string} [options.agent.description] - Custom base description for the agent_ask MCP tool
   * @param {boolean} [options.agent.allowUnauthenticated=false] - Allow agent when auth is disabled (default: require auth)
   * @param {string[]} [options.agent.toolAllowlist] - If set, agent may only call these tool names
   * @param {string[]} [options.agent.excludeTools] - Additional tool names the agent must not call (merged with session/agent_ask exclusions)
   * @param {string} [options.agent.systemInstruction] - System prompt for the agent
   * @param {boolean} [options.agent.includeDomainManifest=true] - Append Turn-0 domain expert manifest (identity + playbooks) to systemInstruction; set false for raw unaugmented prompts
   * @param {import('../agents/modelAdapter.js').ModelAdapter} [options.agent.adapter] - Custom model adapter
   * @param {{ apiKey: string, model: string }} [options.agent.gemini] - Gemini config when adapter omitted
   * @param {import('../agents/historyStore.js').InMemoryHistoryStore|import('../agents/redisHistoryStore.js').RedisHistoryStore|{ get: Function, append: Function }} [options.agent.history] - Custom history store (sync or async)
   * @param {number} [options.agent.historyWindowMinutes=60] - TTL for default in-memory history
   * @param {number} [options.agent.historyMaxTurns] - Max stored turns for default in-memory history (oldest first)
   * @param {'full'|'omit'|'digest'} [options.agent.historyToolTurns='full'] - Store tool-loop parts in history (`omit` keeps user text + final reply only; `digest` stores HOST_TOOLS JSON + reply via historyToolDigest)
   * @param {(toolName: string, args: object, result: unknown) => object} [options.agent.historyToolDigest] - Required when historyToolTurns is digest
   * @param {number} [options.agent.maxToolRounds=8] - Max tool-call rounds per message
   * @param {string} [options.permissionMode='default'] - Default permission mode for hooks (`default` or `ask_for_approval`)
   * @param {Object} [options.telemetry] - Optional OTLP GenAI / OpenInference exporter (see docs/TELEMETRY.md)
   * @param {boolean} [options.telemetry.enabled=false] - Enable span export when true
   * @param {'http/json'|'http/protobuf'|'grpc'} [options.telemetry.protocol] - Required when enabled (no inference)
   * @param {string} [options.telemetry.endpoint] - Collector URL (HTTP appends /v1/traces; gRPC does not)
   * @param {Record<string, string>} [options.telemetry.headers] - Extra HTTP headers / gRPC metadata
   * @param {string} [options.telemetry.serviceName] - Resource service.name (default: options.name or express-mcp)
   * @param {boolean} [options.telemetry.captureParameters=true] - Include sanitized input.value
   * @param {boolean} [options.telemetry.captureResults=true] - Include sanitized output.value
   * @param {number} [options.telemetry.maxAttributeLength=4096] - Max chars for stringified attributes
   * @param {string[]} [options.telemetry.sanitizeKeys] - Keys redacted to [REDACTED] at any depth
   * @param {number} [options.telemetry.batchMaxSpans=50] - Flush when this many spans are queued
   * @param {number} [options.telemetry.batchTimeoutMs=1000] - Max wait before background flush
   * @param {number} [options.telemetry.maxQueueSize=1000] - Bounded queue; drops oldest when full
   * @param {number} [options.telemetry.maxSockets=10] - Max keep-alive TCP sockets
   * @param {number} [options.telemetry.keepAliveTimeoutMs=30000] - Keep-alive duration
   * @param {number} [options.telemetry.maxRetries=3] - Retries on 429/502/503/504
   * @param {number} [options.telemetry.requestTimeoutMs=5000] - Per-dispatch timeout
   * @param {(user: object|null) => (string|null|Promise<string|null>)} [options.resolveUserId]
   *   Optional host callback that maps the authenticated JWT user to a stable OpenInference
   *   `user.id` for MCP tool spans. When set, the returned id is stamped on session context
   *   (`userId` and `user.id`) before tools run. JWT `sub` remains on the user object for auth.
   * @param {{ tools: string[], listTools: string[] }} [options.publicAccess] - Let callers without a
   *   token connect, see `listTools` and call `tools`. Requires auth. The host must rate-limit these calls.
   * @param {(input: { user: object|null, tools: object[] }) => (object[]|Promise<object[]>)} [options.listTools]
   *   Shapes each `tools/list` result: may drop tools or edit descriptions. Not access control.
   */
  constructor(options = {}) {
    this.options = Object.assign({
      enableKnowledgeBase: true, // Default true
      loggerOptions: {
        level: 'info',
        name: 'express-mcp',
        enabled: true // Default enabled
      },
      auth: {
        enabled: false
      }
    }, options);

    if (options.auth) {
      this.options.auth = buildAuthOptions(options.auth);
    }

    if (
      options.resolveUserId !== undefined
      && typeof options.resolveUserId !== 'function'
    ) {
      throw new Error('resolveUserId must be a function when provided');
    }
    this.resolveUserId = typeof options.resolveUserId === 'function'
      ? options.resolveUserId
      : null;

    if (options.listTools !== undefined && typeof options.listTools !== 'function') {
      throw new Error('listTools must be a function when provided');
    }
    this.listTools = options.listTools ?? null;

    this.publicAccess = normalizePublicAccess(options.publicAccess, {
      authEnabled: this.options.auth?.enabled === true,
    });

    if (
      options.exposeLibraryDetails !== undefined
      && typeof options.exposeLibraryDetails !== 'boolean'
    ) {
      throw new Error('exposeLibraryDetails must be a boolean when provided');
    }
    this.exposeLibraryDetails = options.exposeLibraryDetails === true;

    if (
      options.version !== undefined
      && (typeof options.version !== 'string' || !options.version.trim())
    ) {
      throw new Error('version must be a non-empty string when provided');
    }
    this.version = options.version;

    // Store the instance name and description
    this.name = this.options.name;
    this.description = this.options.description;
    this.permissionMode = this.options.permissionMode ?? 'default';
    
    // Initialize logger
    this._initializeLogger();

    this.telemetryEngine = null;
    const telemetryConfig = normalizeTelemetryConfig(this.options.telemetry, {
      name: this.name,
    });
    if (telemetryConfig.enabled) {
      this.telemetryEngine = new TelemetryEngine({
        config: telemetryConfig,
        packageVersion,
        logger: this.logger,
      });
      this.logger.info(
        { endpoint: telemetryConfig.endpoint, serviceName: telemetryConfig.serviceName },
        'Telemetry enabled'
      );
    }

    this.hookRegistry = new HookRegistry({
      logger: this.logger
    });
    
    this.toolRegistry = new ToolRegistry({
      logger: this.logger,
      hookRegistry: this.hookRegistry,
      telemetryEngine: this.telemetryEngine,
    });
    this.knowledgeBase = new KnowledgeBase({
      logger: this.logger,
      description: this.description
    });

    this.resourceRegistry = new ResourceRegistry({
      logger: this.logger,
      knowledgeBase: this.options.enableKnowledgeBase ? this.knowledgeBase : null,
      namespace: this.name || 'documents',
    });
    
    if (this.options.enableKnowledgeBase) {
      this.toolRegistry.register(new KnowledgeBaseSearchTool(this.knowledgeBase), this.name);
      this.toolRegistry.register(new KnowledgeBaseListTool(this.knowledgeBase), this.name);
      this.toolRegistry.register(new KnowledgeBaseGetTool(this.knowledgeBase, {
        exposeLibraryDetails: this.exposeLibraryDetails,
      }), this.name);
    }

    this.authManager = null;
    this.enabledAuthProviders = [];
    if (this.options.auth?.enabled) {
      this._initializeAuth();
      this.toolRegistry.register(new SessionTool(), this.name);
      this.toolRegistry.register(new ResetSessionTool(this.authManager, {
        exposeLibraryDetails: this.exposeLibraryDetails,
      }), this.name);
      if (
        Array.isArray(this.options.auth.googleExtraScopes) &&
        this.options.auth.googleExtraScopes.length > 0
      ) {
        this.toolRegistry.register(new GoogleGrantTool(this.authManager), this.name);
      }
    } else {
      this.logger.warn(
        'Auth is disabled: MCP endpoints are unauthenticated. Enable options.auth for internet-facing deployments.'
      );
    }

    this.agent = null;
    this.agentTool = null;
    this._initializeAgent();
    this._syncKnownToolNames();

    this.logger.info('ExpressMcp instance initialized successfully');
  }

  /**
   * Initialize Agent when agent.enabled is true.
   * @private
   */
  _initializeAgent() {
    const agentOpts = this.options.agent;
    if (!agentOpts || agentOpts.enabled !== true) {
      return;
    }

    const authEnabled = this.options.auth?.enabled === true;
    if (!authEnabled && agentOpts.allowUnauthenticated !== true) {
      throw new Error(
        'agent.enabled requires auth.enabled, or set agent.allowUnauthenticated: true'
      );
    }

    if (typeof agentOpts.systemInstruction !== 'string' || !agentOpts.systemInstruction.trim()) {
      throw new Error('agent.systemInstruction is required when agent is enabled');
    }

    let adapter = agentOpts.adapter;
    if (!adapter) {
      if (!agentOpts.gemini) {
        throw new Error('agent.gemini is required when agent is enabled without agent.adapter');
      }
      adapter = new GeminiAdapter(agentOpts.gemini);
    }

    const historyWindowMinutes = agentOpts.historyWindowMinutes ?? 60;
    if (typeof historyWindowMinutes !== 'number' || !Number.isInteger(historyWindowMinutes) || historyWindowMinutes <= 0) {
      throw new Error(`Invalid agent.historyWindowMinutes: ${historyWindowMinutes}`);
    }

    let historyMaxTurns;
    if (agentOpts.historyMaxTurns !== undefined) {
      historyMaxTurns = agentOpts.historyMaxTurns;
      if (typeof historyMaxTurns !== 'number' || !Number.isInteger(historyMaxTurns) || historyMaxTurns < 1) {
        throw new Error(`Invalid agent.historyMaxTurns: ${historyMaxTurns}`);
      }
    }

    const historyToolTurns = agentOpts.historyToolTurns === undefined
      ? 'full'
      : agentOpts.historyToolTurns;
    if (
      historyToolTurns !== 'full'
      && historyToolTurns !== 'omit'
      && historyToolTurns !== 'digest'
    ) {
      throw new Error(`Invalid agent.historyToolTurns: ${historyToolTurns}`);
    }

    let historyToolDigest;
    if (historyToolTurns === 'digest') {
      if (typeof agentOpts.historyToolDigest !== 'function') {
        throw new Error('agent.historyToolDigest is required when historyToolTurns is digest');
      }
      historyToolDigest = agentOpts.historyToolDigest;
    } else if (agentOpts.historyToolDigest !== undefined) {
      throw new Error('agent.historyToolDigest is only valid when historyToolTurns is digest');
    }

    let history;
    if (agentOpts.history) {
      if (historyMaxTurns !== undefined) {
        throw new Error('agent.historyMaxTurns applies only to the default in-memory history store');
      }
      history = agentOpts.history;
    } else {
      const storeOptions = { windowMinutes: historyWindowMinutes };
      if (historyMaxTurns !== undefined) {
        storeOptions.maxTurns = historyMaxTurns;
      }
      history = new InMemoryHistoryStore(storeOptions);
    }

    const maxToolRounds = agentOpts.maxToolRounds ?? 8;
    if (typeof maxToolRounds !== 'number' || !Number.isInteger(maxToolRounds) || maxToolRounds < 1) {
      throw new Error(`Invalid agent.maxToolRounds: ${maxToolRounds}`);
    }

    const exposeTool = agentOpts.exposeTool !== false;

    const excludeTools = new Set(exposeTool ? ['agent_ask'] : []);
    excludeTools.add('session');
    excludeTools.add('reset_session');
    if (this.name) {
      excludeTools.add(`${this.name}_session`);
      excludeTools.add(`${this.name}_reset_session`);
      if (exposeTool) {
        excludeTools.add(`${this.name}_agent_ask`);
      }
    }
    if (agentOpts.excludeTools !== undefined) {
      if (!Array.isArray(agentOpts.excludeTools)) {
        throw new Error('agent.excludeTools must be an array of tool names when provided');
      }
      for (const name of agentOpts.excludeTools) {
        if (typeof name !== 'string' || name.length === 0) {
          throw new Error('agent.excludeTools entries must be non-empty strings');
        }
        excludeTools.add(name);
      }
    }

    let toolAllowlist;
    if (agentOpts.toolAllowlist !== undefined) {
      if (!Array.isArray(agentOpts.toolAllowlist)) {
        throw new Error('agent.toolAllowlist must be an array of tool names when provided');
      }
      toolAllowlist = agentOpts.toolAllowlist;
    }

    const includeDomainManifest = agentOpts.includeDomainManifest !== false;
    const manifestResolver = includeDomainManifest
      ? (_activeNames, _availableNames) => buildDomainExpertManifest({
        serverName: this.name,
        serviceDescription: this.description,
        agentDescription: agentOpts.description,
        playbooks: this.resourceRegistry.getPlaybooksManifest(),
      })
      : null;

    this.agent = new Agent({
      adapter,
      toolRegistry: this.toolRegistry,
      systemInstruction: agentOpts.systemInstruction,
      history,
      maxToolRounds,
      historyToolTurns,
      historyToolDigest,
      excludeTools: [...excludeTools],
      toolAllowlist,
      requireUser: authEnabled,
      logger: this.logger,
      hookRegistry: this.hookRegistry,
      permissionMode: this.permissionMode,
      telemetryEngine: this.telemetryEngine,
      manifestResolver,
    });

    if (exposeTool) {
      this.agentTool = new AgentTool(this.agent, {
        description: agentOpts.description,
        serviceDescription: this.description,
        knowledgeBase: this.options.enableKnowledgeBase ? this.knowledgeBase : null,
        getPlaybooksManifest: () => this.resourceRegistry.getPlaybooksManifest(),
      });
      this.toolRegistry.register(this.agentTool, this.name);
      this.logger.info({ toolName: this.agentTool.name }, 'Agent MCP tool registered');
    }

    this.logger.info('Agent enabled');
  }

  /**
   * Sync registered tool names (prefixed + original) into the knowledge base
   * for auto-associating playbook documents with tools.
   * @private
   */
  _syncKnownToolNames () {
    if (!this.knowledgeBase) {
      return;
    }
    const names = new Set([
      ...this.toolRegistry.getTools().map((t) => t.name),
      ...this.toolRegistry.nameMapping.keys(),
    ]);
    this.knowledgeBase.setKnownToolNames(names);
  }

  /**
   * Drain the telemetry batch queue and destroy keep-alive sockets.
   * Hosts should call this on process shutdown when telemetry is enabled.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.telemetryEngine) {
      await this.telemetryEngine.shutdown();
    }
  }

  /**
   * @returns {import('../agents/agent.js').Agent}
   */
  getAgent() {
    if (!this.agent) {
      throw new Error('Agent is not enabled. Set options.agent.enabled to true.');
    }
    return this.agent;
  }

  /**
   * Execute a tool directly with optional conversation history recording.
   * @param {string} toolName
   * @param {Object} args
   * @param {Object} [options]
   * @param {string} [options.historyKey] - Conversation key to record into
   * @param {string} [options.conversationId] - Alias for historyKey
   * @param {boolean} [options.recordToHistory=false]
   * @param {(result: any, context?: Object) => string|Promise<string>} [options.formatResponse]
   * @param {string} [options.userText]
   * @param {Object|null} [options.user]
   * @param {Object|null} [options.hostContext]
   * @param {Object|null} [options.meta]
   * @param {string} [options.permissionMode]
   * @returns {Promise<{ result: any, formattedText: string }>}
   */
  async executeTool(toolName, args, options = {}) {
    if (typeof toolName !== 'string' || !toolName) {
      throw new Error('toolName is required');
    }
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
      throw new Error('options must be a plain object when provided');
    }
    const toolArgs = args === undefined || args === null ? {} : args;
    if (typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
      throw new Error('args must be a plain object');
    }

    const user = options.user ?? null;
    const historyKey = options.historyKey || options.conversationId || null;
    const recordToHistory = options.recordToHistory === true || Boolean(historyKey);
    const toolContext = {
      execution: new ToolExecution(toolName, null, toolArgs),
      user,
      userId: options.userId ?? user?.id ?? null,
      sessionId: historyKey,
      meta: options.meta || null,
      hostContext: options.hostContext || null,
      permissionMode: options.permissionMode || this.permissionMode || 'default',
    };

    const execution = await this.toolRegistry.executeTool(toolName, toolArgs, toolContext);
    if (execution.status === 'error') {
      const err = execution.getErrorData();
      throw new Error(err.error || 'Tool execution failed');
    }

    const tool = this.toolRegistry.getTool(toolName);
    const formatter = options.formatResponse
      || (tool && typeof tool.formatResponse === 'function' ? tool.formatResponse.bind(tool) : null);
    const formattedText = formatter
      ? await formatter(execution.result, toolContext)
      : (typeof execution.result === 'string'
        ? execution.result
        : JSON.stringify(execution.result, null, 2));
    if (typeof formattedText !== 'string') {
      throw new Error('formatResponse must return a string');
    }

    if (recordToHistory && historyKey && this.agent && this.agent.history) {
      const userText = options.userText || `/${toolName}`;
      await this.agent.history.append(historyKey, [
        { role: 'user', parts: [{ text: userText }] },
        { role: 'model', parts: [{ text: formattedText }] },
      ], {
        recordedAt: new Date(),
        toolNames: [toolName],
      });
    }

    return {
      result: execution.result,
      formattedText,
    };
  }

  /**
   * Record a successful MCP tools/call into agent history when _meta.conversation_id is set.
   * History key matches AgentTool: mcp:{user.sub|anon}:{conversationId}.
   * @param {{
   *   toolName: string,
   *   args: Object,
   *   result: any,
   *   conversationId: string,
   *   user: Object|null,
   * }} params
   * @returns {Promise<void>}
   * @private
   */
  async _recordMcpToolCallToHistory(params) {
    if (!this.agent || !this.agent.history) {
      return;
    }
    const { toolName, result, conversationId, user } = params;
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      return;
    }
    const userScope = user?.sub || 'anon';
    const historyKey = `mcp:${userScope}:${conversationId.trim()}`;
    const tool = this.toolRegistry.getTool(toolName);
    const formatter = tool && typeof tool.formatResponse === 'function'
      ? tool.formatResponse.bind(tool)
      : null;
    const formattedText = formatter
      ? await formatter(result)
      : (typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    if (typeof formattedText !== 'string') {
      throw new Error('formatResponse must return a string');
    }
    await this.agent.history.append(historyKey, [
      { role: 'user', parts: [{ text: `/${toolName}` }] },
      { role: 'model', parts: [{ text: formattedText }] },
    ], {
      recordedAt: new Date(),
      toolNames: [toolName],
    });
  }

  /**
   * Initialize AuthManager when auth is enabled.
   * @private
   */
  _initializeAuth() {
    const auth = this.options.auth;
    validateAuthOptions(auth);

    const { providers, enabledProviders } = normalizeAuthProviders(auth);
    this.enabledAuthProviders = enabledProviders;

    this.authManager = new AuthManager({
      providers,
      callbackUrl: auth.callbackUrl,
      jwtSecret: auth.jwtSecret,
      jwtExpiresIn: auth.jwtExpiresIn,
      sessionSecret: auth.sessionSecret,
      issuer: auth.issuer,
      resourcePath: auth.resourcePath,
      allowedUsers: auth.allowedUsers || [],
      authorizeUser: auth.authorizeUser,
      allowedRedirectUris: auth.allowedRedirectUris || [],
      trustedRedirectHosts: auth.trustedRedirectHosts || [],
      allowAnyHttpsRedirect: auth.allowAnyHttpsRedirect === true,
      loginStateExpiresIn: auth.loginStateExpiresIn,
      onTokenIssued: auth.onTokenIssued,
      postLoginRedirectUrl: auth.postLoginRedirectUrl,
      forbiddenPageUrl: auth.forbiddenPageUrl,
      showTokenOnSuccessPage: auth.showTokenOnSuccessPage === true,
      enableDebugEndpoint: auth.enableDebugEndpoint === true,
      googleExtraScopes: auth.googleExtraScopes || [],
      idpTokenEncryptionKey: auth.idpTokenEncryptionKey,
      sessionStore: auth.sessionStore,
      exposeLibraryDetails: this.exposeLibraryDetails,
      logger: this.logger
    });

  }

  /**
   * Whether authentication is enabled for this instance.
   * @returns {boolean}
   */
  isAuthEnabled() {
    return Boolean(this.authManager);
  }

  /**
   * Deactivate Bearer access token session by JWT jti.
   * @param {string} jti
   * @returns {Promise<boolean>}
   */
  revokeSession(jti) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled');
    }
    return this.authManager.deactivateVerifiedSessionByJti(jti);
  }

  /**
   * Load active standalone session by library-generated session id.
   * @param {string} sessionId
   * @returns {Promise<{ user: Object, context: Record<string, string> }>}
   */
  getVerifiedSession(sessionId) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.getVerifiedSession(sessionId);
  }

  /**
   * Load active standalone session by host context (alias lookup).
   * @param {unknown} context
   * @returns {Promise<{ user: Object, context: Record<string, string> }>}
   */
  getVerifiedSessionByContext(context) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.getVerifiedSessionByContext(context);
  }

  /**
   * Create an incremental Google consent URL for configured extra scopes.
   * @param {{ scopes: string[], context?: unknown, sub?: string }} input
   * @returns {Promise<{ session_id: string, grant_url: string }>}
   */
  createGoogleGrantUrl(input) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.createGoogleGrantUrl(input);
  }

  /**
   * Obtain a fresh Google access token for People API calls.
   * @param {string} sub
   * @param {{ requiredScopes: string[] }} options
   * @returns {Promise<{ accessToken: string, scopes: string[], expiresIn: number|null }>}
   */
  getGoogleAccessToken(sub, options) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.getGoogleAccessToken(sub, options);
  }

  /**
   * Revoke the stored Google IdP grant for a user (Google revoke + delete local row).
   * @param {string} sub
   * @returns {Promise<boolean>}
   */
  revokeGoogleIdpGrant(sub) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.revokeGoogleIdpGrant(sub);
  }

  /**
   * Remove active standalone session for host context (e.g. Telegram sign-out).
   * @param {unknown} context
   * @returns {Promise<boolean>}
   */
  deactivateVerifiedSessionByContext(context) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.deactivateVerifiedSessionByContext(context);
  }

  /**
   * Express router for OAuth login, callback, logout, and /me.
   * Mount at `/auth` when auth is enabled.
   * @param {Object} [sessionOptions] - Options passed to express-session
   * @returns {import('express').Router}
   */
  authRouter(sessionOptions = {}) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.createAuthRouter(sessionOptions);
  }

  /**
   * Express router for MCP OAuth authorization server (DCR, PKCE, metadata).
   * Mount at `/` when auth is enabled.
   * @param {Object} [sessionOptions] - Options passed to express-session
   * @returns {import('express').Router}
   */
  mcpOAuthRouter(sessionOptions = {}) {
    if (!this.authManager) {
      throw new Error('Auth is not enabled. Set options.auth.enabled to true.');
    }
    return this.authManager.createMcpOAuthRouter(sessionOptions);
  }

  /**
   * Combined HTTP router for MCP OAuth, IdP login, and MCP protocol.
   * Mount once on the host app (e.g. `app.use(expressMcp.httpRouter())`).
   * @param {Object} [options]
   * @param {string} [options.mcpPath='/mcp'] - Mount path for MCP OAuth, IdP login, and JSON-RPC
   * @param {boolean} [options.rootAliases=true] - Register OAuth AS routes at site root (set false for secondary mounts)
   * @param {Object} [options.sessionOptions] - Options passed to express-session
   * @returns {import('express').Router}
   */
  httpRouter(options = {}) {
    const mcpPath = options.mcpPath || '/mcp';
    const rootAliases = options.rootAliases === undefined ? true : options.rootAliases;
    if (rootAliases !== true && rootAliases !== false) {
      throw new Error('httpRouter rootAliases must be a boolean when provided');
    }

    if (!this.authManager) {
      this.logger.warn(
        { mcpPath },
        'httpRouter mounted without auth: MCP endpoints are unauthenticated'
      );
      const router = Router();
      router.use(mcpPath, this.router());
      return router;
    }

    const auth = this.options.auth;
    const allowlistInfo =
      typeof auth.authorizeUser === 'function'
        ? { allowlist: 'dynamic' }
        : auth.allowedUsers?.length > 0
          ? { allowedUserCount: auth.allowedUsers.length }
          : { allowlist: 'open' };

    this.logger.info(
      {
        issuer: auth.issuer,
        origin: this.authManager.origin,
        callbackUrl: auth.callbackUrl,
        resourcePath: auth.resourcePath || mcpPath,
        mcpPath,
        rootAliases,
        authPath: this.authManager.authPath,
        providers: this.enabledAuthProviders,
        ...allowlistInfo
      },
      'MCP auth enabled'
    );

    return this.authManager.createHttpRouter({
      mcpRouter: this.router(),
      mcpPath,
      rootAliases,
      sessionOptions: options.sessionOptions || {}
    });
  }

  /**
   * Refresh knowledge base tool descriptions with current state
   * @private
   */
  _refreshKnowledgeBaseToolDescriptions() {
    if (this.options.enableKnowledgeBase) {
      this.knowledgeBase.refreshToolDescriptions();
    }
    this._refreshAgentToolDescription();
  }

  /**
   * Refresh agent_ask tool description from domain tools and KB tags
   * @private
   */
  _refreshAgentToolDescription() {
    if (this.agentTool && typeof this.agentTool.refreshDescription === 'function') {
      this.agentTool.refreshDescription();
    }
  }

  /**
   * Initialize logger based on configuration
   * @private
   */
  _initializeLogger() {
    if (this.options.logger) {
      // Use provided logger instance and add version to all logs
      this.logger = this.options.logger.child({ mcpVersion: packageVersion });
    } else {
      // Always create a Pino logger, use enabled flag to control logging
      const loggerOptions = {
        ...this.options.loggerOptions,
        // Add version to all logs
        base: {
          mcpVersion: packageVersion,
          ...(this.options.loggerOptions?.base || {})
        }
      };
      
      // Override logger name if instance name is provided
      if (this.options.name) {
        loggerOptions.name = this.options.name;
      }
      
      this.logger = pino(loggerOptions);
    }
  }

  /**
   * Register a tool with this MCP instance
   * @param {BaseTool} toolInstance - Instance of a class that extends BaseTool
   */
  registerTool(toolInstance) {
    const result = this.toolRegistry.register(toolInstance);
    this._syncKnownToolNames();
    this._refreshAgentToolDescription();
    this.logger.info({ toolName: toolInstance.name }, 'Tool registered successfully');
    return result;
  }

  /**
   * Unregister a tool from this MCP instance
   * @param {string} toolName - Name of the tool to unregister
   */
  unregisterTool(toolName) {
    const result = this.toolRegistry.unregister(toolName);
    this._syncKnownToolNames();
    this._refreshAgentToolDescription();
    this.logger.info({ toolName }, 'Tool unregistered successfully');
    return result;
  }

  /**
   * Get all registered tools
   * @returns {Array} Array of tool instances
   */
  getRegisteredTools() {
    return this.toolRegistry.getTools();
  }

  /**
   * Check if a tool is registered
   * @param {string} toolName - Name of the tool
   * @returns {boolean} True if the tool is registered
   */
  hasRegisteredTool(toolName) {
    return this.toolRegistry.hasTool(toolName);
  }

  /**
   * Get the count of registered tools
   * @returns {number} Number of registered tools
   */
  getRegisteredToolCount() {
    return this.toolRegistry.getToolCount();
  }

  /**
   * Clear all registered tools
   */
  clearRegisteredTools() {
    const result = this.toolRegistry.clear();
    this._syncKnownToolNames();
    this._refreshAgentToolDescription();
    this.logger.info('All registered tools cleared');
    return result;
  }

  /**
   * Register a custom MCP resource (playbook, SOP, schema)
   * @param {import('./baseResource.js').BaseResource} resource
   */
  registerResource(resource) {
    const result = this.resourceRegistry.register(resource);
    this._refreshAgentToolDescription();
    this.logger.info({ uri: resource.uri }, 'Resource registered successfully');
    return result;
  }

  /**
   * Unregister a custom MCP resource by URI
   * @param {string} uri
   * @returns {boolean}
   */
  unregisterResource(uri) {
    const result = this.resourceRegistry.unregister(uri);
    this._refreshAgentToolDescription();
    this.logger.info({ uri }, 'Resource unregistered successfully');
    return result;
  }

  /**
   * @param {string} uri
   * @returns {boolean}
   */
  hasRegisteredResource(uri) {
    return this.resourceRegistry.has(uri);
  }

  /**
   * @returns {import('./baseResource.js').BaseResource[]}
   */
  getRegisteredResources() {
    return this.resourceRegistry.getRegistered();
  }

  /**
   * Clear all custom (non-KnowledgeBase) registered resources
   */
  clearRegisteredResources() {
    const result = this.resourceRegistry.clear();
    this.logger.info('All registered resources cleared');
    return result;
  }

  /**
   * Register a lifecycle hook with this MCP instance
   * @param {import('./baseHook.js').BaseHook} hookInstance
   */
  registerHook(hookInstance) {
    const result = this.hookRegistry.register(hookInstance);
    this.logger.info({ hookName: hookInstance.name }, 'Hook registered successfully');
    return result;
  }

  /**
   * Unregister a hook by name
   * @param {string} hookName
   */
  unregisterHook(hookName) {
    const result = this.hookRegistry.unregister(hookName);
    this.logger.info({ hookName }, 'Hook unregistered successfully');
    return result;
  }

  /**
   * @returns {Array} Registered hook instances in registration order
   */
  getRegisteredHooks() {
    return this.hookRegistry.getAllHooks();
  }

  /**
   * @param {string} hookName
   * @returns {boolean}
   */
  hasRegisteredHook(hookName) {
    return this.hookRegistry.hasHook(hookName);
  }

  /**
   * @returns {number}
   */
  getRegisteredHookCount() {
    return this.hookRegistry.getHookCount();
  }

  /**
   * Clear all registered hooks
   */
  clearRegisteredHooks() {
    const result = this.hookRegistry.clear();
    this.logger.info('All registered hooks cleared');
    return result;
  }

  /**
   * Get the knowledge base instance
   * @returns {KnowledgeBase} Knowledge base instance
   */
  getKnowledgeBase() {
    return this.knowledgeBase;
  }

  /**
   * Add a document to the knowledge base
   * @param {string} id - Unique document identifier
   * @param {Object} document - Document object with title, content, metadata
   * @returns {Promise<Object>} Result object with success status and document ID
   */
  async addDocument(id, document) {
    try {
      const result = await this.knowledgeBase.addDocument(id, document);
      this._refreshKnowledgeBaseToolDescriptions();
      this.logger.info({ documentId: id }, 'Document added successfully');
      return result;
    } catch (error) {
      this.logger.error({ documentId: id, error: error.message }, 'Failed to add document');
      throw error;
    }
  }

  /**
   * Update an existing document in the knowledge base
   * @param {string} id - Document ID
   * @param {Object} updates - Document updates
   * @returns {Promise<Object>} Result object with success status and document ID
   */
  async updateDocument(id, updates) {
    try {
      const result = await this.knowledgeBase.updateDocument(id, updates);
      this._refreshKnowledgeBaseToolDescriptions();
      this.logger.info({ documentId: id }, 'Document updated successfully');
      return result;
    } catch (error) {
      this.logger.error({ documentId: id, error: error.message }, 'Failed to update document');
      throw error;
    }
  }

  /**
   * Remove a document from the knowledge base
   * @param {string} id - Document ID
   * @returns {Promise<Object>} Result object with success status and document ID
   */
  async removeDocument(id) {
    try {
      const result = await this.knowledgeBase.removeDocument(id);
      this._refreshKnowledgeBaseToolDescriptions();
      this.logger.info({ documentId: id }, 'Document removed successfully');
      return result;
    } catch (error) {
      this.logger.error({ documentId: id, error: error.message }, 'Failed to remove document');
      throw error;
    }
  }

  /**
   * Get knowledge base statistics
   * @returns {Promise<Object>} Statistics about the knowledge base
   */
  async getKnowledgeBaseStats() {
    return await this.knowledgeBase.getStats();
  }

  /**
   * Build an SDK McpServer with tools registered from ToolRegistry.
   * @param {{
   *   user?: Object|null,
   *   userId?: string|null,
   *   extraInstructions?: string|null,
   *   permissionMode?: string,
   *   sessionId?: string|null,
   *   meta?: Object,
   *   anonymous?: boolean,
   * }} [context] - `anonymous` builds a tools-only server limited to `publicAccess.listTools`
   * @returns {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer}
   * @private
   */
  _buildMcpServer(context = {}) {
    const anonymous = context.anonymous === true;
    const serverName = this.name
      || (this.exposeLibraryDetails ? '@express-mcp/express-mcp' : 'mcp-server');
    const serverVersion = this.version
      ?? (this.exposeLibraryDetails ? packageVersion : '0.0.0');
    const serverOptions = {
      capabilities: {
        tools: {},
        ...(anonymous ? {} : { resources: {} })
      }
    };
    const instructionParts = [];
    if (typeof this.description === 'string' && this.description.trim().length > 0) {
      instructionParts.push(this.description.trim());
    }
    if (typeof context.extraInstructions === 'string' && context.extraInstructions.trim().length > 0) {
      instructionParts.push(context.extraInstructions.trim());
    }
    if (instructionParts.length > 0) {
      serverOptions.instructions = instructionParts.join('\n');
    }

    const mcpServer = new McpServer(
      {
        name: serverName,
        version: serverVersion
      },
      serverOptions
    );

    const userId = context.userId ?? context.user?.id ?? null;
    let user = context.user ?? null;
    if (userId && user && typeof user === 'object' && !Array.isArray(user)) {
      user = { ...user, id: userId };
    } else if (userId && !user) {
      user = { id: userId };
    }

    this.toolRegistry.registerOnMcpServer(mcpServer, {
      user,
      userId,
      sessionId: context.sessionId ?? null,
      permissionMode: context.permissionMode ?? this.permissionMode,
      meta: context.meta ?? {},
      visibleTools: anonymous ? this.publicAccess.listTools : null,
      listTools: this.listTools,
      // Anonymous callers would all share one history scope, and could grow it without limit.
      recordToolCallToHistory: anonymous
        ? undefined
        : (params) => this._recordMcpToolCallToHistory(params),
    });
    if (anonymous) {
      return mcpServer;
    }
    this.resourceRegistry.registerOnMcpServer(mcpServer, {
      user,
      sessionId: context.sessionId ?? null,
      meta: context.meta ?? {}
    });
    return mcpServer;
  }

  /**
   * Resolve host OpenInference user.id for an authenticated JWT user.
   * @param {object|null} user
   * @returns {Promise<string|null>}
   * @private
   */
  async _resolveSessionUserId(user) {
    if (!this.resolveUserId) {
      return user?.id != null && String(user.id).length > 0 ? String(user.id) : null;
    }
    const resolved = await this.resolveUserId(user ?? null);
    if (resolved === undefined || resolved === null) {
      return null;
    }
    const asString = String(resolved);
    return asString.length > 0 ? asString : null;
  }

  /**
   * @returns {string}
   * @private
   */
  _mcpResourcePath() {
    if (this.authManager && typeof this.authManager.resourcePath === 'string' && this.authManager.resourcePath) {
      return this.authManager.resourcePath;
    }
    return '/mcp';
  }

  /**
   * @returns {{
   *   saveMcpTransportSession: Function,
   *   findMcpTransportSession: Function,
   *   deleteMcpTransportSession: Function
   * }|null}
   * @private
   */
  _mcpTransportSessionStore() {
    const store = this.authManager?.sessionStore;
    if (
      !store
      || typeof store.saveMcpTransportSession !== 'function'
      || typeof store.findMcpTransportSession !== 'function'
      || typeof store.deleteMcpTransportSession !== 'function'
    ) {
      return null;
    }
    return store;
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<void>}
   * @private
   */
  async _deleteStoredMcpTransportSession(sessionId) {
    const store = this._mcpTransportSessionStore();
    if (!store) {
      return;
    }
    await store.deleteMcpTransportSession(sessionId);
  }

  /**
   * Whether `publicAccess` lets callers without a token call this tool.
   * Resolves names the way tools/call does, so both always mean the same tool.
   * @param {string} toolName - Original or final name
   * @returns {boolean}
   * @private
   */
  _isPublicTool(toolName) {
    const finalName = this.toolRegistry.resolveName(toolName);
    return this.toolRegistry.hasTool(toolName)
      && this.publicAccess.tools.some((name) => this.toolRegistry.resolveName(name) === finalName);
  }

  /**
   * Creates an Express router with MCP protocol routes.
   * With `publicAccess` set, every tool it names must already be registered.
   * @returns {Router} Express router configured for MCP
   */
  router() {
    if (this.publicAccess) {
      const missing = this.publicAccess.listTools.filter((name) => !this.toolRegistry.hasTool(name));
      if (missing.length > 0) {
        throw new Error(
          `publicAccess names tools that are not registered: ${missing.join(', ')}. `
          + 'Register tools before calling router() or httpRouter().'
        );
      }
    }

    const router = Router();
    const sessions = new Map();
    const recovering = new Map();
    const maxSessions = 1000;

    // Attach auth only to exact '/' routes so a sibling mount under a longer
    // path (e.g. /mcp/admin next to /mcp) is not captured by this router's
    // path-agnostic Bearer middleware.
    const protectedMiddleware = this.authManager
      ? this.authManager.protectedMiddleware()
      : [];

    /**
     * @param {{ owner: { user: Object|null, resourcePath: string } }|null|undefined} entry
     * @param {import('express').Request} req
     * @returns {Object|null} The live entry when the caller owns it, otherwise null
     */
    const ownedEntry = (entry, req) => (
      entry && ownsMcpTransportSession(entry.owner, req.mcpUser ?? null, this._mcpResourcePath())
        ? entry
        : null
    );

    /**
     * @param {{
     *   sessionId: string,
     *   requestLogger: Object,
     *   extraInstructions: string|null,
     *   sessionMeta: Object,
     *   user: Object|null,
     *   userId: string|null,
     *   permissionMode: string,
     *   persist: boolean,
     *   initParams: { protocolVersion?: string, capabilities?: Object, clientInfo?: Object }|null
     * }} options
     * @returns {Promise<{ transport: import('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport, mcpServer: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer }>}
     */
    const createSessionEntry = async (options) => {
      const {
        sessionId,
        requestLogger,
        extraInstructions,
        sessionMeta,
        user,
        userId,
        permissionMode,
        persist,
        initParams
      } = options;

      /** @type {{ transport: import('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport, mcpServer: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer }} */
      let sessionEntry;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
        enableJsonResponse: true,
        onsessioninitialized: async (sid) => {
          while (sessions.size >= maxSessions) {
            const oldestId = sessions.keys().next().value;
            const oldest = sessions.get(oldestId);
            sessions.delete(oldestId);
            try {
              oldest?.transport?.close?.();
            } catch {
              // ignore close errors during eviction
            }
            try {
              await this._deleteStoredMcpTransportSession(oldestId);
            } catch (error) {
              requestLogger.error(
                { sessionId: oldestId, error: error.message, stack: error.stack },
                'Failed to delete evicted MCP transport session from store'
              );
            }
          }
          sessions.set(sid, sessionEntry);

          if (persist !== true) {
            return;
          }

          const store = this._mcpTransportSessionStore();
          if (!store) {
            return;
          }
          if (!initParams || typeof initParams !== 'object') {
            throw new Error('initialize params are required to persist an MCP transport session');
          }
          if (typeof initParams.protocolVersion !== 'string' || !initParams.protocolVersion) {
            throw new Error('initialize params.protocolVersion is required to persist an MCP transport session');
          }
          if (
            !initParams.capabilities
            || typeof initParams.capabilities !== 'object'
            || Array.isArray(initParams.capabilities)
          ) {
            throw new Error('initialize params.capabilities is required to persist an MCP transport session');
          }
          if (
            !initParams.clientInfo
            || typeof initParams.clientInfo !== 'object'
            || Array.isArray(initParams.clientInfo)
          ) {
            throw new Error('initialize params.clientInfo is required to persist an MCP transport session');
          }

          await store.saveMcpTransportSession(
            sid,
            {
              user,
              userId,
              extraInstructions,
              permissionMode,
              sessionMeta,
              protocolVersion: initParams.protocolVersion,
              capabilities: initParams.capabilities,
              clientInfo: initParams.clientInfo,
              resourcePath: this._mcpResourcePath(),
              createdAt: Date.now()
            },
            parseDurationToSeconds(this.authManager.jwtExpiresIn)
          );
        }
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
      };
      transport.onerror = (error) => {
        requestLogger.error({ error: error.message, stack: error.stack }, 'MCP transport error');
      };

      const mcpServer = this._buildMcpServer({
        user,
        userId,
        extraInstructions,
        permissionMode,
        sessionId,
        meta: sessionMeta
      });
      sessionEntry = { transport, mcpServer, owner: { user, resourcePath: this._mcpResourcePath() } };
      await mcpServer.connect(transport);
      return sessionEntry;
    };

    /**
     * @param {string} sessionId
     * @param {import('express').Request} req
     * @param {Object} requestLogger
     * @returns {Promise<{ transport: import('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport, mcpServer: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer }|null>}
     */
    const recoverSessionEntry = async (sessionId, req, requestLogger) => {
      const existing = sessions.get(sessionId);
      if (existing) {
        return ownedEntry(existing, req);
      }

      const inFlight = recovering.get(sessionId);
      if (inFlight) {
        return ownedEntry(await inFlight, req);
      }

      const recoveryPromise = (async () => {
        const store = this._mcpTransportSessionStore();
        if (!store) {
          return null;
        }

        const record = await store.findMcpTransportSession(sessionId);
        if (!record) {
          return null;
        }
        if (!ownsMcpTransportSession(record, req.mcpUser ?? null, this._mcpResourcePath())) {
          return null;
        }

        const sessionEntry = await createSessionEntry({
          sessionId,
          requestLogger,
          extraInstructions: record.extraInstructions,
          sessionMeta: record.sessionMeta,
          user: record.user,
          userId: record.userId,
          permissionMode: record.permissionMode,
          persist: false,
          initParams: null
        });
        await replayMcpTransportInitialize(sessionEntry.transport, record);
        requestLogger.info({ sessionId }, 'Recovered MCP transport session from store');
        return sessions.get(sessionId) || sessionEntry;
      })();

      recovering.set(sessionId, recoveryPromise);
      try {
        return await recoveryPromise;
      } finally {
        recovering.delete(sessionId);
      }
    };

    /**
     * Serve one POST without a session: a fresh server and transport, closed with the response.
     * Nothing is stored and SessionStart hooks do not run.
     *
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     * @param {{ user: Object|null, anonymous: boolean }} caller
     */
    const handleSessionless = async (req, res, { user, anonymous }) => {
      const requestLogger = this.logger.child({
        requestId: req.body?.id || 'unknown',
        ...userLogFields(user)
      });
      try {
        const mcpServer = this._buildMcpServer({
          user,
          userId: anonymous ? null : await this._resolveSessionUserId(user),
          anonymous
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true
        });
        transport.onerror = (error) => {
          requestLogger.error({ error: error.message, stack: error.stack }, 'MCP transport error');
        };
        res.once('close', () => {
          // Also closes the transport and aborts a call the client abandoned.
          mcpServer.close().catch((error) => {
            requestLogger.error({ error: error.message, stack: error.stack }, 'MCP server close failed');
          });
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        requestLogger.error({ error: error.message, stack: error.stack }, 'MCP request failed');
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: req.body?.id ?? null
          });
        }
      }
    };

    // Runs before the Bearer middleware. Whatever it does not serve goes on to that middleware,
    // whose 401 challenge is what makes clients start sign-in.
    const publicPost = (req, res, next) => {
      if (isAnonymousRequest(req) && isPublicBody(req.body, (name) => this._isPublicTool(name))) {
        return handleSessionless(req, res, { user: null, anonymous: true });
      }
      return next();
    };

    // Clients read 405 as "no stream here"; a 401 would prompt for sign-in on connect.
    const publicGet = (req, res, next) => {
      if (isAnonymousRequest(req)) {
        return res.status(405).set('Allow', 'POST').json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed.' },
          id: null
        });
      }
      return next();
    };

    const handlePost = async (req, res) => {
      const requestLogger = this.logger.child({
        requestId: req.body?.id || 'unknown',
        ...userLogFields(req.mcpUser)
      });

      const sessionId = req.headers['mcp-session-id'];
      let transport;

      if (sessionId) {
        let session = sessions.get(sessionId);
        if (!session) {
          try {
            session = await recoverSessionEntry(sessionId, req, requestLogger);
          } catch (error) {
            requestLogger.error(
              { sessionId, error: error.message, stack: error.stack },
              'MCP transport session recovery failed'
            );
            if (!res.headersSent) {
              res.status(500).json({
                jsonrpc: '2.0',
                error: { code: -32603, message: 'Internal server error' },
                id: req.body?.id ?? null
              });
            }
            return;
          }
        }
        if (!ownedEntry(session, req)) {
          if (!res.headersSent) {
            res.status(404).json({
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Session not found' },
              id: req.body?.id ?? null
            });
          }
          return;
        }
        ({ transport } = session);
      } else if (this.publicAccess && req.body !== undefined && !hasInitialize(req.body)) {
        // A client that connected anonymously repeats its call right after sign-in, with no session.
        await handleSessionless(req, res, { user: req.mcpUser, anonymous: false });
        return;
      } else {
        const newSessionId = randomUUID();
        const headerTraceparent = req.headers['traceparent'] ?? null;
        const bodyTraceparent = req.body?.params?._meta?.traceparent ?? null;
        const traceparent = headerTraceparent || bodyTraceparent || null;
        const sessionMeta = {
          ...(traceparent ? { traceparent } : {})
        };

        let extraInstructions = null;
        if (this.hookRegistry.getHookCount() > 0) {
          const sessionStartResult = await this.hookRegistry.runHooks(
            'SessionStart',
            {
              session_id: newSessionId,
              permission_mode: this.permissionMode,
              meta: sessionMeta
            },
            {
              user: req.mcpUser ?? null,
              logger: this.logger
            }
          );
          if (sessionStartResult.additionalContext) {
            extraInstructions = sessionStartResult.additionalContext;
          }
        }

        const sessionUser = req.mcpUser ?? null;
        const sessionUserId = await this._resolveSessionUserId(sessionUser);
        const sessionEntry = await createSessionEntry({
          sessionId: newSessionId,
          requestLogger,
          extraInstructions,
          sessionMeta,
          user: sessionUser,
          userId: sessionUserId,
          permissionMode: this.permissionMode,
          persist: true,
          initParams: req.body?.params ?? null
        });
        ({ transport } = sessionEntry);
      }

      try {
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        requestLogger.error({ error: error.message, stack: error.stack }, 'MCP request failed');
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: req.body?.id ?? null
          });
        }
      }
    };

    const handleSessionRequest = async (req, res) => {
      const sessionId = req.headers['mcp-session-id'];
      if (!sessionId) {
        if (!res.headersSent) {
          res.status(400).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Mcp-Session-Id header is required' }
          });
        }
        return;
      }

      const requestLogger = this.logger.child({
        ...userLogFields(req.mcpUser)
      });

      let session = sessions.get(sessionId);
      if (!session) {
        if (req.method === 'DELETE') {
          try {
            const store = this._mcpTransportSessionStore();
            if (!store) {
              if (!res.headersSent) {
                res.status(404).end();
              }
              return;
            }
            const record = await store.findMcpTransportSession(sessionId);
            if (!record || !ownsMcpTransportSession(record, req.mcpUser ?? null, this._mcpResourcePath())) {
              if (!res.headersSent) {
                res.status(404).end();
              }
              return;
            }
            await store.deleteMcpTransportSession(sessionId);
            if (!res.headersSent) {
              res.status(200).end();
            }
          } catch (error) {
            requestLogger.error(
              { sessionId, error: error.message, stack: error.stack },
              'Failed to delete stored MCP transport session'
            );
            if (!res.headersSent) {
              res.status(500).json({
                jsonrpc: '2.0',
                error: { code: -32603, message: 'Internal server error' }
              });
            }
          }
          return;
        }

        try {
          session = await recoverSessionEntry(sessionId, req, requestLogger);
        } catch (error) {
          requestLogger.error(
            { sessionId, error: error.message, stack: error.stack },
            'MCP transport session recovery failed'
          );
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal server error' }
            });
          }
          return;
        }
      }

      if (!ownedEntry(session, req)) {
        if (!res.headersSent) {
          res.status(404).end();
        }
        return;
      }

      try {
        await session.transport.handleRequest(req, res);
        if (req.method === 'DELETE') {
          await this._deleteStoredMcpTransportSession(sessionId);
        }
      } catch (error) {
        this.logger.error({ error: error.message, stack: error.stack }, 'MCP session request failed');
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' }
          });
        }
      }
    };

    router.post('/', ...(this.publicAccess ? [publicPost] : []), ...protectedMiddleware, handlePost);
    router.get('/', ...(this.publicAccess ? [publicGet] : []), ...protectedMiddleware, handleSessionRequest);
    router.delete('/', ...protectedMiddleware, handleSessionRequest);

    return router;
  }
}