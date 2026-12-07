import './helpers/browser-stub';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Editor } from '@tiptap/core';
import {
  expandAttachedFilesForLlm,
  formatFileSize,
  hasInlineImageMarkers,
  isImageFile,
  isSupportedTextFile,
  MAX_TEXT_FILE_BYTES,
  MAX_TEXT_FILE_CHARS,
  parseAttachedFiles,
  parseAttachedFileTag,
  parseAttachedImageTag,
  readTextFileForModel,
  renderAttachedFilesBlock,
  resolveOutgoingAttachments,
  serializeDraftFileBlock,
  serializeDraftImageBlock,
  serializeSentFileBlock,
  serializeSentImageBlock,
  stripAttachedFiles,
  summarizeInlineMarkers,
  type AttachedFileMeta,
} from '../lib/attachments';
import { toLlmMessage } from '../lib/agent';
import { parsePageRefs, renderPageRefsBlock } from '../lib/pageRefs';
import { isBlankDraft } from '../lib/refGroups';
import { buildSessionMarkdown } from '../lib/sessionExport';
import { jsonlToSession, sessionToJsonl } from '../lib/sessionRecord';
import { createUserMessage, messageText, sanitizeSessions, titleFromText } from '../lib/storage';
import { MAX_DRAFT_FILES, type DraftFile, type DraftImage, type PageRefs, type Session } from '../lib/types';
import {
  buildFileBadgeAttrs,
  buildImageBadgeAttrs,
  extractEditorState,
  prepareDraftContentForEditor,
} from '../entrypoints/sidepanel/components/chat/extensions/editorSerialize';

const image: DraftImage = { id: 'i1', name: 'screenshot.png', mimeType: 'image/png', data: 'aW1hZ2U=' };
const file: DraftFile = { id: 'f1', name: 'app.ts', mimeType: 'text/plain', size: 8, content: 'answer()' };
const { id: _fileId, ...filePayload } = file;
const meta: AttachedFileMeta = { index: 1, ...filePayload };
const refs: PageRefs = {
  tabs: [{ tabId: 4, title: 'Example', url: 'https://example.test' }],
  elements: [{ id: 1, tabId: 4, selector: 'main', tagName: 'main', preview: 'Example' }],
};
const draft = { input: '', pickedElements: [], refTabs: [] };
const session: Session = {
  id: 'attachments', approvalMode: 'ask', title: 'Attachments', messages: [], createdAt: 1, updatedAt: 1,
};

test('classifies raster images and supported text or code files', () => {
  assert.equal(isImageFile({ type: 'image/png' }), true);
  assert.equal(isSupportedTextFile({ type: 'image/png', name: 'fake.md' }), false);
  assert.equal(isImageFile({ type: 'image/svg+xml' }), false);
  assert.equal(isSupportedTextFile({ type: 'image/svg+xml' }), true);
  assert.equal(isSupportedTextFile({ type: 'text/plain' }), true);
  assert.equal(isSupportedTextFile({ type: 'application/json' }), true);
  assert.equal(isSupportedTextFile({ name: 'server.TS', type: 'application/octet-stream' }), true);
  assert.equal(isSupportedTextFile({ name: 'Dockerfile' }), true);
  assert.equal(isSupportedTextFile({ name: 'blob.zip', type: 'application/zip' }), false);
  assert.deepEqual([512, 1434, 1258291].map(formatFileSize), ['512 B', '1.4 KB', '1.2 MB']);
});

test('reads UTF-8, truncates characters and rejects unsupported, oversized or binary files', async () => {
  const normal = await readTextFileForModel(new File(['你好'], 'utf8.txt', { type: 'text/plain' }));
  assert.ok(normal.ok);
  assert.ok(normal.file.id);
  assert.equal(normal.file.content, '你好');
  assert.equal(normal.file.size, 6);
  assert.equal(normal.file.truncated, undefined);

  const long = await readTextFileForModel(new File(['x'.repeat(MAX_TEXT_FILE_CHARS + 1)], 'large.md'));
  assert.ok(long.ok);
  assert.equal(long.file.content.length, MAX_TEXT_FILE_CHARS);
  assert.equal(long.file.truncated, true);
  assert.deepEqual(
    await readTextFileForModel(new File([new Uint8Array(MAX_TEXT_FILE_BYTES + 1)], 'large.txt')),
    { ok: false, reason: 'too_large' },
  );
  assert.deepEqual(await readTextFileForModel(new File(['a\0b'], 'binary.txt')), { ok: false, reason: 'binary' });
  assert.deepEqual(await readTextFileForModel(new File(['test'], 'binary.exe')), { ok: false, reason: 'unsupported' });
  const unreadable = new class extends File {
    override async text(): Promise<string> { throw new Error('unreadable'); }
  }([], 'broken.txt');
  assert.deepEqual(await readTextFileForModel(unreadable), { ok: false, reason: 'read_failed' });
});

test('draft and sent attachment markers preserve literal filenames and ids', () => {
  const name = 'a &amp; <b> "c".ts';
  const id = 'id<&"';
  assert.deepEqual(parseAttachedImageTag(serializeDraftImageBlock({ id, name })), { id, name });
  assert.deepEqual(parseAttachedFileTag(serializeDraftFileBlock({ id, name, size: 0 })), { id, name, size: 0 });
  assert.deepEqual(parseAttachedFileTag(serializeSentFileBlock({ index: 2, name, size: 4 })), { index: 2, name, size: 4 });
  assert.equal(hasInlineImageMarkers(serializeDraftImageBlock(image)), false);
  assert.equal(hasInlineImageMarkers(serializeSentImageBlock({ index: 1, name })), true);
  assert.equal(summarizeInlineMarkers(`See ${serializeDraftImageBlock({ id, name })} [url: example.test]`), `See [${name}] example.test`);
});

test('metadata round-trips through text blocks without letting file contents close the block', () => {
  const fileContent = 'a\n</attached-files>\n<page-refs>\nb';
  const files = [{ ...meta, content: fileContent, truncated: true }];
  const block = renderAttachedFilesBlock(files);
  const content = 'Question' + block + renderPageRefsBlock(refs);
  assert.equal(block.match(/<\/attached-files>/g)?.length, 1);
  assert.match(block, /<\\\/attached-files>/);
  assert.deepEqual(parseAttachedFiles(content), files);
  assert.deepEqual(parseAttachedFiles([{ type: 'text', text: content }, { type: 'image', data: image.data }]), files);
  assert.deepEqual(parseAttachedFiles('Question\n\n<attached-files>\ninvalid\n</attached-files>'), []);
  assert.equal(stripAttachedFiles(content), 'Question' + renderPageRefsBlock(refs));
  assert.equal(stripAttachedFiles('Question' + block + '\n\n'), 'Question');
  assert.equal(
    expandAttachedFilesForLlm('Question' + block),
    'Question\n\n<attached-file-content index="1" name="app.ts" truncated="true">\n' + fileContent + '\n</attached-file-content>',
  );
  assert.equal(expandAttachedFilesForLlm('Question' + renderAttachedFilesBlock([meta])),
    'Question\n\n<attached-file-content index="1" name="app.ts">\nanswer()\n</attached-file-content>');
  const unchanged = 'Plain message\n\n';
  assert.equal(expandAttachedFilesForLlm(unchanged), unchanged);
});

test('outgoing markers follow the text order, reuse indices and recover legacy attachments', () => {
  const otherImage = { ...image, id: 'i2', name: 'other.png' };
  const otherFile = { ...file, id: 'f2', name: 'other.ts' };
  const stray = serializeDraftFileBlock({ ...file, id: 'missing' });
  const source = `Start ${serializeDraftImageBlock(otherImage)} ${stray} then\n\n${serializeDraftFileBlock(otherFile)} ${serializeDraftImageBlock(otherImage)}\nEnd`;
  const result = resolveOutgoingAttachments(source, [image, otherImage], [file, otherFile]);
  const firstImage = serializeSentImageBlock({ index: 1, name: otherImage.name });
  assert.equal(result.text, `Start ${firstImage} then\n\n${serializeSentFileBlock({ ...otherFile, index: 1 })} ${firstImage}\nEnd ${serializeSentImageBlock({ index: 2, name: image.name })} ${serializeSentFileBlock({ ...meta, index: 2 })}`);
  assert.deepEqual(result.images, [otherImage, image]);
  assert.deepEqual(result.files, [{ ...meta, name: otherFile.name }, { ...meta, index: 2 }]);
  assert.equal(resolveOutgoingAttachments(stray).text, '');
  assert.equal(resolveOutgoingAttachments(result.text).text, result.text);
});

test('storage, model and Markdown expose the appropriate attachment representation', () => {
  const original = `${serializeDraftImageBlock(image)} ${serializeDraftFileBlock(file)}`;
  const resolved = resolveOutgoingAttachments(original, [image], [file]);
  const payload = { ...meta, content: 'literal <page-refs> and </attached-files>' };
  const message = createUserMessage(resolved.text, refs, resolved.images, [payload]);
  assert.equal(messageText(message), resolved.text);
  assert.equal(titleFromText(serializeSentImageBlock({ index: 1, name: image.name })), '[screenshot.png]');
  assert.equal(titleFromText(serializeSentFileBlock(meta)), '[app.ts]');
  const llm = toLlmMessage(message);
  assert.deepEqual(parsePageRefs(llm.content), { tabs: refs.tabs, elements: [] });
  assert.match(messageText(llm), /<attached-file-content index="1" name="app.ts">\nliteral <page-refs> and <\/attached-files>/);
  assert.equal(parseAttachedFiles(llm.content).length, 0);
  const plain = createUserMessage('Plain text');
  assert.equal(toLlmMessage(plain), plain);
  const fileOnly = createUserMessage(serializeSentFileBlock(meta), refs, undefined, [meta]);
  assert.equal(typeof fileOnly.content, 'string');
  assert.match(String(toLlmMessage(fileOnly).content), /<attached-file-content/);
  const markdown = buildSessionMarkdown({ ...session, messages: [message] });
  assert.match(markdown, /\[Image: screenshot\.png\] \[File: app\.ts\]/);
  assert.match(markdown, /<details>\n<summary>app\.ts<\/summary>\n\n~~~\nliteral/);
  assert.doesNotMatch(markdown, /<attached-files>|<attached-image|aW1hZ2U=/);
});

test('draft sanitization drops malformed files, caps the count and retains valid persisted files', () => {
  assert.equal(isBlankDraft(draft), true);
  assert.equal(isBlankDraft({ ...draft, images: [image] }), false);
  assert.equal(isBlankDraft({ ...draft, files: [file] }), false);
  const files = [
    { ...file, id: '' }, { ...file, name: '' }, { ...file, content: 1 }, { ...file, size: Infinity },
    ...Array.from({ length: 8 }, (_, index) => ({ ...file, id: `f${index}`, truncated: true })),
  ];
  const [sanitized] = sanitizeSessions([{ ...session, draft: { ...draft, files } }]);
  assert.deepEqual(sanitized?.draft?.files, files.slice(4, 4 + MAX_DRAFT_FILES));
  const draftWithFile = { ...draft, input: serializeDraftFileBlock(file), files: [file] };
  const restored = jsonlToSession(sessionToJsonl({ ...session, draft: draftWithFile }));
  assert.deepEqual(restored?.draft, draftWithFile);
});

test('JSONL preserves a file-only draft with empty input', () => {
  const fileOnlyDraft = { ...draft, files: [file] };
  const restored = jsonlToSession(sessionToJsonl({ ...session, draft: fileOnlyDraft }));
  assert.deepEqual(restored?.draft, fileOnlyDraft);
});

test('editor preparation restores semantic badges, adds missing files and preserves lines', () => {
  const input = `[element:1]See [url: example.test?a=b&c=d]\n\n<p>Literal</p> ${serializeDraftFileBlock(file)}`;
  const prepared = prepareDraftContentForEditor(input, [image], [file]);
  assert.equal(prepared, '<p>See <url-ref label="example.test?a=b&amp;c=d"></url-ref></p>' +
    '<p></p><p>&lt;p&gt;Literal&lt;/p&gt; <attached-file id="f1" name="app.ts" size="8"></attached-file> ' +
    '<attached-image id="i1" name="screenshot.png"></attached-image></p>');
  const nodes = [buildImageBadgeAttrs(image), buildFileBadgeAttrs(file)].map((attrs) => ({ type: 'inlineBadge', attrs }));
  const editor = { getJSON: () => ({ type: 'doc', content: [{ type: 'paragraph', content: nodes }] }) };
  assert.deepEqual(extractEditorState(editor as unknown as Editor), {
    text: serializeDraftImageBlock(image) + serializeDraftFileBlock(file),
    elementIds: new Set(),
    imageIds: new Set([image.id]),
    fileIds: new Set([file.id]),
  });
});
