import type { ApiFormat } from '../providers';
import type { CustomModel } from '../proxy';
export declare function supportsAnthropicPromptCaching(model: Pick<CustomModel, 'provider' | 'apiUrl' | 'name' | 'externalModelName'>, format: ApiFormat): boolean;
export declare function supportsOpenAIPromptCacheKey(model: Pick<CustomModel, 'provider' | 'apiUrl' | 'name' | 'externalModelName'>, format: ApiFormat): boolean;
/**
 * Inject Anthropic prompt-caching breakpoints on tools, system, and trailing
 * conversation history without exceeding the 4-breakpoint API limit.
 */
export declare function applyAnthropicCacheControl(payload: Record<string, unknown>): Record<string, unknown>;
export declare function buildPromptCacheKey(modelName: string, sessionIdentity: string): string;
export declare function applyPromptCaching(payload: Record<string, unknown>, model: Pick<CustomModel, 'provider' | 'apiUrl' | 'name' | 'externalModelName'>, format: ApiFormat, sessionIdentity?: unknown): Record<string, unknown>;
//# sourceMappingURL=promptCache.d.ts.map