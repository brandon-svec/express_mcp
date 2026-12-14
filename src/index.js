// Core exports for Express integration
export { ExpressMcp, AuthManager } from './classes/index.js';

// Base tool interface for creating custom tools
export { BaseTool, CommandTool } from './classes/index.js';

// Base resource interface for playbooks / MCP resources
export { BaseResource, ResourceRegistry } from './classes/index.js';

// In-process lifecycle hooks
export {
  BaseHook,
  HookRegistry,
  HookBlockedError,
  HOOK_EVENTS,
  BLOCKING_HOOK_EVENTS,
  HOOK_EXIT_CODES
} from './classes/index.js';

// Auth helpers for host apps
export { buildAuthOptions } from './buildAuthOptions.js';

export {
  buildAuthOptionsFromEnv,
  parseAllowedUsersFromEnv,
  getOAuthClientId,
  getOAuthClientSecret,
  isOAuthConfigured
} from './oauthEnv.js';

export {
  normalizeAuthProviders,
  authServerInfo,
  validateAuthOptions
} from './authConfig.js';
export { SUPPORTED_OAUTH_PROVIDERS, GOOGLE_CONTACTS_READONLY_SCOPE } from './classes/authManager.js';

export {
  Agent,
  ModelAdapter,
  GeminiAdapter,
  InMemoryHistoryStore,
  RedisHistoryStore,
  formatTurnsTranscript,
  buildCapabilitiesCatalog,
  buildDomainExpertManifest,
} from './agents/index.js';

export { InMemoryStandaloneSessionStore } from './stores/inMemoryStandaloneSessionStore.js';
export { RedisStandaloneSessionStore } from './stores/redisStandaloneSessionStore.js';
export {
  ContextAuthRequiredError,
  ContextAuthForbiddenError,
  GoogleScopeGrantRequiredError
} from './stores/errors.js';
export { sanitizeHostContext } from './stores/sessionContext.js';

export {
  TelemetryEngine,
  normalizeTelemetryConfig,
  BatchSpanQueue,
  OtlpSender,
  parseTraceparent,
  serializeTraceparent,
} from './telemetry/index.js';
