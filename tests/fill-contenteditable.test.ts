/**
 * G02:contenteditable 填充走顶层 editing host 的整体选中,不继承旧引用结构。
 *
 * 真实缺陷(Gmail 实测):目标解析到引用里的段落时,旧的“选中目标自身 → insertText”
 * 只替换了段落内容,旧 blockquote/padding 和旧引用正文原样保留;旧实现还会在
 * execCommand 未生效时直接 el.textContent = value 强改 DOM 并宣称成功。
 *
 * 这里用 linkedom + 受控 execCommand 替身验证接线:选区必须落在**顶层宿主**、
 * 必须先 delete 再 insertText、且绝不走 textContent 直写兜底。
 * (真实 Chrome 的 execCommand/选区行为见 artifact 中的 headless 证据;linkedom 无布局,
 * 不能替代浏览器验证。)
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers/content-harness';
import { PAGE_ACTION_MESSAGE } from '../lib/types';

interface Call {
  cmd: string;
  value: unknown;
  start: string | null;
}

interface EditorStub {
  calls: Call[];
  /** selectNodeContents 的目标 id(linkedom 的 Range 不实现 startContainer) */
  selected: string | null;
  resetSelected: () => void;
}

interface StubOptions {
  rejectInsert?: boolean;
  /** 模拟编辑器对写入文本做 transform(用于精确比对回归) */
  transform?: (value: string) => string;
  /** 模拟编辑器把新文本留在旧包裹结构里 */
  wrapper?: 'padded-div' | 'double-blockquote';
}

function installEditorStub(
  h: Awaited<ReturnType<typeof createHarness>>,
  host: any,
  options: StubOptions = {},
): EditorStub {
  const calls: Call[] = [];
  let range: any = null;
  let selected: string | null = null;
  const selection = {
    removeAllRanges() {
      range = null;
    },
    addRange(next: any) {
      range = next;
    },
    get anchorNode() {
      return range ? range.startContainer ?? null : null;
    },
  };
  h.window.getSelection = () => selection;
  const realCreateRange = h.document.createRange.bind(h.document);
  h.document.createRange = () => {
    const created = realCreateRange();
    const select = created.selectNodeContents.bind(created);
    created.selectNodeContents = (node: any) => {
      selected = node?.id ?? null;
      return select(node);
    };
    return created;
  };
  h.document.execCommand = (cmd: string, _ui: boolean, value?: unknown) => {
    calls.push({ cmd, value, start: selected });
    if (cmd === 'delete') host.textContent = '';
    if (cmd === 'insertText') {
      if (options.rejectInsert) return false;
      const written = options.transform ? options.transform(String(value ?? '')) : String(value ?? '');
      const lines = written.split('\n');
      const content =
        '<div id="p">' +
        lines.map((line) => (line === '' ? '<div><br></div>' : `<div>${line}</div>`)).join('') +
        '</div>';
      host.innerHTML =
        options.wrapper === 'padded-div'
          ? '<div id="w">' + content + '</div>'
          : options.wrapper === 'double-blockquote'
            ? '<blockquote><blockquote>' + content + '</blockquote></blockquote>'
            : content;
    }
    return true;
  };
  return {
    calls,
    get selected() {
      return selected;
    },
    resetSelected: () => {
      selected = null;
    },
  };
}

test('G02:定位到引用内段落时,选区落在顶层 editing host 且整体替换', async () => {
  const h = await createHarness(
    `<!doctype html><html><body>
      <div id="host" contenteditable="true"><blockquote><div id="p">OLD QUOTE</div></blockquote><div>OLD TAIL</div></div>
    </body></html>`,
  );
  const host = h.document.getElementById('host');
  const stub = installEditorStub(h, host);

  const resolved = await h.dispatch({ type: PAGE_ACTION_MESSAGE, action: 'resolve', selector: '#p' });
  assert.equal(resolved?.ok, true, JSON.stringify(resolved));
  assert.equal(resolved?.canTextInput, false, 'contenteditable 不走 CDP 点击中心路径');

  const filled = await h.dispatch({
    type: PAGE_ACTION_MESSAGE,
    action: 'fill',
    selector: '#p',
    value: 'Hello,\ntext\nmarker',
  });
  assert.equal(filled?.ok, true, JSON.stringify(filled));
  assert.deepEqual(
    stub.calls.map((c) => c.cmd),
    ['delete', 'insertText'],
    '必须先清空整个宿主再插入(旧实现只选段落且无 delete)',
  );
  assert.equal(stub.selected, 'host', '选区必须覆盖整个 editing host,而不是点到的段落');
  assert.equal(stub.calls[1]?.value, 'Hello,\ntext\nmarker');
  assert.ok(
    (filled?.notes ?? []).some((n: string) => /match: the field currently holds/.test(n)),
    `回读必须按逻辑字段文本判 match: ${JSON.stringify(filled?.notes)}`,
  );
  assert.ok(!String(host.innerHTML).includes('OLD QUOTE'), '旧引用正文不得保留');
  assert.ok(!String(host.innerHTML).includes('OLD TAIL'), '旧尾部块不得保留');
});

test('G02:编辑器拒绝 insertText 时如实报告,不用 textContent 强改冒充成功', async () => {
  const h = await createHarness(
    `<!doctype html><html><body><div id="host" contenteditable="true"><div id="p">OLD</div></div></body></html>`,
  );
  const host = h.document.getElementById('host');
  installEditorStub(h, host, { rejectInsert: true });

  const filled = await h.dispatch({
    type: PAGE_ACTION_MESSAGE,
    action: 'fill',
    selector: '#p',
    value: 'NEW TEXT',
  });
  assert.equal(filled?.ok, true, JSON.stringify(filled));
  assert.ok(
    (filled?.notes ?? []).some((n: string) => /rejected the synthesized text/.test(n)),
    `必须如实报告编辑器拒绝: ${JSON.stringify(filled?.notes)}`,
  );
  assert.ok(!String(host.innerHTML).includes('NEW TEXT'), '不得直接写 DOM 来伪装成功');
});

// ── 复核 finding 1/3:结构未验证与精确空格 ─────────────────────────────

test('G02:新文本仍留在 padding 包裹/双层引用时,注记区分 text match 与 structure unverified', async () => {
  for (const wrapper of ['padded-div', 'double-blockquote'] as const) {
    const h = await createHarness(
      `<!doctype html><html><body><div id="host" contenteditable="true"><div id="p">OLD</div></div></body></html>`,
    );
    const host = h.document.getElementById('host');
    installEditorStub(h, host, { wrapper });
    h.setComputedStyle((el: any) => (el?.id === 'w' ? { paddingLeft: '12px', marginLeft: '8px' } : {}));

    const filled = await h.dispatch({
      type: PAGE_ACTION_MESSAGE,
      action: 'fill',
      selector: '#p',
      value: 'NEW',
    });
    const notes = (filled?.notes ?? []).join('\n');
    assert.equal(filled?.ok, true, JSON.stringify(filled));
    assert.ok(!String(host.innerHTML).includes('OLD'), '旧正文必须被整体替换');
    assert.match(notes, /match: the field currently holds/, `文本仍应如实判 match: ${notes}`);
    assert.match(notes, /Structure unverified/, `残留包裹必须标注结构未验证: ${notes}`);
    assert.match(notes, /blockquote|indented <div>/, `注记应给出结构事实: ${notes}`);
  }
});

test('G02:仅 IMG alt 与请求匹配时,实际 fill 注记也必须识别残留包裹', async () => {
  for (const wrapper of ['padded-div', 'double-blockquote'] as const) {
    const h = await createHarness('<html><body><div id="host" contenteditable="true"><div id="p">OLD</div></div></body></html>');
    const host = h.document.getElementById('host');
    installEditorStub(h, host, { wrapper, transform: () => '<img alt="😀">' });
    h.setComputedStyle((el: any) => el?.id === 'w' ? { paddingLeft: '12px' } : {});
    const result = await h.dispatch({ type: PAGE_ACTION_MESSAGE, action: 'fill', selector: '#p', value: '😀' });
    assert.equal(result?.ok, true);
    const notes = (result?.notes ?? []).join('\n');
    assert.match(notes, /match: the field currently holds/);
    assert.match(notes, /Structure unverified/);
    assert.ok(!notes.includes('no residual quote'), '图片文本不能绕过结构检测');
  }
});

test('G02:actual 行首空格与 expected 不一致必须 mismatch;两边一致才 match', async () => {
  const h = await createHarness(
    `<!doctype html><html><body><div id="host" contenteditable="true"><div id="p">OLD</div></div></body></html>`,
  );
  const host = h.document.getElementById('host');
  installEditorStub(h, host, { transform: (value) => `  ${value}` });

  const mismatched = await h.dispatch({
    type: PAGE_ACTION_MESSAGE,
    action: 'fill',
    selector: '#p',
    value: 'x',
  });
  const mismatchNotes = (mismatched?.notes ?? []).join('\n');
  assert.match(mismatchNotes, /mismatch: the field does NOT hold/, `前导空格差异不得被 trim 成假 match: ${mismatchNotes}`);
  assert.match(mismatchNotes, /requested 1 chars/, mismatchNotes);

  const h2 = await createHarness(
    `<!doctype html><html><body><div id="host" contenteditable="true"><div id="p">OLD</div></div></body></html>`,
  );
  installEditorStub(h2, h2.document.getElementById('host'));
  const matched = await h2.dispatch({
    type: PAGE_ACTION_MESSAGE,
    action: 'fill',
    selector: '#p',
    value: '  x',
  });
  assert.match(
    (matched?.notes ?? []).join('\n'),
    /match: the field currently holds/,
    'actual/expected 同为行首空格时必须 match',
  );
});
