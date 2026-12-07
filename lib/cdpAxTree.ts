import { renderA11yTree, type A11yNode } from './a11yTree';

export interface CdpFrameTreeNode {
  frame: { id: string; url: string; name?: string };
  childFrames?: CdpFrameTreeNode[];
}

export interface CdpAxValue {
  value?: unknown;
}

export interface CdpAxProperty {
  name: string;
  value: CdpAxValue;
}

export interface CdpRawAxNode {
  nodeId: string;
  parentId?: string;
  childIds?: string[];
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
  description?: CdpAxValue;
  value?: CdpAxValue;
  properties?: CdpAxProperty[];
}

interface CrossOriginFrame {
  frameId: string;
  url: string;
  name?: string;
}

export interface CrossOriginFrameTree extends CrossOriginFrame {
  nodes: A11yNode[];
  error?: string;
}

export function extractCrossOriginFrames(frameTree: CdpFrameTreeNode, maxFrames = 8): CrossOriginFrame[] {
  const mainOrigin = URL.canParse(frameTree.frame.url) ? new URL(frameTree.frame.url).origin : undefined;
  const frames: CrossOriginFrame[] = [];
  const visit = (nodes: readonly CdpFrameTreeNode[]): void => {
    for (const { frame, childFrames } of nodes) {
      if (frames.length >= maxFrames) return;
      const url = URL.canParse(frame.url) ? new URL(frame.url) : undefined;
      if (url && (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== mainOrigin) {
        frames.push({ frameId: frame.id, url: frame.url, name: frame.name });
      }
      if (childFrames) visit(childFrames);
    }
  };
  visit(frameTree.childFrames ?? []);
  return frames;
}

const NOISE_ROLES = new Set(['rootwebarea', 'inlinetextbox', 'linebreak']);
const STATE_NAMES = ['disabled', 'checked', 'expanded', 'selected', 'pressed', 'required', 'readonly', 'focused'];
const PASSWORD_METADATA = ['type', 'inputtype', 'roledescription', 'description'];
const PASSWORD_PATTERN = /\bpassword\b/i;

function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (typeof value === 'number') return String(value);
  return undefined;
}

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

export function cdpAxNodesToA11yNodes(rawNodes: readonly CdpRawAxNode[]): A11yNode[] {
  const byId = new Map(rawNodes.map((node) => [node.nodeId, node]));
  const childIds = new Map(rawNodes.map((node) => [node.nodeId, new Set(node.childIds)]));
  const parented = new Set(rawNodes.flatMap((node) => node.childIds ?? []));
  for (const node of rawNodes) {
    if (!node.parentId || parented.has(node.nodeId)) continue;
    const siblings = childIds.get(node.parentId);
    if (siblings) {
      siblings.add(node.nodeId);
      parented.add(node.nodeId);
    }
  }

  const nodes: A11yNode[] = [];
  const seen = new Set<string>();
  const pending = rawNodes.filter((node) => !parented.has(node.nodeId)).reverse().map((node) => ({
    id: node.nodeId,
    depth: 0,
    parentName: undefined as string | undefined,
  }));
  while (pending.length > 0) {
    const { id, depth, parentName } = pending.pop()!;
    const raw = byId.get(id);
    if (!raw || seen.has(id)) continue;
    seen.add(id);

    const role = asText(raw.role?.value)?.toLowerCase() ?? 'generic';
    const name = asText(raw.name?.value);
    const value = asText(raw.value?.value);
    const properties = new Map(raw.properties?.map((prop) => [prop.name.toLowerCase(), prop.value.value]));
    const password = role.includes('password') || isTrue(properties.get('protected')) ||
      isTrue(properties.get('password')) || PASSWORD_PATTERN.test(asText(raw.description?.value) ?? '') ||
      PASSWORD_METADATA.some((key) => PASSWORD_PATTERN.test(asText(properties.get(key)) ?? ''));
    // Chromium can expose a mask without a password property.
    const protectedValue = password || (value !== undefined && /^\u2022+$/.test(value));
    let emitted: A11yNode | undefined;
    if (!raw.ignored && !NOISE_ROLES.has(role)) {
      if (role === 'statictext') {
        if (name?.trim() && name !== parentName) emitted = { depth, role: 'text', text: name };
      } else {
        const states = STATE_NAMES.flatMap((state) => {
          const prop = properties.get(state);
          if (isTrue(prop)) return [state];
          return prop === 'mixed' ? [`${state}=mixed`] : [];
        });
        const level = asText(properties.get('level'));
        if (level && /^[1-9]\d*$/.test(level)) states.push(`level=${level}`);
        emitted = {
          depth,
          role: password && role.includes('password') ? 'textbox' : role,
          name: protectedValue && value && name?.includes(value) ? undefined : name,
          value: protectedValue ? undefined : value,
          states: states.length ? states : undefined,
          href: asText(properties.get('url')),
        };
      }
    }
    if (emitted) nodes.push(emitted);
    // Editable internals of a protected control must not surface as child text.
    if (protectedValue) continue;
    const children = Array.from(childIds.get(id) ?? []);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      pending.push({ id: children[i]!, depth: emitted ? depth + 1 : depth, parentName: emitted ? name : parentName });
    }
  }
  return nodes;
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function renderCrossOriginFrameTrees(
  frames: readonly CrossOriginFrameTree[],
  options: { maxLinesPerFrame?: number; maxDepth?: number } = {},
): string {
  return frames.map((frame) => {
    const name = frame.name ? ` name="${escapeAttribute(frame.name)}"` : '';
    const body = frame.error || renderA11yTree(frame.nodes, {
      maxLines: options.maxLinesPerFrame,
      maxDepth: options.maxDepth,
    }) || 'No accessibility nodes were returned for this frame.';
    return `<cross-origin-frame url="${escapeAttribute(frame.url)}"${name}>\n${body}\n</cross-origin-frame>`;
  }).join('\n');
}
