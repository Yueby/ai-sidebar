import './helpers/browser-stub';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { buildProvider, toPiModel } from '../lib/agent';
import {
  fetchModelsDevMeta,
  fetchProviderModels,
  filterChatModelIds,
  inferCanDisableReasoning,
  isNonChatModelId,
  parseGeminiModelIds,
  setModelsDevCacheAdapterForTest,
  stripModelDateSuffix,
  syncModelsWithModelsDev,
} from '../lib/models';
import {
  API_TYPE_OPTIONS,
  getDefaultReasoningLevel,
  getSelectableReasoningLevels,
  normalizeBaseUrl,
  resolveGeminiRequestBaseUrl,
  resolveReasoningLevel,
} from '../lib/providers';
import type { ModelConfig, ProviderConfig } from '../lib/types';

const gemini: ProviderConfig = {
  id: 'gemini', name: 'Gemini', api: 'google-generative-ai',
  baseUrl: 'https://gateway.example/api', apiKey: 'test-key', models: [],
};

test('protocol labels and base URLs use the expected names and Gemini API versions', () => {
  assert.deepEqual(API_TYPE_OPTIONS.map(({ label }) => label), [
    'OpenAI Chat Completions', 'OpenAI Responses', 'Anthropic Messages', 'Google Gemini',
  ]);
  assert.equal(normalizeBaseUrl('openai-completions', ' https://api.openai.com/v1// '), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('anthropic-messages', ' https://api.anthropic.com/v1// '), 'https://api.anthropic.com');
  assert.equal(normalizeBaseUrl(gemini.api, ' https://gateway.example/api/v1beta// '), gemini.baseUrl);
  assert.equal(normalizeBaseUrl(gemini.api, `${gemini.baseUrl}/v1`), gemini.baseUrl);
  assert.equal(resolveGeminiRequestBaseUrl(' / '), '');
  assert.equal(resolveGeminiRequestBaseUrl('https://generativelanguage.googleapis.com/v1/'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(resolveGeminiRequestBaseUrl(gemini.baseUrl), `${gemini.baseUrl}/v1`);
  assert.equal(resolveGeminiRequestBaseUrl(`${gemini.baseUrl}/V1BETA/`), `${gemini.baseUrl}/v1beta`);
});

test('Gemini model list supports standard and experimental Vertex entries together', () => {
  assert.deepEqual(parseGeminiModelIds({
    models: [{ name: 'models/gemini-pro' }, { id: ' models/gemini-flash ' }, null, { name: 'models/ ' }],
    publisherModels: [
      { name: 'publishers/google/models/gemini-pro' },
      { name: 'publishers/google/models/gemini-exp', launchStage: 'EXPERIMENTAL' },
    ],
  }), ['gemini-pro', 'gemini-flash', 'gemini-exp']);
  assert.deepEqual(parseGeminiModelIds({ publisherModels: [] }), []);
  assert.equal(parseGeminiModelIds(null), null);
  assert.equal(parseGeminiModelIds({ models: {}, publisherModels: 'bad' }), null);
});

test('Gemini listing authenticates and follows encoded Vertex pagination tokens only once', async (t) => {
  const signals = new AbortController();
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    urls.push(url);
    assert.equal(init.signal, signals.signal);
    assert.deepEqual(init.headers, { 'x-goog-api-key': gemini.apiKey });
    return Response.json({
      publisherModels: [{ name: 'publishers/google/models/gemini-pro' }],
      models: [{ id: `gemini-${urls.length}` }],
      nextPageToken: 'a+ /b',
    });
  });
  assert.deepEqual(await fetchProviderModels(gemini, signals.signal), ['gemini-1', 'gemini-pro', 'gemini-2']);
  assert.deepEqual(urls, [
    `${gemini.baseUrl}/v1/models?pageSize=200`,
    `${gemini.baseUrl}/v1/models?pageSize=200&pageToken=a%2B+%2Fb`,
  ]);
});

test('Gemini listing caps unique continuation tokens at 20 pages', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.deepEqual(init.headers, {});
    calls++;
    return Response.json({ models: [{ id: `model-${calls}` }], nextPageToken: `page-${calls}` });
  });
  const ids = await fetchProviderModels({ ...gemini, apiKey: '' });
  assert.equal(calls, 20);
  assert.equal(ids.length, 20);
  assert.equal(ids.at(-1), 'model-20');
});

test('Gemini listing falls back once on first-page version errors or invalid payloads', async (t) => {
  for (const [primary, fallback, firstResponse] of [
    ['v1', 'v1beta', new Response(null, { status: 404 })],
    ['v1beta', 'v1', new Response(null, { status: 400 })],
    ['v1', 'v1beta', Response.json({ unexpected: [] })],
    ['v1beta', 'v1', new Response('invalid json')],
  ] as const) {
    await t.test(`${primary} to ${fallback} (${firstResponse.status} ${firstResponse.headers.get('content-type')})`, async (st) => {
      const urls: string[] = [];
      st.mock.method(globalThis, 'fetch', async (url: string) => {
        urls.push(url);
        if (urls.length === 1) return firstResponse;
        return Response.json({ models: [{ id: 'gemini-flash' }] });
      });
      assert.deepEqual(await fetchProviderModels({ ...gemini, baseUrl: `${gemini.baseUrl}/${primary}` }), ['gemini-flash']);
      assert.deepEqual(urls, [primary, fallback].map((version) => `${gemini.baseUrl}/${version}/models?pageSize=200`));
    });
  }
});

test('chat filtering keeps multimodal chat and removes only snapshots with an available alias', () => {
  const nonChat = [
    'imagen-4', 'dall-e-3', 'gpt-image-1', 'vendor/FLUX.1-dev', 'stable-diffusion-xl', 'midjourney-v7',
    'image-generation-v2', 'gemini-2.5-flash-image-preview', 'gpt-4o-mini-tts', 'whisper-1', 'gpt-4o-transcribe',
    'gpt-realtime', 'speech-2', 'gpt-4o-audio-preview', 'gemini-native-audio', 'text-embedding-3-large',
    'nomic-embed-text', 'bge-m3', 'rerank-english-v3.0', 'omni-moderation-latest', 'text-moderation',
    'veo-3', 'sora-2', 'text-davinci-003', 'babbage-002', 'text-curie-001', 'ada',
  ];
  const chat = [
    'gemini-2.5-pro', 'gemini-3-flash', 'GPT-4O', 'gpt-5', 'claude-sonnet-4-5',
    'deepseek-chat', 'deepseek-reasoner', 'qwen-vl-max', 'gemini-2.5-pro-preview', 'claude-3-5-sonnet@20241022',
  ];
  assert.ok(nonChat.every(isNonChatModelId));
  assert.ok(chat.every((id) => !isNonChatModelId(id)));
  const snapshots = [
    'gpt-4o-2024-08-06', 'gpt-5-20250807', 'gemini-2.5-pro-preview-05-06', 'gemini-3-flash-001',
  ];
  assert.deepEqual(filterChatModelIds([...nonChat, ...chat, ...snapshots]), {
    chatIds: chat, hiddenCount: nonChat.length + snapshots.length,
  });
  assert.equal(stripModelDateSuffix('gemini-exp-02-05'), 'gemini-exp');
  assert.equal(stripModelDateSuffix('gemini-preview-002'), 'gemini-preview');
  assert.equal(stripModelDateSuffix('claude-3-5-sonnet@20241022'), 'claude-3-5-sonnet');
  assert.equal(stripModelDateSuffix('claude-sonnet-4-5'), null);
});

test('reasoning metadata honors toggle, none effort, effort restrictions, and minimum budgets', () => {
  assert.equal(inferCanDisableReasoning(undefined), true);
  assert.equal(inferCanDisableReasoning([]), true);
  assert.equal(inferCanDisableReasoning({ toggle: true, effort: ['high'] }), true);
  assert.equal(inferCanDisableReasoning({ effort: ['none', 'high'], budget_tokens: { min: 500 } }), true);
  assert.equal(inferCanDisableReasoning({ effort: ['high'] }), false);
  assert.equal(inferCanDisableReasoning({ effort: [], budget_tokens: { min: 500 } }), false);
  assert.equal(inferCanDisableReasoning({ budget_tokens: { min: 0 } }), true);
});

test('reasoning choices and pi models handle required reasoning and non-reasoning models', () => {
  const required: ModelConfig = { id: 'gemini-pro', reasoning: true, canDisableReasoning: false, reasoningLevels: ['high', 'medium', 'minimal'] };
  const optional = { ...required, canDisableReasoning: undefined };
  assert.equal(getDefaultReasoningLevel(required), 'medium');
  assert.equal(getDefaultReasoningLevel({ ...required, reasoningLevels: ['high', 'low'] }), 'high');
  assert.equal(getDefaultReasoningLevel(optional), 'off');
  assert.deepEqual(getSelectableReasoningLevels(required), ['minimal', 'medium', 'high']);
  assert.deepEqual(getSelectableReasoningLevels(optional), ['off', 'minimal', 'medium', 'high']);
  assert.equal(resolveReasoningLevel(required, 'off'), 'medium');
  assert.equal(resolveReasoningLevel(required, 'max'), 'medium');
  assert.equal(resolveReasoningLevel(required, 'high'), 'high');
  assert.equal(resolveReasoningLevel(optional, 'max'), 'off');
  assert.equal(resolveReasoningLevel({ id: 'plain' }, 'high'), 'off');
  assert.equal(toPiModel(gemini, required).thinkingLevelMap?.off, null);
  assert.equal(toPiModel(gemini, optional).thinkingLevelMap, undefined);
  assert.equal(toPiModel(gemini, { ...required, reasoning: false }).thinkingLevelMap, undefined);
  assert.equal(toPiModel(gemini, required).baseUrl, `${gemini.baseUrl}/v1`);
  assert.equal(buildProvider(gemini).baseUrl, `${gemini.baseUrl}/v1`);
});

function installCache(t: TestContext) {
  type Cache = Parameters<NonNullable<Parameters<typeof setModelsDevCacheAdapterForTest>[0]>['write']>[0];
  const state = { appVersion: '1.0', cache: undefined as Cache | undefined };
  setModelsDevCacheAdapterForTest({
    getAppVersion: () => state.appVersion,
    read: async () => state.cache,
    write: async (cache) => { state.cache = cache; },
  });
  t.after(() => setModelsDevCacheAdapterForTest());
  return state;
}

const DAY_MS = 24 * 60 * 60 * 1000;

test('models.dev reuses fresh metadata and refreshes on expiry, version change, or request', async (t) => {
  const state = installCache(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://models.dev/api.json');
    calls++;
    return Response.json({ provider: { models: { sample: { name: `Sample ${calls}` } } } });
  });
  assert.equal((await fetchModelsDevMeta()).get('sample')?.name, 'Sample 1');
  state.cache!.updatedAt = Date.now() - DAY_MS + 60_000;
  assert.equal((await fetchModelsDevMeta()).get('sample')?.name, 'Sample 1');
  state.cache!.updatedAt = Date.now() - DAY_MS;
  assert.equal((await fetchModelsDevMeta()).get('sample')?.name, 'Sample 2');
  state.appVersion = '2.0';
  assert.equal((await fetchModelsDevMeta()).get('sample')?.name, 'Sample 3');
  assert.equal(state.cache?.appVersion, '2.0');
  assert.equal((await fetchModelsDevMeta(undefined, { forceRefresh: true })).get('sample')?.name, 'Sample 4');
});

test('models.dev uses stale metadata on network or HTTP errors and otherwise returns an empty map', async (t) => {
  const state = installCache(t);
  const entries = { sample: { reasoning: true } };
  state.cache = { updatedAt: Date.now() - DAY_MS, appVersion: '0.9', entries };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) throw new Error('offline');
    return new Response(null, { status: 503 });
  });
  const stale = new Map(Object.entries(entries));
  assert.deepEqual(await fetchModelsDevMeta(), stale);
  assert.deepEqual(await fetchModelsDevMeta(undefined, { forceRefresh: true }), stale);
  state.cache = undefined;
  assert.deepEqual(await fetchModelsDevMeta(), new Map());
});

test('models.dev combines caller cancellation and the 20 second timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = installCache(t);
  state.cache = { updatedAt: 0, appVersion: '0.9', entries: { stale: { vision: true } } };
  let fetchSignal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    fetchSignal = init.signal!;
    return new Promise<Response>((_resolve, reject) => {
      if (fetchSignal!.aborted) reject(fetchSignal!.reason);
      else fetchSignal!.addEventListener('abort', () => reject(fetchSignal!.reason), { once: true });
    });
  });
  const timed = fetchModelsDevMeta();
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(19_999);
  assert.equal(fetchSignal?.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await timed, new Map(Object.entries(state.cache.entries)));
  const controller = new AbortController();
  const cancelled = fetchModelsDevMeta(controller.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fetchSignal?.aborted, false);
  controller.abort();
  assert.deepEqual(await cancelled, new Map(Object.entries(state.cache.entries)));
  assert.equal(fetchSignal?.aborted, true);
});

test('models.dev sync counts actual enrichment and preserves explicit reasoning preferences', async (t) => {
  installCache(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ provider: { models: {
    required: { reasoning: true, reasoning_options: { effort: ['low', 'high'] } },
    optional: { reasoning: true, reasoning_options: { toggle: true } },
    explicit: { reasoning: true, reasoning_options: { effort: ['high'] } },
  } } }));
  const meta = await fetchModelsDevMeta();
  assert.equal(meta.get('required')?.canDisableReasoning, false);
  assert.equal(meta.get('optional')?.canDisableReasoning, undefined);
  const explicit = { id: 'explicit', reasoning: true, canDisableReasoning: true };
  const first = await syncModelsWithModelsDev([{ id: 'required', reasoning: true }, explicit, { id: 'missing' }]);
  assert.equal(first.updatedCount, 1);
  assert.equal(first.models[0]?.canDisableReasoning, false);
  assert.equal(first.models[1], explicit);
  const second = await syncModelsWithModelsDev(first.models);
  assert.equal(second.updatedCount, 0);
  assert.equal(second.models[0], first.models[0]);
});
