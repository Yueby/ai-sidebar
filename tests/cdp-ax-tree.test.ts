import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { browser } from 'wxt/browser';
import { captureCrossOriginFramesAxTrees } from '../lib/cdp';
import {
  cdpAxNodesToA11yNodes,
  extractCrossOriginFrames,
  renderCrossOriginFrameTrees,
  type CdpFrameTreeNode,
  type CdpRawAxNode,
} from '../lib/cdpAxTree';
import { createReadPageToolDefinition } from '../lib/tools/read-page';

test('extracts nested HTTP(S) frames against the main origin in preorder with a cap', () => {
  const tree: CdpFrameTreeNode = {
    frame: { id: 'main', url: 'https://main.example/page' },
    childFrames: [
      {
        frame: { id: 'same', url: 'https://main.example/child' },
        childFrames: [{ frame: { id: 'nested', url: 'https://other.example', name: 'Nested' } }],
      },
      {
        frame: { id: 'cross', url: 'http://main.example' },
        childFrames: [{ frame: { id: 'main-again', url: 'https://main.example/inside' } }],
      },
      { frame: { id: 'blank', url: 'about:blank' } },
      { frame: { id: 'invalid', url: '' } },
    ],
  };
  assert.deepEqual(extractCrossOriginFrames(tree).map((frame) => frame.frameId), ['nested', 'cross']);
  assert.deepEqual(extractCrossOriginFrames(tree, 1), [
    { frameId: 'nested', url: 'https://other.example', name: 'Nested' },
  ]);
  assert.deepEqual(extractCrossOriginFrames(tree, 0), []);
});

test('converts AX nodes to preorder, promotes ignored nodes and drops redundant static text', () => {
  const nodes = cdpAxNodesToA11yNodes([
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['ignored', 'link'] },
    { nodeId: 'ignored', ignored: true, childIds: ['heading', 'paragraph'] },
    { nodeId: 'paragraph', role: { value: 'paragraph' } },
    { nodeId: 'inline', parentId: 'plain', role: { value: 'InlineTextBox' }, name: { value: 'Body' } },
    { nodeId: 'plain', parentId: 'paragraph', role: { value: 'StaticText' }, name: { value: 'Body' } },
    { nodeId: 'heading', role: { value: 'Heading' }, name: { value: 'Title' }, properties: [
      { name: 'level', value: { value: 2 } },
      { name: 'focused', value: { value: true } },
      { name: 'disabled', value: { value: false } },
    ] },
    { nodeId: 'duplicate', parentId: 'heading', role: { value: 'StaticText' }, name: { value: 'Title' } },
    { nodeId: 'link', role: { value: 'Link' }, name: { value: 'Next' }, properties: [
      { name: 'url', value: { value: 'https://other.example/next' } },
    ] },
  ]);
  assert.deepEqual(nodes.map(({ depth, role, name, text }) => [depth, role, name ?? text]), [
    [0, 'heading', 'Title'], [0, 'paragraph', undefined], [1, 'text', 'Body'], [0, 'link', 'Next'],
  ]);
  assert.deepEqual(nodes[0]?.states, ['focused', 'level=2']);
  assert.equal(nodes[3]?.href, 'https://other.example/next');
});

test('password values and their internal text are omitted while ordinary field values are retained', () => {
  const markers: Partial<CdpRawAxNode>[] = [
    { role: { value: 'password' } },
    { description: { value: 'Password field' } },
    { properties: [{ name: 'type', value: { value: 'password' } }] },
    { properties: [{ name: 'inputType', value: { value: 'password' } }] },
    { properties: [{ name: 'protected', value: { value: true } }] },
  ];
  const rawNodes: CdpRawAxNode[] = markers.flatMap((marker, index) => [
    { nodeId: `field-${index}`, role: { value: 'textbox' }, value: { value: 'sensitive' }, ...marker },
    { nodeId: `text-${index}`, parentId: `field-${index}`, role: { value: 'StaticText' }, name: { value: 'sensitive' } },
  ]);
  rawNodes.push(
    { nodeId: 'masked', role: { value: 'textbox' }, value: { value: '••••' } },
    { nodeId: 'ordinary', role: { value: 'textbox' }, value: { value: 'hello' } },
  );
  const nodes = cdpAxNodesToA11yNodes(rawNodes);
  assert.equal(nodes.length, markers.length + 2);
  assert.deepEqual(nodes.flatMap((node) => node.value ?? []), ['hello']);
  assert.ok(!JSON.stringify(nodes).includes('sensitive'));
});

test('renders escaped frame attributes, per-frame limits and frame errors', () => {
  const rendered = renderCrossOriginFrameTrees([
    {
      frameId: 'good', url: 'https://other.example/?a=1&b=2', name: 'A "name" <tag>',
      nodes: [{ role: 'heading', depth: 0, name: 'First' }, { role: 'link', depth: 0, name: 'Second' }],
    },
    { frameId: 'failed', url: 'https://bad.example', nodes: [], error: 'Frame unavailable.' },
  ], { maxLinesPerFrame: 1 });
  assert.match(rendered, /<cross-origin-frame url="https:\/\/other.example\/\?a=1&amp;b=2" name="A &quot;name&quot; &lt;tag&gt;">/);
  assert.match(rendered, /- heading "First"/);
  assert.match(rendered, /tree truncated at 1 lines/);
  assert.doesNotMatch(rendered, /Second/);
  assert.match(rendered, /<cross-origin-frame url="https:\/\/bad.example">\nFrame unavailable\.\n<\/cross-origin-frame>/);
});

test('read_page leaves the debugger idle by default and renders successful and failed frames on opt-in', async (t) => {
  const url = 'https://main.example';
  t.mock.method(browser.tabs, 'get', async () => ({ url }));
  t.mock.method(browser.tabs, 'sendMessage', async () => ({
    url, title: 'Main', total: 1, truncated: false,
    nodes: [{ role: 'iframe', depth: 0, note: 'cross-origin iframe (https://other.example)' }],
  }));
  const attach = t.mock.method(browser.debugger, 'attach', async () => {});
  const sendCommand = t.mock.method(browser.debugger, 'sendCommand', async (
    _target: unknown, method: string, params?: { frameId: string },
  ) => {
    if (method === 'Page.getFrameTree') {
      return { frameTree: {
        frame: { id: 'main', url },
        childFrames: [
          { frame: { id: 'unavailable', url: 'https://other.example' } },
          { frame: { id: 'readable', url: 'https://frame.example' } },
        ],
      } };
    }
    if (params?.frameId === 'unavailable') throw new Error('Frame unavailable');
    return { nodes: [{ nodeId: 'child', role: { value: 'button' }, name: { value: 'Confirm' } }] };
  });

  const tool = createReadPageToolDefinition([], new Set([12]));
  const normal = await tool.execute('default', { tabId: 12, mode: 'tree' });
  assert.match(JSON.stringify(normal.content), /pass includeCrossOriginFrames: true/);
  assert.equal(attach.mock.callCount(), 0);

  const optedIn = await tool.execute('opt-in', { tabId: 12, mode: 'tree', includeCrossOriginFrames: true });
  const text = optedIn.content[0];
  assert.equal(text?.type, 'text');
  assert.match(text.text, /<cross-origin-frames>/);
  assert.match(text.text, /Chrome could not read this frame/);
  assert.match(text.text, /- button "Confirm"/);
  assert.equal(attach.mock.callCount(), 1);
  assert.deepEqual(sendCommand.mock.calls.map(({ arguments: [, method] }) => method), [
    'Page.getFrameTree', 'Accessibility.getFullAXTree', 'Accessibility.getFullAXTree',
  ]);
});

test('reads a cross-site iframe through its debugger child session and cleans up auto-attach', async (t) => {
  const tabId = 13;
  const sessionId = 'child-session';
  const events = new Set<Parameters<typeof browser.debugger.onEvent.addListener>[0]>();
  const onEvent = {
    addListener: (listener: Parameters<typeof browser.debugger.onEvent.addListener>[0]) => events.add(listener),
    removeListener: (listener: Parameters<typeof browser.debugger.onEvent.removeListener>[0]) => events.delete(listener),
  };
  Object.assign(browser.debugger, { onEvent });
  t.after(() => Reflect.deleteProperty(browser.debugger, 'onEvent'));

  const sameSessionUrl = 'https://same-session.example/embedded';
  const childUrl = 'https://oopif.example/embedded';
  const sendCommand = t.mock.method(browser.debugger, 'sendCommand', async (
    target: { tabId: number; sessionId?: string }, method: string, params?: Record<string, unknown>,
  ) => {
    if (method === 'Page.getFrameTree') {
      return { frameTree: {
        frame: { id: 'main', url: 'https://main.example' },
        childFrames: [{ frame: { id: 'same-session-frame', url: sameSessionUrl } }],
      } };
    }
    if (method === 'Target.setAutoAttach' && params?.autoAttach) {
      for (const listener of events) {
        listener({ tabId: tabId + 1 }, 'Target.attachedToTarget', {
          sessionId: 'other-window', targetInfo: { type: 'iframe', targetId: 'ignored', url: 'https://ignored.example' },
        });
        listener({ tabId }, 'Target.attachedToTarget', {
          sessionId: 'duplicate', targetInfo: { type: 'iframe', targetId: 'duplicate', url: sameSessionUrl },
        });
        listener({ tabId }, 'Target.attachedToTarget', {
          sessionId, targetInfo: { type: 'iframe', targetId: 'child-frame', url: childUrl },
        });
      }
    }
    if (method === 'Accessibility.getFullAXTree' && target.sessionId === sessionId) {
      return { nodes: [
        { nodeId: 'field', role: { value: 'textbox' }, name: { value: 'Password' }, value: { value: 'sensitive' },
          properties: [{ name: 'protected', value: { value: true } }] },
        { nodeId: 'child', parentId: 'field', role: { value: 'StaticText' }, name: { value: 'sensitive' } },
        { nodeId: 'button', role: { value: 'button' }, name: { value: 'Submit' } },
      ] };
    }
  });

  const trees = await captureCrossOriginFramesAxTrees(tabId);
  assert.deepEqual(trees?.map(({ url }) => url), [sameSessionUrl, childUrl]);
  assert.deepEqual(trees?.[1]?.nodes.map(({ name }) => name), ['Password', 'Submit']);
  assert.doesNotMatch(JSON.stringify(trees), /sensitive/);
  assert.equal(events.size, 0);
  assert.deepEqual(sendCommand.mock.calls.map(({ arguments: args }) => args), [
    [{ tabId }, 'Page.getFrameTree'],
    [{ tabId }, 'Accessibility.getFullAXTree', { frameId: 'same-session-frame' }],
    [{ tabId }, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }],
    [{ tabId, sessionId }, 'Accessibility.getFullAXTree', {}],
    [{ tabId }, 'Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }],
    [{ tabId }, 'Target.detachFromTarget', { sessionId: 'duplicate' }],
    [{ tabId }, 'Target.detachFromTarget', { sessionId }],
  ]);
});
