/**
 * WebDAV 同步 bundle 往返回归(决策 36 task-3):
 * JSONL 存储切换后,同步 bundle 仍是 Session[] 形状(JSONL 化只在存储层内部)——
 * 验证序列化/解析往返无损、旧 Session 形状兼容、加密路径可用。
 * 运行:pnpm dlx tsx --test tests/sync-bundle.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
// 副作用导入:测试环境的 browser 全局
import './helpers/browser-stub';
import { serializeSyncBundle, parseSyncBlob, decryptSyncBlob, type SyncBundle } from '../lib/syncPayload';
import { sanitizeSessions } from '../lib/storage';
import type { Session, Settings } from '../lib/types';

const settings: Settings = {
  providerId: 'p1',
  providers: [],
  modelByRole: {},
  language: null,
  rules: [],
  systemPrompt: '',
  webSearch: { provider: 'none' },
} as unknown as Settings;

const session: Session = {
  id: 's1',
  title: '测试会话',
  messages: [
    { role: 'user', content: 'q1', timestamp: 1 } as Session['messages'][number],
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }], api: 'openai-completions', provider: 'p', model: 'm', stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 2 } as Session['messages'][number],
  ],
  createdAt: 1000,
  updatedAt: 2000,
};

const legacyBundle: SyncBundle = {
  version: 1,
  exportedAt: 12345,
  settings,
  sessions: [session],
  activeSessionId: 's1',
};

const bundle: SyncBundle = {
  ...legacyBundle,
  version: 2,
  skills: [{
    id: 'memory-notes',
    name: 'memory-notes',
    description: 'Saved notes.',
    content: 'Remember this.',
    source: 'user',
    enabled: false,
    createdAt: 123,
  }],
};

test('bundle 序列化/解析往返无损(不加密)', async () => {
  const blob = await serializeSyncBundle(bundle);
  const parsed = await parseSyncBlob(blob);
  assert.equal(parsed.kind, 'bundle');
  if (parsed.kind !== 'bundle') return;
  assert.deepEqual(parsed.bundle, bundle);
});

test('加密往返:序列化(带密码)→ parse(encrypted) → 解密无损', async () => {
  const blob = await serializeSyncBundle(bundle, 'secret-password');
  const parsed = await parseSyncBlob(blob);
  assert.equal(parsed.kind, 'encrypted');
  if (parsed.kind !== 'encrypted') return;
  const decrypted = await decryptSyncBlob(parsed.blob, 'secret-password');
  assert.deepEqual(decrypted, bundle);
});

test('v1 bundle without skills parses and decrypts with skills undefined', async () => {
  const parsed = await parseSyncBlob(await serializeSyncBundle(legacyBundle));
  assert.equal(parsed.kind, 'bundle');
  assert.equal(parsed.bundle.skills, undefined);
  assert.deepEqual(parsed.bundle, legacyBundle);

  const encrypted = await serializeSyncBundle(legacyBundle, 'secret-password');
  const decrypted = await decryptSyncBlob(encrypted, 'secret-password');
  assert.equal(decrypted.skills, undefined);
  assert.deepEqual(decrypted, legacyBundle);
});

test('a non-array skills field fails validation in plain and encrypted bundles', async () => {
  const invalidBundle = { ...bundle, skills: {} } as unknown as SyncBundle;
  const parsed = await parseSyncBlob(await serializeSyncBundle(invalidBundle));
  assert.equal(parsed.kind, 'invalid');
  assert.equal(parsed.error, 'sync_error_invalidFile');

  const encrypted = await serializeSyncBundle(invalidBundle, 'secret-password');
  await assert.rejects(decryptSyncBlob(encrypted, 'secret-password'), /corruptFile/);
});

test('旧 Session 形状兼容:缺 draft/compaction 的 bundle 解析后经 sanitize 可用', () => {
  // 旧版数据(无 draft/compaction 字段)在恢复路径经 sanitizeSessions 清洗
  const legacy = [
    {
      id: 'old-1',
      title: '旧会话',
      messages: [{ role: 'user', content: 'legacy', timestamp: 1 }],
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  const sanitized = sanitizeSessions(legacy as never);
  assert.equal(sanitized.length, 1);
  assert.deepEqual(sanitized[0]?.messages, legacy[0]!.messages);
});

test('坏数据 fail-fast:截断的 gzip 被识别为 invalid(不得被当成 bundle)', async () => {
  // 契约:parseSyncBlob 以判别联合返回结果、不抛异常;坏数据→ kind:'invalid' + 可读错误。
  // (旧断言写的是 assert.rejects——它只在 Node 下 i18n.t 自己抛错时才通过,是虚假通过。)
  const parsed = await parseSyncBlob(new Uint8Array([0x1f, 0x8b, 0x00, 0x01]));
  assert.equal(parsed.kind, 'invalid');
  assert.ok(
    typeof (parsed as { error?: unknown }).error === 'string' &&
      (parsed as { error: string }).error.length > 0,
    'invalid 应带可读错误文案',
  );
  // 正例对照:合法 bundle 不得被判为 invalid
  const ok = await parseSyncBlob(await serializeSyncBundle({ version: 1, sessions: [], settings: {} } as never));
  assert.equal(ok.kind, 'bundle');
});
