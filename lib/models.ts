import { i18n } from '#i18n';
import type { WxtBrowser } from 'wxt/browser';
import type { ModelConfig, ProviderConfig } from './types';
import { normalizeBaseUrl, resolveGeminiRequestBaseUrl } from './providers';

const MAX_GEMINI_MODEL_PAGES = 20;

export function parseGeminiModelIds(json: unknown): string[] | null {
  if (!json || typeof json !== 'object') return null;
  const { models, publisherModels } = json as { models?: unknown; publisherModels?: unknown };
  if (!Array.isArray(models) && !Array.isArray(publisherModels)) return null;
  const ids = new Set<string>();
  for (const list of [models, publisherModels]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const name = typeof item.name === 'string' ? item.name : item.id;
      if (typeof name !== 'string') continue;
      const id = name.trim().replace(/^(?:publishers\/[^/]+\/)?models\//, '').trim();
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

async function modelListError(res: Response): Promise<Error> {
  const detail = await res.text().then((body) => body.slice(0, 200), () => '');
  return new Error(`${i18n.t('errors.modelsFetchFailed', { status: res.status })}${detail ? `: ${detail}` : ''}`);
}

async function fetchGeminiModels(
  p: Pick<ProviderConfig, 'baseUrl' | 'apiKey'>,
  signal?: AbortSignal,
): Promise<string[]> {
  const root = normalizeBaseUrl('google-generative-ai', p.baseUrl);
  const primary = resolveGeminiRequestBaseUrl(p.baseUrl);
  const fallback = `${root}/${primary.endsWith('/v1beta') ? 'v1' : 'v1beta'}`;
  const headers: Record<string, string> = p.apiKey ? { 'x-goog-api-key': p.apiKey } : {};
  const fetchPage = (base: string, token?: string) => {
    const params = new URLSearchParams({ pageSize: '200' });
    if (token) params.set('pageToken', token);
    return fetch(`${base}/models?${params}`, { headers, signal });
  };
  const ids = new Set<string>();
  const seenPageTokens = new Set<string>();
  let base = primary;
  let token: string | undefined;
  for (let page = 0; page < MAX_GEMINI_MODEL_PAGES;) {
    const res = await fetchPage(base, token);
    const json = res.ok ? await res.json().catch(() => null) : null;
    const pageIds = parseGeminiModelIds(json);
    if (page === 0 && base === primary && (res.status === 400 || res.status === 404 || (res.ok && !pageIds))) {
      base = fallback;
      continue;
    }
    if (!res.ok) throw await modelListError(res);
    if (!pageIds) throw new Error('Invalid Gemini model list response.');
    page++;
    pageIds.forEach((id) => ids.add(id));
    const nextToken: unknown = json.nextPageToken;
    if (typeof nextToken !== 'string' || !nextToken || seenPageTokens.has(nextToken)) break;
    seenPageTokens.add(nextToken);
    token = nextToken;
  }
  return [...ids];
}

/** 拉取端点可用模型 ID 列表。 */
export async function fetchProviderModels(
  p: Pick<ProviderConfig, 'api' | 'baseUrl' | 'apiKey'>,
  signal?: AbortSignal,
): Promise<string[]> {
  if (p.api === 'google-generative-ai') return fetchGeminiModels(p, signal);
  const base = normalizeBaseUrl(p.api, p.baseUrl);
  // openai SDK 路径不含 /v1(/models);anthropic SDK 路径自带 /v1(/v1/models)
  const modelsPath = p.api === 'anthropic-messages' ? '/v1/models' : '/models';
  const headers: Record<string, string> =
    p.api === 'anthropic-messages'
      ? { 'x-api-key': p.apiKey, 'anthropic-version': '2023-06-01' }
      : p.apiKey
        ? { Authorization: `Bearer ${p.apiKey}` }
        : {};
  const res = await fetch(`${base}${modelsPath}`, { headers, signal });
  if (!res.ok) throw await modelListError(res);
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  return (json.data ?? [])
    .map((m) => m.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

const NON_CHAT_MODEL_ID = /(?:^|[\W_])(?:imagen|dall-e|gpt-image|flux|stable-diffusion|midjourney|image-generation|tts|whisper|transcribe|realtime|speech|audio-preview|native-audio|embeddings?|embed|rerank|moderation|veo|sora|davinci|babbage|curie|ada)\d*(?=$|[\W_])/i;

export function isNonChatModelId(id: string): boolean {
  return NON_CHAT_MODEL_ID.test(id) || /-image-|(?:^|[\W_])bge-/i.test(id);
}

export function stripModelDateSuffix(id: string): string | null {
  const dated = /^(.*?)(?:-\d{4}-\d{2}-\d{2}|[-@]\d{8})$|^(.*-(?:preview|exp))-\d{2}-\d{2}$/i.exec(id);
  if (dated) return (dated[1] ?? dated[2]) || null;
  const numbered = /^(.*)-00[12]$/.exec(id)?.[1];
  if (numbered && (/(?:-preview|-exp)$/i.test(numbered) || /(?:^|[-/])v?\d+(?:[.-]\d+)*[a-z]?(?:[-/]|$)/i.test(numbered))) {
    return numbered;
  }
  return null;
}

export function filterChatModelIds(ids: readonly string[]): { chatIds: string[]; hiddenCount: number } {
  const chatModels = ids.filter((id) => !isNonChatModelId(id));
  const aliases = new Set(chatModels.map((id) => id.toLowerCase()));
  const chatIds = chatModels.filter((id) => {
    const alias = stripModelDateSuffix(id);
    return !alias || !aliases.has(alias.toLowerCase());
  });
  return { chatIds, hiddenCount: ids.length - chatIds.length };
}

/** models.dev 模型元数据(api.json 免费无鉴权) */
export interface ModelMeta {
  /** models.dev 官方显示名,可作 displayName 预填 */
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  tools?: boolean;
  vision?: boolean;
  reasoning?: boolean;
  canDisableReasoning?: boolean;
}

interface ModelsDevModel {
  name?: string;
  reasoning?: boolean;
  reasoning_options?: unknown;
  tool_call?: boolean;
  modalities?: { input?: string[] };
  limit?: { context?: number; output?: number };
}

export function inferCanDisableReasoning(reasoningOptions: unknown): boolean {
  if (!reasoningOptions || typeof reasoningOptions !== 'object' || Array.isArray(reasoningOptions)) return true;
  const { toggle, effort, budget_tokens: budget } = reasoningOptions as Record<string, unknown>;
  if (toggle) return true;
  if (Array.isArray(effort) && effort.length > 0) return effort.includes('none');
  if (budget && typeof budget === 'object' && 'min' in budget && typeof budget.min === 'number' && budget.min > 0) {
    return false;
  }
  return true;
}

const MODELS_DEV_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MODELS_DEV_TIMEOUT_MS = 20_000;
const MODELS_DEV_CACHE_KEY = 'modelsDevCache';

interface ModelsDevCache {
  updatedAt: number;
  appVersion: string;
  entries: Record<string, ModelMeta>;
}

interface ModelsDevCacheAdapter {
  getAppVersion(): string;
  read(): Promise<ModelsDevCache | undefined>;
  write(cache: ModelsDevCache): Promise<void>;
}

let testCacheAdapter: ModelsDevCacheAdapter | undefined;

export function setModelsDevCacheAdapterForTest(adapter?: ModelsDevCacheAdapter): void {
  testCacheAdapter = adapter;
}

function getModelsDevCacheAdapter(): ModelsDevCacheAdapter | undefined {
  if (testCacheAdapter) return testCacheAdapter;
  const { chrome } = globalThis as typeof globalThis & { chrome?: Pick<WxtBrowser, 'runtime' | 'storage'> };
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return undefined;
  const storage = chrome.storage.local;
  return {
    getAppVersion: () => chrome.runtime?.getManifest?.().version ?? 'dev',
    read: async () => (await storage.get(MODELS_DEV_CACHE_KEY))[MODELS_DEV_CACHE_KEY] as ModelsDevCache | undefined,
    write: (cache) => storage.set({ [MODELS_DEV_CACHE_KEY]: cache }),
  };
}

export async function fetchModelsDevMeta(
  signal?: AbortSignal,
  options?: { forceRefresh?: boolean },
): Promise<Map<string, ModelMeta>> {
  const adapter = getModelsDevCacheAdapter();
  const appVersion = adapter?.getAppVersion() ?? 'dev';
  const cached = await adapter?.read().catch(() => undefined);
  if (!options?.forceRefresh && cached?.entries && cached.appVersion === appVersion && Date.now() - cached.updatedAt < MODELS_DEV_CACHE_TTL_MS) {
    return new Map(Object.entries(cached.entries));
  }

  const map = new Map<string, ModelMeta>();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => controller.abort(), MODELS_DEV_TIMEOUT_MS);
  try {
    const res = await fetch('https://models.dev/api.json', { signal: controller.signal });
    if (!res.ok) throw new Error(`models.dev returned HTTP ${res.status}`);
    const json = (await res.json()) as Record<string, { models?: Record<string, ModelsDevModel> }>;
    for (const provider of Object.values(json)) {
      for (const [id, m] of Object.entries(provider.models ?? {})) {
        if (map.has(id)) continue;
        const meta: ModelMeta = {};
        if (m.name !== undefined) meta.name = m.name;
        if (m.limit?.context !== undefined) meta.contextWindow = m.limit.context;
        if (m.limit?.output !== undefined) meta.maxTokens = m.limit.output;
        if (m.tool_call) meta.tools = true;
        if (m.modalities?.input?.includes('image')) meta.vision = true;
        if (m.reasoning) {
          meta.reasoning = true;
          if (!inferCanDisableReasoning(m.reasoning_options)) meta.canDisableReasoning = false;
        }
        map.set(id, meta);
      }
    }
  } catch {
    return new Map(Object.entries(cached?.entries ?? {}));
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
  await adapter?.write({ updatedAt: Date.now(), appVersion, entries: Object.fromEntries(map) }).catch(() => undefined);
  return map;
}

/** 用元数据填充模型参数(已有的用户手填值不覆盖) */
export function applyModelMeta(m: ModelConfig, meta: ModelMeta | undefined): ModelConfig {
  if (!meta) return m;
  const fields: Partial<ModelConfig> = {
    displayName: m.displayName ?? meta.name,
    contextWindow: m.contextWindow ?? meta.contextWindow,
    maxTokens: m.maxTokens ?? meta.maxTokens,
    tools: m.tools ?? meta.tools,
    vision: m.vision ?? meta.vision,
    reasoning: m.reasoning ?? meta.reasoning,
    canDisableReasoning: m.canDisableReasoning ?? meta.canDisableReasoning,
  };
  const changed = (Object.keys(fields) as Array<keyof ModelConfig>).some((key) => fields[key] !== m[key]);
  if (!changed) return m;
  const enriched = { ...m, ...fields };
  if ((m.contextWindow == null || m.maxTokens == null) &&
      (meta.contextWindow != null || meta.maxTokens != null || meta.vision || meta.reasoning)) {
    enriched.prefilled = true;
  }
  return enriched;
}

/** 用 models.dev 元数据补全已有模型的缺失参数(displayName/上下文/输出/能力位),不覆盖手填值 */
export async function syncModelsWithModelsDev(
  models: ModelConfig[],
  signal?: AbortSignal,
  options?: { forceRefresh?: boolean },
): Promise<{ models: ModelConfig[]; updatedCount: number }> {
  const metaMap = await fetchModelsDevMeta(signal, options);
  let updatedCount = 0;
  const next = models.map((m) => {
    const enriched = applyModelMeta(m, metaMap.get(m.id));
    if (enriched !== m) updatedCount++;
    return enriched;
  });
  return { models: next, updatedCount };
}

/** 测试连通性 = 拉取模型列表成功 */
export async function testConnection(
  p: Pick<ProviderConfig, 'api' | 'baseUrl' | 'apiKey'>,
): Promise<string> {
  const ids = await fetchProviderModels(p);
  return i18n.t('errors.modelsFetchOk', { count: ids.length });
}
