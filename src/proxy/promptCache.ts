import { createHash } from 'crypto';
import type { ApiFormat } from '../providers';
import type { CustomModel } from '../proxy';

const EPHEMERAL_CACHE_CONTROL = { type: 'ephemeral' } as const;
const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;

function modelHostname(apiUrl: string): string {
  try {
    return new URL(apiUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function normalizedModelName(model: Pick<CustomModel, 'name' | 'externalModelName'>): string {
  return (model.externalModelName || model.name).replace(/^models\//, '').toLowerCase();
}

export function supportsAnthropicPromptCaching(
  model: Pick<CustomModel, 'provider' | 'apiUrl' | 'name' | 'externalModelName'>,
  format: ApiFormat,
): boolean {
  if (format !== 'anthropic') return false;
  if (model.provider === 'anthropic') return true;
  if (modelHostname(model.apiUrl) === 'api.anthropic.com') return true;
  return normalizedModelName(model).includes('claude');
}

export function supportsOpenAIPromptCacheKey(
  model: Pick<CustomModel, 'provider' | 'apiUrl' | 'name' | 'externalModelName'>,
  format: ApiFormat,
): boolean {
  if (format === 'responses') return true;
  if (format !== 'openai') return false;
  if (model.provider === 'openai') return true;
  if (modelHostname(model.apiUrl) === 'api.openai.com') return true;
  return /^(?:openai\/)?(?:gpt-|o[134](?:-|$)|codex)/i.test(normalizedModelName(model));
}

function hasCacheControl(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && 'cache_control' in (value as Record<string, unknown>));
}

function isCacheableBlock(block: unknown): block is Record<string, unknown> {
  if (!block || typeof block !== 'object') return false;
  const record = block as Record<string, unknown>;
  if (record.type === 'thinking' || record.type === 'redacted_thinking') return false;
  if (record.type === 'text' && (typeof record.text !== 'string' || record.text.length === 0)) return false;
  return true;
}

function attachMessageCacheControl(message: unknown): { message: unknown; added: boolean } {
  if (!message || typeof message !== 'object') return { message, added: false };
  const record = message as Record<string, unknown>;
  if (typeof record.content === 'string') {
    if (!record.content.length) return { message, added: false };
    return {
      message: {
        ...record,
        content: [{ type: 'text', text: record.content, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }],
      },
      added: true,
    };
  }
  if (!Array.isArray(record.content) || record.content.length === 0) return { message, added: false };
  if (record.content.some((block) => hasCacheControl(block))) return { message, added: false };
  for (let i = record.content.length - 1; i >= 0; i--) {
    const block = record.content[i];
    if (!isCacheableBlock(block)) continue;
    const nextContent = [...record.content];
    nextContent[i] = { ...block, cache_control: { ...EPHEMERAL_CACHE_CONTROL } };
    return { message: { ...record, content: nextContent }, added: true };
  }
  return { message, added: false };
}

/**
 * Inject Anthropic prompt-caching breakpoints on tools, system, and trailing
 * conversation history without exceeding the 4-breakpoint API limit.
 */
export function applyAnthropicCacheControl(payload: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...payload };
  let breakpoints = 0;

  if (Array.isArray(result.tools) && result.tools.length > 0) {
    const tools = [...result.tools];
    const lastIdx = tools.length - 1;
    const lastTool = tools[lastIdx];
    if (lastTool && typeof lastTool === 'object') {
      if (hasCacheControl(lastTool)) {
        breakpoints += 1;
      } else {
        tools[lastIdx] = { ...(lastTool as Record<string, unknown>), cache_control: { ...EPHEMERAL_CACHE_CONTROL } };
        result.tools = tools;
        breakpoints += 1;
      }
    }
  }

  if (breakpoints < MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
    if (typeof result.system === 'string' && result.system.length > 0) {
      result.system = [{ type: 'text', text: result.system, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }];
      breakpoints += 1;
    } else if (Array.isArray(result.system) && result.system.length > 0) {
      const existing = result.system.filter((block) => hasCacheControl(block)).length;
      if (existing > 0) {
        breakpoints += existing;
      } else {
        const blocks = [...result.system];
        for (let i = blocks.length - 1; i >= 0; i--) {
          if (!isCacheableBlock(blocks[i])) continue;
          blocks[i] = { ...blocks[i], cache_control: { ...EPHEMERAL_CACHE_CONTROL } };
          result.system = blocks;
          breakpoints += 1;
          break;
        }
      }
    }
  }

  if (breakpoints < MAX_ANTHROPIC_CACHE_BREAKPOINTS && Array.isArray(result.messages) && result.messages.length >= 2) {
    const messages = [...result.messages];
    const len = messages.length;
    // Place sliding breakpoints at len - 2 and len - 4 (or 0 when len === 3) so
    // two-message agent/chat turns preserve the previous breakpoint prefix.
    const candidateIndices = [len - 2];
    if (len >= 4) candidateIndices.push(len - 4);
    else if (len === 3) candidateIndices.push(0);

    for (const idx of candidateIndices) {
      if (breakpoints >= MAX_ANTHROPIC_CACHE_BREAKPOINTS) break;
      const updated = attachMessageCacheControl(messages[idx]);
      if (updated.added) {
        messages[idx] = updated.message;
        breakpoints += 1;
      }
    }
    result.messages = messages;
  }

  return result;
}

export function buildPromptCacheKey(modelName: string, sessionIdentity: string): string {
  const digest = createHash('sha256').update(`${modelName}:${sessionIdentity}`).digest('hex').slice(0, 24);
  return `ag-${digest}`;
}

export function applyPromptCaching(
  payload: Record<string, unknown>,
  model: Pick<CustomModel, 'provider' | 'apiUrl' | 'name' | 'externalModelName'>,
  format: ApiFormat,
  sessionIdentity?: unknown,
): Record<string, unknown> {
  if (supportsAnthropicPromptCaching(model, format)) {
    return applyAnthropicCacheControl(payload);
  }
  if (
    supportsOpenAIPromptCacheKey(model, format) &&
    payload.prompt_cache_key === undefined &&
    typeof sessionIdentity === 'string' &&
    sessionIdentity.trim()
  ) {
    return {
      ...payload,
      prompt_cache_key: buildPromptCacheKey(normalizedModelName(model), sessionIdentity.trim()),
    };
  }
  return payload;
}
