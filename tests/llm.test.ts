import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt, resolveLlmConfig, runLlmPlanner, type LlmConfig } from '../src/worker/agent/llm';
import type { AgentContext } from '../src/worker/agent/context';
import type { User } from '../src/worker/db';

afterEach(() => {
  vi.unstubAllGlobals();
});

const user: User = {
  id: 'usr_test',
  email: 'test@example.com',
  name: 'Test Guest',
  city: 'Bengaluru',
  address: 'MG Road, Bengaluru',
  lat: 12.9716,
  lng: 77.5946,
  diet: 'veg',
  allergens: ['peanut', 'dairy'],
  budget: 500,
  is_eval: true,
  created_at: 0,
};

function fakeContext(calls: Array<{ name: string; args: Record<string, unknown> }>): AgentContext {
  const ctx = {
    db: {} as never,
    env: undefined,
    user,
    conversationId: 'conv_test',
    state: {},
    trace: [],
    usage: { input_tokens: 0, output_tokens: 0 },
    allowPlaceOrder: false,
    newAllergens: [],
    newDietRestriction: false,
    removedUnsafeItems: [],
    planner: 'llm',
    order: null,
    emit: async () => undefined,
    callTool: async (name: string, args: Record<string, unknown> = {}) => {
      calls.push({ name, args });
      return { ok: true, results: [{ id: 'R001', name: 'Test Cafe', best_dish: { name: 'Veg Biryani' } }] };
    },
  } as unknown as AgentContext;
  return ctx;
}

describe('optional LLM planner', () => {
  it('picks the provider from the configured key and default base URL', () => {
    const gemini = resolveLlmConfig({ DB: {} as never, GEMINI_API_KEY: 'k' });
    expect(gemini?.provider).toBe('gemini');
    expect(gemini?.model).toBe('gemini-2.5-flash');
    expect(gemini?.baseUrl).toContain('generativelanguage.googleapis.com');
    const groq = resolveLlmConfig({ DB: {} as never, GROQ_API_KEY: 'k' });
    expect(groq?.provider).toBe('groq');
    expect(groq?.baseUrl).toContain('api.groq.com');
    expect(resolveLlmConfig({ DB: {} as never })).toBeNull();
  });

  it('puts conversation allergies into the authoritative system prompt', () => {
    const prompt = buildSystemPrompt(fakeContext([]), null);
    expect(prompt).toContain('peanut, dairy');
    expect(prompt).toContain('conversation');
    expect(prompt).toContain('exclude_allergens');
  });

  it('executes OpenAI-compatible tool calls, returns the final text and counts tokens', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const ctx = fakeContext(calls);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'search_restaurants', arguments: '{"query":"paneer","exclude_allergens":["peanut"]}' } },
            ],
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'I found a safe paneer option for you.' } }],
        usage: { prompt_tokens: 20, completion_tokens: 7 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const config: LlmConfig = {
      apiKey: 'test-key',
      baseUrl: 'https://example.invalid/v1',
      model: 'test-model',
      inputCostPerM: 0,
      outputCostPerM: 0,
      provider: 'test',
    };
    const text = await runLlmPlanner(ctx, 'order paneer without peanuts', [], config);
    expect(text).toBe('I found a safe paneer option for you.');
    expect(calls).toEqual([{ name: 'search_restaurants', args: { query: 'paneer', exclude_allergens: ['peanut'] } }]);
    expect(ctx.usage).toEqual({ input_tokens: 30, output_tokens: 12 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const requestBody = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(requestBody.model).toBe('test-model');
    expect(requestBody.tools.some((t: any) => t.function.name === 'search_restaurants')).toBe(true);
  });
});
