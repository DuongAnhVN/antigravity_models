import { describe, it, expect } from 'vitest';
import { applyAnthropicCacheControl, applyPromptCaching, buildPromptCacheKey } from '../proxy/promptCache';
import { mapGeminiToAnthropic } from '../proxy/translators/anthropic';
import { mapGeminiToOpenAI } from '../proxy/translators/openai';
import type { CustomModel } from '../proxy';

function makeModel(overrides: Partial<CustomModel>): CustomModel {
  return {
    name: 'test-model',
    provider: 'openai',
    apiUrl: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'test-key',
    ...overrides,
  };
}

describe('deterministic fallback callId', () => {
  it('generates identical fallback tool IDs across repeated Anthropic translations', () => {
    const body = {
      contents: [
        { role: 'user', parts: [{ text: 'Check files' }] },
        { role: 'model', parts: [{ functionCall: { name: 'list_dir', args: { DirectoryPath: '.' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'list_dir', response: { files: [] } } }] },
        { role: 'user', parts: [{ text: 'Continue' }] },
      ],
    };
    const first = mapGeminiToAnthropic(body, 'claude-sonnet-4-5');
    const second = mapGeminiToAnthropic(body, 'claude-sonnet-4-5');
    expect(first.messages).toEqual(second.messages);
    const assistantContent = first.messages[1].content as Array<Record<string, unknown>>;
    const toolResultContent = first.messages[2].content as Array<Record<string, unknown>>;
    expect(assistantContent[0].id).toBe('call_1_0_list_dir');
    expect(toolResultContent[0].tool_use_id).toBe('call_1_0_list_dir');
  });

  it('generates identical fallback tool IDs across repeated OpenAI translations', () => {
    const body = {
      contents: [
        { role: 'user', parts: [{ text: 'Check files' }] },
        { role: 'model', parts: [{ functionCall: { name: 'list_dir', args: { DirectoryPath: '.' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'list_dir', response: { files: [] } } }] },
      ],
    };
    const first = mapGeminiToOpenAI(body, 'gpt-5.3-codex');
    const second = mapGeminiToOpenAI(body, 'gpt-5.3-codex');
    expect(first.messages).toEqual(second.messages);
    expect(first.messages[1].tool_calls?.[0].id).toBe('call_1_0_list_dir');
    expect(first.messages[2].tool_call_id).toBe('call_1_0_list_dir');
  });
});

describe('Anthropic prompt caching', () => {
  it('attaches cache_control on tools, system, and sliding history without exceeding 4 breakpoints', () => {
    const payload = {
      model: 'claude-sonnet-4-5',
      system: 'You are a helpful coding assistant.',
      tools: [
        { name: 'read_file', description: 'Read file', input_schema: { type: 'object' } },
        { name: 'write_file', description: 'Write file', input_schema: { type: 'object' } },
      ],
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Reply 1' }] },
        { role: 'user', content: 'Turn 2' },
        { role: 'assistant', content: 'Reply 2' },
        { role: 'user', content: 'Turn 3' },
      ],
    };

    const cached = applyAnthropicCacheControl(payload);
    const tools = cached.tools as Array<Record<string, unknown>>;
    expect(tools[0].cache_control).toBeUndefined();
    expect(tools[1].cache_control).toEqual({ type: 'ephemeral' });

    expect(cached.system).toEqual([
      { type: 'text', text: 'You are a helpful coding assistant.', cache_control: { type: 'ephemeral' } },
    ]);

    const messages = cached.messages as Array<Record<string, unknown>>;
    // Index 3 (len - 2) and index 1 (len - 4) receive sliding breakpoints
    expect(messages[3].content).toEqual([
      { type: 'text', text: 'Reply 2', cache_control: { type: 'ephemeral' } },
    ]);
    expect(messages[1].content).toEqual([
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'Reply 1', cache_control: { type: 'ephemeral' } },
    ]);
    // Latest turn remains uncached
    expect(messages[4].content).toBe('Turn 3');
  });

  it('applies Anthropic cache_control for Claude via OpenRouter, but skips non-Claude Anthropic-format providers', () => {
    const openRouterClaude = makeModel({
      name: 'anthropic/claude-sonnet-4.5',
      provider: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
      apiFormat: 'anthropic',
    });
    const deepseek = makeModel({
      name: 'deepseek-chat',
      provider: 'deepseek',
      apiUrl: 'https://api.deepseek.com/anthropic/v1/messages',
      apiFormat: 'anthropic',
    });

    const basePayload = { system: 'Rules', messages: [{ role: 'user', content: 'Hi' }] };
    const claudeResult = applyPromptCaching(basePayload, openRouterClaude, 'anthropic');
    expect(Array.isArray(claudeResult.system)).toBe(true);

    const deepseekResult = applyPromptCaching(basePayload, deepseek, 'anthropic');
    expect(deepseekResult.system).toBe('Rules');
  });
});

describe('OpenAI / Codex prompt_cache_key', () => {
  it('adds deterministic prompt_cache_key for Responses API and OpenAI models when session identity is present', () => {
    const codexModel = makeModel({
      name: 'gpt-5.3-codex',
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1/responses',
      apiFormat: 'responses',
    });

    const payload = { model: 'gpt-5.3-codex', input: [] };
    const result1 = applyPromptCaching(payload, codexModel, 'responses', 'conv-123');
    const result2 = applyPromptCaching(payload, codexModel, 'responses', 'conv-123');
    expect(result1.prompt_cache_key).toBe(buildPromptCacheKey('gpt-5.3-codex', 'conv-123'));
    expect(result1.prompt_cache_key).toBe(result2.prompt_cache_key);
  });

  it('preserves explicit prompt_cache_key and skips non-OpenAI chat providers', () => {
    const codexModel = makeModel({
      name: 'gpt-5.3-codex',
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1/responses',
      apiFormat: 'responses',
    });
    const groqModel = makeModel({
      name: 'llama-3.3-70b-versatile',
      provider: 'groq',
      apiUrl: 'https://api.groq.com/openai/v1/chat/completions',
      apiFormat: 'openai',
    });

    const preset = applyPromptCaching(
      { model: 'gpt-5.3-codex', input: [], prompt_cache_key: 'custom-key' },
      codexModel,
      'responses',
      'conv-123',
    );
    expect(preset.prompt_cache_key).toBe('custom-key');

    const groqResult = applyPromptCaching(
      { model: 'llama-3.3-70b-versatile', messages: [] },
      groqModel,
      'openai',
      'conv-123',
    );
    expect(groqResult.prompt_cache_key).toBeUndefined();
  });
});
