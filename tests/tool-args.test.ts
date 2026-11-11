/**
 * 工具参数契约回归(接线到 execute,不只测脱离的 helper):
 * ① read_element 接受动作同形 locator(嵌套对象)并保留顶层 role/name 兼容;
 *    selector 与 locator 双给、嵌套与顶层双给都必须明确拒绝,不得静默取其一。
 * ② search_element 的 query 收到 JSON 数组字符串时给出字段错误 + 合法示例,
 *    既不偷偷 JSON.parse,也不当成零匹配。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadElementToolDefinition, parseReadElementTarget } from '../lib/tools/read-element';
import { createSearchElementToolDefinition, normalizeSearchQuery } from '../lib/tools/search-element';

const textOf = (res: { content: unknown }): string =>
  String((res.content as { type: string; text: string }[])[0]?.text ?? '');

test('parseReadElementTarget:selector / 顶层 role+name / 嵌套 locator 三种写法', () => {
  assert.deepEqual(parseReadElementTarget({ selector: '  #shadow-host p  ' }), {
    kind: 'selector',
    selector: '#shadow-host p',
  });
  assert.deepEqual(parseReadElementTarget({ role: 'button', name: '提交', ordinal: 2 }), {
    kind: 'locator',
    role: 'button',
    name: '提交',
    ordinal: 2,
  });
  assert.deepEqual(parseReadElementTarget({ role: 'button' }), {
    kind: 'locator',
    role: 'button',
    name: '',
    ordinal: undefined,
  });
  assert.deepEqual(parseReadElementTarget({ locator: { role: 'textbox', name: '' } }), {
    kind: 'locator',
    role: 'textbox',
    name: '',
    ordinal: undefined,
  });
});

test('parseReadElementTarget:矛盾/缺失参数明确拒绝', () => {
  const errorOf = (args: unknown): string => {
    const parsed = parseReadElementTarget(args);
    assert.equal(parsed.kind, 'error', `应被拦下: ${JSON.stringify(args)}`);
    return (parsed as { message: string }).message;
  };
  assert.match(errorOf(undefined), /Provide a target/);
  assert.match(errorOf({}), /Provide a target/);
  assert.match(errorOf({ selector: '   ' }), /Invalid selector/);
  assert.match(errorOf({ selector: '.x', role: 'button', name: '' }), /exactly one target/);
  assert.match(errorOf({ selector: '.x', locator: { role: 'button', name: '' } }), /exactly one target/);
  assert.match(errorOf({ locator: { role: 'button', name: '' }, role: 'link' }), /not both/);
  assert.match(errorOf({ locator: { role: '  ', name: '' } }), /role must be a non-empty string/);
  assert.match(errorOf({ locator: { role: 'button', name: 5 } }), /name must be a string/);
  for (const ordinal of [0, -1, 2.7, Infinity, NaN, '2', null]) {
    assert.match(errorOf({ locator: { role: 'button', name: '', ordinal } }), /locator.ordinal/);
  }
  for (const locator of [[], 'button', 42]) {
    assert.match(errorOf({ locator }), /expected an object/);
  }
  assert.match(errorOf(null), /expected an object/);
  assert.match(errorOf([]), /expected an object/);
});

test('read_element execute:动作同形 locator 接线生效,矛盾参数在解析阶段被拒', async () => {
  const tool = createReadElementToolDefinition([], [], false, new Set([1]));
  const conflict = await tool.execute('c1', { tabId: 1, selector: '.x', role: 'button', name: '' });
  assert.match(textOf(conflict), /exactly one target/);

  const nestedConflict = await tool.execute('c2', {
    tabId: 1,
    locator: { role: 'button', name: 'ok' },
    role: 'link',
  });
  assert.match(textOf(nestedConflict), /not both/);

  for (const ordinal of [0, -1, 2.7, Infinity, '2']) {
    const invalid = await tool.execute('bad-ordinal', {
      tabId: 1, locator: { role: 'button', name: 'ok', ordinal },
    } as never);
    assert.match(textOf(invalid), /Invalid locator.ordinal/);
    assert.ok(!textOf(invalid).includes('Failed to read element'));
  }
  for (const locator of [[], 'button', 42]) {
    const invalid = await tool.execute('bad-locator', { tabId: 1, locator } as never);
    assert.match(textOf(invalid), /expected an object/);
  }

  // 合法目标会继续走 resolveElement(无 content script → 失败文本),证明解析已放行
  const ok = await tool.execute('c3', { tabId: 1, locator: { role: 'button', name: 'ok' } });
  assert.match(textOf(ok), /Failed to read element/);
});

test('normalizeSearchQuery:string / array 合法;JSON 数组字符串给字段错误', () => {
  assert.deepEqual(normalizeSearchQuery(undefined), { ok: true, query: undefined });
  assert.deepEqual(normalizeSearchQuery('  submit  '), { ok: true, query: 'submit' });
  assert.deepEqual(normalizeSearchQuery(['button', ' textbox ']), { ok: true, query: ['button', 'textbox'] });
  assert.deepEqual(normalizeSearchQuery([]), { ok: true, query: undefined });
  assert.equal(normalizeSearchQuery(['button', 5]).ok, false, '混合类型数组不得静默丢项');

  const jsonArray = normalizeSearchQuery('["button","textbox"]');
  assert.equal(jsonArray.ok, false);
  assert.match((jsonArray as { error: string }).error, /JSON-encoded array/);
  assert.match((jsonArray as { error: string }).error, /\[\"button\", \"textbox\"\]/, '必须给合法示例');

  // 非 JSON 的方括号字面量照常当普通字符串(不误报)
  assert.deepEqual(normalizeSearchQuery('[not json'), { ok: true, query: '[not json' });
  assert.equal(normalizeSearchQuery(42).ok, false);
});

test('search_element execute:JSON 数组字符串不落到零匹配,而是字段错误', async () => {
  const tool = createSearchElementToolDefinition();
  const res = await tool.execute('c1', { tabId: 1, query: '["button","textbox"]' });
  const text = textOf(res);
  assert.match(text, /Invalid query/);
  assert.match(text, /JSON-encoded array/);
  assert.ok(!/No interactive elements found/.test(text), '不得混成零匹配');
  const invalidItems = await tool.execute('invalid-items', { tabId: 1, query: ['button', 5] } as never);
  assert.match(textOf(invalidItems), /every array item must be a string/);
});

test('search_element execute:真数组正常过滤(端到端接线)', async () => {
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/' });
  stub.tabs.sendMessage = async () => ({
    url: 'https://x.example/',
    title: 'X',
    total: 1,
    truncated: false,
    durationMs: 1,
    elements: [{ role: 'button', name: '提交', ordinal: 1, disabled: false, visible: true }],
  });
  try {
    const tool = createSearchElementToolDefinition();
    const res = await tool.execute('c1', { tabId: 1, query: ['button', 'textbox'] });
    assert.match(textOf(res), /- button "提交"/);
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});
