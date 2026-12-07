import type { DraftFile, DraftImage } from './types';

export const ATTACHED_IMAGE_TAG = 'attached-image';
export const ATTACHED_FILE_TAG = 'attached-file';
export const ATTACHED_FILES_BLOCK_TAG = 'attached-files';
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_FILE_CHARS = 32_000;

const textMimeTypes = [
  'application/json', 'application/xml', 'application/javascript', 'application/typescript',
  'application/x-javascript', 'application/x-yaml', 'application/yaml', 'application/toml',
  'application/sql', 'image/svg+xml',
];
const textExtensions = [
  '.txt', '.md', '.markdown', '.json', '.jsonc', '.jsonl', '.js', '.mjs', '.cjs', '.ts',
  '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.kt', '.c', '.cpp', '.cc', '.h', '.hpp',
  '.cs', '.rb', '.php', '.swift', '.css', '.scss', '.less', '.html', '.htm', '.xml', '.svg',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env', '.csv', '.tsv', '.sql', '.sh',
  '.bash', '.zsh', '.ps1', '.bat', '.dockerfile', '.log', '.diff', '.patch', '.graphql',
  '.prisma', '.vue', '.svelte',
];

export const TEXT_FILE_ACCEPT = ['image/*', 'text/*', ...textMimeTypes, ...textExtensions].join(',');

export interface AttachedFileMeta {
  index: number;
  name: string;
  mimeType: string;
  size: number;
  content: string;
  truncated?: boolean;
}

export function isImageFile(file: { name?: string; type?: string }): boolean {
  const type = file.type?.toLowerCase();
  return !!type?.startsWith('image/') && type !== 'image/svg+xml';
}

export function isSupportedTextFile(file: { name?: string; type?: string }): boolean {
  const type = file.type?.toLowerCase() ?? '';
  const name = file.name?.toLowerCase() ?? '';
  const extensionStart = name.lastIndexOf('.');
  return !isImageFile(file) && (
    type.startsWith('text/') || textMimeTypes.includes(type) || name === 'dockerfile' ||
    (extensionStart >= 0 && textExtensions.includes(name.slice(extensionStart)))
  );
}

export async function readTextFileForModel(file: File): Promise<
  { ok: true; file: DraftFile } |
  { ok: false; reason: 'unsupported' | 'too_large' | 'binary' | 'read_failed' }
> {
  if (!isSupportedTextFile(file)) return { ok: false, reason: 'unsupported' };
  if (file.size > MAX_TEXT_FILE_BYTES) return { ok: false, reason: 'too_large' };
  let content: string;
  try {
    content = await file.text();
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
  if (content.includes('\0')) return { ok: false, reason: 'binary' };
  const truncated = content.length > MAX_TEXT_FILE_CHARS;
  return {
    ok: true,
    file: {
      id: crypto.randomUUID(),
      name: file.name,
      mimeType: file.type || 'text/plain',
      size: file.size,
      content: content.slice(0, MAX_TEXT_FILE_CHARS),
      ...(truncated ? { truncated } : {}),
    },
  };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const [unit, divisor] = bytes < 1024 ** 2 ? ['KB', 1024] as const : ['MB', 1024 ** 2] as const;
  return `${Number((bytes / divisor).toFixed(1))} ${unit}`;
}

const attrEntities = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' } as const;

export function escapeXmlAttr(value: string): string {
  return value.replace(/[&"<>]/g, (char) => attrEntities[char as keyof typeof attrEntities]);
}

export function unescapeXmlAttr(value: string): string {
  return value.replace(/&(amp|quot|lt|gt);/g, (entity) => {
    switch (entity) {
      case '&amp;': return '&';
      case '&quot;': return '"';
      case '&lt;': return '<';
      default: return '>';
    }
  });
}

export function serializeDraftImageBlock({ id, name }: { id: string; name?: string }): string {
  return `<${ATTACHED_IMAGE_TAG} id="${escapeXmlAttr(id)}" name="${escapeXmlAttr(name ?? '')}" />`;
}

export function serializeDraftFileBlock({ id, name, size }: Pick<DraftFile, 'id' | 'name' | 'size'>): string {
  return `<${ATTACHED_FILE_TAG} id="${escapeXmlAttr(id)}" name="${escapeXmlAttr(name)}" size="${size}" />`;
}

export function serializeSentImageBlock({ index, name }: { index: number; name?: string }): string {
  return `<${ATTACHED_IMAGE_TAG} index="${index}" name="${escapeXmlAttr(name ?? '')}" />`;
}

export function serializeSentFileBlock({ index, name, size }: Pick<AttachedFileMeta, 'index' | 'name' | 'size'>): string {
  return `<${ATTACHED_FILE_TAG} index="${index}" name="${escapeXmlAttr(name)}" size="${size}" />`;
}

function parseTagAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const [, key, value] of tag.matchAll(/([\w-]+)="([^"]*)"/g)) {
    if (key !== undefined && value !== undefined) attrs.set(key, unescapeXmlAttr(value));
  }
  return attrs;
}

function parseAttachmentIdentity(attrs: Map<string, string>) {
  const id = attrs.get('id');
  const index = Number(attrs.get('index'));
  return {
    ...(id ? { id } : {}),
    ...(Number.isSafeInteger(index) && index > 0 ? { index } : {}),
    name: attrs.get('name') ?? '',
  };
}

export function parseAttachedImageTag(tag: string): { id?: string; index?: number; name: string } | null {
  if (!/^<attached-image(?=[\s/>])[^>]*>$/.test(tag)) return null;
  return parseAttachmentIdentity(parseTagAttributes(tag));
}

export function parseAttachedFileTag(tag: string): { id?: string; index?: number; name: string; size?: number } | null {
  if (!/^<attached-file(?=[\s/>])[^>]*>$/.test(tag)) return null;
  const attrs = parseTagAttributes(tag);
  const size = Number(attrs.get('size'));
  return {
    ...parseAttachmentIdentity(attrs),
    ...(attrs.has('size') && Number.isFinite(size) && size >= 0 ? { size } : {}),
  };
}

export function hasInlineImageMarkers(text: string): boolean {
  for (const [tag] of text.matchAll(/<attached-image(?=[\s/>])[^>]*>/g)) {
    if (parseAttachedImageTag(tag)?.index) return true;
  }
  return false;
}

const filesBlockPattern = /<attached-files>\n([^\n]*)\n<\/attached-files>/;

export function renderAttachedFilesBlock(files: readonly AttachedFileMeta[]): string {
  const json = JSON.stringify(files).replace(/<\//g, '<\\/');
  return `\n\n<${ATTACHED_FILES_BLOCK_TAG}>\n${json}\n</${ATTACHED_FILES_BLOCK_TAG}>`;
}

export function parseAttachedFiles(content: unknown): AttachedFileMeta[] {
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.map((block) => block?.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
    : '';
  const json = filesBlockPattern.exec(text)?.[1];
  if (!json) return [];
  let files: unknown;
  try {
    files = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(files)) return [];
  return files.flatMap((file): AttachedFileMeta[] => {
    if (!file || typeof file !== 'object') return [];
    const { index, name, mimeType, size, content, truncated } = file as Partial<AttachedFileMeta>;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1 ||
        typeof name !== 'string' || !name.trim() || typeof mimeType !== 'string' ||
        typeof size !== 'number' || !Number.isFinite(size) || size < 0 || typeof content !== 'string') return [];
    return [{ index, name, mimeType, size, content, ...(truncated === true ? { truncated } : {}) }];
  });
}

export function stripAttachedFiles(text: string): string {
  return text.replace(new RegExp(`\\n*${filesBlockPattern.source}(?:\\n*$)?`, 'g'), '');
}

export function expandAttachedFilesForLlm(text: string): string {
  const files = parseAttachedFiles(text);
  if (!files.length) return text;
  const blocks = files.map((file) =>
    `<attached-file-content index="${file.index}" name="${escapeXmlAttr(file.name)}"${file.truncated ? ' truncated="true"' : ''}>\n${file.content}\n</attached-file-content>`,
  );
  return [stripAttachedFiles(text), ...blocks].join('\n\n');
}

export function resolveOutgoingAttachments(
  text: string,
  draftImages: readonly DraftImage[] = [],
  draftFiles: readonly DraftFile[] = [],
): { text: string; images: DraftImage[]; files: AttachedFileMeta[] } {
  const images: DraftImage[] = [];
  const files: AttachedFileMeta[] = [];
  const imageIndices = new Map<string, number>();
  const fileIndices = new Map<string, number>();

  const imageMarker = (image: DraftImage, name = image.name) => {
    if (!imageIndices.has(image.id)) imageIndices.set(image.id, images.push(image));
    return serializeSentImageBlock({ index: imageIndices.get(image.id)!, name });
  };
  const fileMarker = ({ id, ...file }: DraftFile) => {
    if (!fileIndices.has(id)) {
      const index = files.length + 1;
      files.push({ index, ...file });
      fileIndices.set(id, index);
    }
    return serializeSentFileBlock({ index: fileIndices.get(id)!, name: file.name, size: file.size });
  };

  let resolved = text.replace(
    /([ \t]*)(<attached-(?:image|file)(?=[\s/>])[^>]*>)([ \t]*)/g,
    (match, before: string, tag: string, after: string, offset: number) => {
      const image = parseAttachedImageTag(tag);
      const marker = image ?? parseAttachedFileTag(tag);
      if (marker?.index || !marker?.id) return match;
      const replacement = image
        ? draftImages.find((item) => item.id === marker.id)
        : draftFiles.find((item) => item.id === marker.id);
      if (replacement) {
        const sent = 'data' in replacement ? imageMarker(replacement, replacement.name || marker.name) : fileMarker(replacement);
        return before + sent + after;
      }
      const left = text[offset - 1];
      const right = text[offset + match.length];
      return left && right && !/\s/.test(left) && !/\s/.test(right) ? before || after : '';
    },
  );

  const extra: string[] = [];
  for (const image of draftImages) {
    if (!imageIndices.has(image.id)) extra.push(imageMarker(image));
  }
  for (const file of draftFiles) {
    if (!fileIndices.has(file.id)) extra.push(fileMarker(file));
  }
  if (extra.length) resolved += (resolved && !/\s$/.test(resolved) ? ' ' : '') + extra.join(' ');
  return { text: resolved, images, files };
}

export function summarizeInlineMarkers(text: string): string {
  return text
    .replace(/<(attached-image|attached-file|picked-element)(?=[\s/>])[^>]*>/g, (tag, kind: string) => {
      const attrs = parseTagAttributes(tag);
      if (kind === 'picked-element') return `[${attrs.get('label') || attrs.get('tagName') || 'element'}]`;
      return `[${attrs.get('name') || (kind === ATTACHED_IMAGE_TAG ? 'image' : 'file')}]`;
    })
    .replace(/\[url:\s*([^\]\n]+)\]/g, '$1');
}
