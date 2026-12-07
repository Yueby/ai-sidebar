import './helpers/browser-stub';
import assert from 'node:assert/strict';
import test from 'node:test';
import { i18n } from '#i18n';
import type { Provider } from '@earendil-works/pi-ai';
import { createFauxCore, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { disposeSessionAgent, runAgentTurn, setAgentOverrides, toLlmMessage } from '../lib/agent';
import { runCompact } from '../lib/compaction';
import { estimateTokens } from '../lib/contextTokens';
import { parsePageRefs, renderPageRefsBlock } from '../lib/pageRefs';
import { buildSessionMarkdown } from '../lib/sessionExport';
import { jsonlToSession, sessionToJsonl } from '../lib/sessionRecord';
import { createUserMessage, messageText, sanitizeSessions, userMessageImages } from '../lib/storage';
import { MAX_DRAFT_IMAGES, type DraftImage, type PageRefs, type Session } from '../lib/types';

const image: DraftImage = {
  id: 'attachment-1',
  data: 'aW1hZ2UtYnl0ZXM=',
  mimeType: 'image/png',
  name: 'sample.png',
};
const imageBlock = { type: 'image', data: image.data, mimeType: image.mimeType } as const;
const refs: PageRefs = {
  tabs: [{ tabId: 1, title: 'Example', url: 'https://example.test', focused: true }],
  elements: [{ id: 1, tabId: 1, selector: 'img', tagName: 'img', preview: 'Example image' }],
};
const session: Session = {
  id: 'multimodal',
  title: 'Attachments',
  approvalMode: 'ask',
  messages: [],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

test('plain user messages keep the original string byte for byte', () => {
  const text = '  Describe this.\n\n';
  assert.equal(createUserMessage(text).content, text);
  assert.equal(createUserMessage(text, { tabs: [], elements: [] }, []).content, text);
  assert.equal(createUserMessage(text, refs, []).content, text + renderPageRefsBlock(refs));
});

test('attached images use pi message blocks and keep refs in the text block', () => {
  const message = createUserMessage('Describe this.', refs, [image]);
  assert.deepEqual(message.content, [
    { type: 'text', text: 'Describe this.' + renderPageRefsBlock(refs) },
    imageBlock,
  ]);
  assert.deepEqual(parsePageRefs(message.content), refs);
  assert.deepEqual(userMessageImages(message), [{ data: image.data, mimeType: image.mimeType }]);
  assert.deepEqual(createUserMessage('', undefined, [image]).content, [imageBlock]);
});

test('draft sanitization keeps valid images up to the limit and omits an empty images field', () => {
  const validImages = Array.from({ length: MAX_DRAFT_IMAGES + 1 }, (_, i) => ({ ...image, id: `img-${i}` }));
  const invalidImages = [null, { ...image, id: '' }, { ...image, data: '' }, { ...image, mimeType: 'text/plain' }];
  const [capped, unnamed, empty] = sanitizeSessions([
    { ...session, draft: { images: [...invalidImages, ...validImages] } },
    { ...session, draft: { images: [{ ...image, name: 42 }] } },
    { ...session, draft: { images: invalidImages } },
  ]);
  assert.deepEqual(capped?.draft?.images, validImages.slice(0, MAX_DRAFT_IMAGES));
  assert.deepEqual(unnamed?.draft?.images, [{ id: image.id, data: image.data, mimeType: image.mimeType }]);
  assert.deepEqual(empty?.draft, { input: '', refTabs: [], pickedElements: [] });
});

test('message sanitization filters malformed user blocks and keeps text and images in order', () => {
  const textBlock = { type: 'text', text: 'Describe this.' };
  const message = {
    role: 'user',
    content: [null, textBlock, { type: 'text', text: 42 }, imageBlock,
      { ...imageBlock, data: 42 }, { ...imageBlock, mimeType: 'text/plain' }, { type: 'thinking' }],
    timestamp: session.createdAt,
  };
  const [sanitized] = sanitizeSessions([{ ...session, messages: [message] }]);
  assert.deepEqual(sanitized?.messages, [{ ...message, content: [textBlock, imageBlock] }]);
  assert.equal(messageText(sanitized!.messages[0]!), textBlock.text);
});

test('LLM messages omit element metadata and adapt images to model capability', () => {
  const message = createUserMessage('Describe this.', refs, [image]);
  const requestText = 'Describe this.' + renderPageRefsBlock({ tabs: refs.tabs, elements: [] });
  const vision = toLlmMessage(message, true);
  assert.deepEqual(vision.content, [{ type: 'text', text: requestText }, imageBlock]);
  assert.deepEqual(parsePageRefs(vision.content), { tabs: refs.tabs, elements: [] });
  assert.deepEqual(toLlmMessage(message, false).content, [
    { type: 'text', text: requestText },
    { type: 'text', text: '[Attached image omitted because the selected model does not support image input.]' },
  ]);
  assert.deepEqual(parsePageRefs(message.content), refs);
  assert.deepEqual(userMessageImages(message), [{ data: image.data, mimeType: image.mimeType }]);
});

test('a reused Agent adapts its retained images after switching to a text-only model', async () => {
  const faux = createFauxCore({
    tokensPerSecond: 0,
    models: [{ id: 'vision', input: ['text', 'image'] }, { id: 'text', input: ['text'] }],
  });
  const provider = {
    id: 'faux-provider', name: 'Faux', api: 'openai-completions' as const,
    baseUrl: 'https://example.invalid/v1', apiKey: '', models: [],
  };
  const received: unknown[] = [];
  const capture = (context: Parameters<typeof faux.streamSimple>[1]) => {
    received.push(context.messages[0]?.content);
    return fauxAssistantMessage('Reply');
  };
  faux.setResponses([capture, capture]);
  setAgentOverrides({
    resolveModel: (opts) => faux.getModel(opts.modelId),
    streamFn: faux.streamSimple as never,
    tools: [],
  });

  const options = { sessionId: session.id, provider, thinkingLevel: 'off' as const };
  const attached = createUserMessage('', undefined, [image]);
  try {
    await runAgentTurn({ ...options, modelId: 'vision', userMessage: attached });
    const result = await runAgentTurn({ ...options, modelId: 'text', userMessage: createUserMessage('Continue.') });
    assert.deepEqual(received, [attached.content, toLlmMessage(attached, false).content]);
    assert.deepEqual(result.messages[0], attached);
  } finally {
    disposeSessionAgent(session.id);
    setAgentOverrides(null);
  }
});

test('JSONL round-trips multimodal messages and a draft containing only an image', () => {
  const messages = [createUserMessage('Describe this.', refs, [image]), createUserMessage('', undefined, [image])];
  const draft = { input: '', refTabs: [], pickedElements: [], images: [image] };
  const restored = jsonlToSession(sessionToJsonl({ ...session, messages, draft }));
  assert.deepEqual(restored.messages, messages);
  assert.deepEqual(restored.draft, draft);
});

test('token estimation counts 1200 tokens per attached image', () => {
  assert.equal(estimateTokens(createUserMessage('', undefined, [image])), 1200);
  assert.equal(estimateTokens(createUserMessage('Look', undefined, [image, image])), 2401);
});

test('compaction gives the summarizer a text marker for an image-only message', async () => {
  const faux = fauxProvider({
    api: 'openai-completions',
    tokensPerSecond: 0,
    models: [{ id: 'summary', contextWindow: 8000 }],
  });
  let prompt: unknown;
  faux.setResponses([(context) => {
    prompt = context.messages[0]?.content;
    return fauxAssistantMessage('Summary');
  }]);
  const result = await runCompact({
    provider: faux.provider as Provider<'openai-completions'>,
    modelId: 'summary',
    messages: [createUserMessage('', undefined, [image]), createUserMessage('Recent text. '.repeat(1000))],
  });
  assert.equal(result.summaryContent, 'Summary');
  assert.match(JSON.stringify(prompt), /\[User\]: \[Attached image\]/);
  assert.ok(!JSON.stringify(prompt).includes(image.data));
});

test('Markdown exports a localized placeholder for both image-only and text-plus-image messages', () => {
  const markdown = buildSessionMarkdown({
    ...session,
    messages: [createUserMessage('', undefined, [image]), createUserMessage('Describe this.', refs, [image])],
  });
  const placeholder = i18n.t('exportFile.image');
  const heading = i18n.t('exportFile.userRole');
  assert.ok(markdown.includes(`${heading}\n\n${placeholder}\n`));
  assert.ok(markdown.includes(`${heading}\n\nDescribe this.`));
  assert.equal(markdown.split(placeholder).length - 1, 2);
  assert.ok(!markdown.includes('<page-refs>'));
  assert.ok(!markdown.includes(image.data));
});
