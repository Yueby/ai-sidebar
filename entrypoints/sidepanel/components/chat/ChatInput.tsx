import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { i18n } from '#i18n';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  ArrowUp,
  Square,
  Globe,
  Plus,
  X,
  Bot,
  Brain,
  ChevronDown,
  ChevronUp,
  Check,
  Sliders,
  SquareMousePointer,
  Sparkles,
  Paperclip,
  ImageOff,
} from 'lucide-react';
import type { FollowUpSuggestion } from '@/lib/followUpSuggestions';
import type { QueuedMessage } from '../../store/chatSlice';
import {
  MAX_DRAFT_FILES,
  MAX_DRAFT_IMAGES,
  type DraftFile,
  type DraftImage,
  type Settings,
  type ReasoningLevel,
  type PickedElement,
  type Skill,
  type Session,
} from '@/lib/types';
import {
  TEXT_FILE_ACCEPT,
  isImageFile,
  isSupportedTextFile,
  readTextFileForModel,
  summarizeInlineMarkers,
} from '@/lib/attachments';
import { encodeBlobForModel } from '@/lib/imageFetch';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { reasoningLabel } from '@/lib/reasoningLabels';
import { SLASH_COMMANDS, type SlashCommand } from '@/lib/slashCommands';
import { listSkills } from '@/lib/skillStore';
import { useAppStore } from '../../store';
import type { ContextUsage } from '@/lib/contextTokens';
import { getSelectableReasoningLevels, resolveReasoningLevel } from '@/lib/providers';
import type { SessionApprovalMode } from '@/lib/types';
import { SessionApprovalControl } from './SessionApprovalControl';
import { listCandidateTabs, getActiveTabMeta, type RefTab } from '@/lib/pageContext';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { ContextPanel, type RoleShares } from './ContextPanel';
import { SlashMenu } from './SlashMenu';
import { TabRefBar } from './TabRefBar';
import { InlineBadge } from './extensions/InlineBadge';
import { ComposerAttachmentsContext } from './extensions/BadgeNodeView';
import {
  buildBadgeAttrs,
  buildFileBadgeAttrs,
  buildImageBadgeAttrs,
  buildUrlBadgeAttrs,
  extractEditorState,
  isSingleUrlText,
  prepareDraftContentForEditor,
} from './extensions/editorSerialize';
import { FaviconIcon } from './FaviconIcon';
import { cn } from '@/lib/utils';

interface ChatInputProps {
  onSend: (text: string, targetSessionId?: string, images?: DraftImage[], options?: { preserveDraft?: boolean; files?: DraftFile[] }) => void;
  onStop: () => void;
  isStreaming: boolean;
  /** 本会话草稿附加的本地图片 */
  images?: DraftImage[];
  /** 添加本地图片到草稿 */
  onAddImages?: (imgs: DraftImage[], targetSessionId?: string | null) => void;
  /** 从草稿移除单张本地图片 */
  onRemoveImage?: (id: string) => void;
  files?: DraftFile[];
  onAddFiles?: (files: DraftFile[], targetSessionId?: string | null) => void;
  onRemoveFile?: (id: string) => void;
  onSyncAttachments?: (imageIds: Set<string>, fileIds: Set<string>) => void;
  /** 当前模型是否支持视觉输入 */
  supportsVision?: boolean;
  /** 消息队列(已按当前会话过滤):繁忙期间排队等待发送的消息 */
  queuedMessages?: QueuedMessage[];
  /** 移除某条排队消息(按稳定 id) */
  onRemoveQueuedMessage?: (id: string) => void;
  /** 推荐跟进建议:AI 回复完成后显示在输入框上方 */
  followUpSuggestions?: FollowUpSuggestion[];
  /** 点击跟进建议填入输入框 */
  onSelectFollowUp?: (prompt: string) => void;
  settings: Settings;
  approvalMode?: SessionApprovalMode;
  onSetApprovalMode?: (mode: SessionApprovalMode) => Promise<boolean>;
  sessionId?: string | null;
  onSelectModel: (providerId: string, modelId: string) => void;
  onChangeReasoningLevel: (level: ReasoningLevel) => void;
  /** 被引用的标签页 */
  refTabs: RefTab[];
  /** 用户框选的页面元素 */
  pickedElements: PickedElement[];
  onAddCurrentTab: () => void;
  onAddRefTab: (tab: RefTab) => void;
  onRemoveRefTab: (id: number) => void;
  onStartPickElement: (tabId?: number) => void;
  onRemovePickedElement?: (id: string) => void;
  onOpenSettings: () => void;
  disabled?: boolean;
  placeholder?: string;
  /** 会话草稿输入文本(挂载种子):按会话重挂载(key)读取,之后由编辑器接管 */
  initialInput?: string;
  /** 输入变化上报 → App 写入当前会话 draft.input(防抖落盘) */
  onInputChange?: (text: string) => void;
  /** 上下文占用(组合层 useMemo 派生;缺省不渲染占用环) */
  contextUsage?: ContextUsage | null;
  /** 三角色 token 占比(本地估算,面板占比条用) */
  roleShares?: RoleShares | null;
  /** 上下文压缩进行中 */
  isCompacting?: boolean;
  /** 压缩上下文(可附补充重点) */
  onCompact?: (customInstructions?: string) => void;
  /** 斜杠命令分发:/compact /clear /help;命令文本不进草稿、不走 onSend */
  onCommand?: (name: string, args: string) => void;
  /** 是否启用与上方对话区的负 margin 叠压渐变衔接(默认 true; 审批槽/卡片插入时自动置 false 避让) */
  overlap?: boolean;
}

const REASONING_LABEL_MAP = reasoningLabel;
const EMPTY_DRAFT_IMAGES: DraftImage[] = [];
const EMPTY_DRAFT_FILES: DraftFile[] = [];

function extractClipboardFiles(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) return [];
  const fromItems: File[] = [];
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) fromItems.push(file);
      }
    }
  }
  if (fromItems.length > 0) return fromItems;
  if (dataTransfer.files) {
    return Array.from(dataTransfer.files);
  }
  return [];
}

function isFileDragEvent(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

/**
 * 执行技能命令分发: 首 await 前捕获 sessionId, 检查技能新鲜度, 校验目标会话存活状态后外发 (R06)。
 * 纯分发编排，生产与测试共用。
 */
export async function dispatchSkillCommand(params: {
  skillName: string;
  args: string;
  disabled?: boolean;
  getActiveSessionId: () => string | null;
  getSessions: () => Session[];
  fetchSkills: () => Promise<Skill[]>;
  resetToSkillPrefix: () => void;
  onSend: ChatInputProps['onSend'];
}): Promise<boolean> {
  if (params.disabled) return false;
  // R06: 首 await 前捕获目标会话 ID
  const targetSessionId = params.getActiveSessionId();
  if (!targetSessionId) return false;

  let fresh: Skill | undefined;
  try {
    const list = await params.fetchSkills();
    fresh = list.find(
      (s) => s.name.toLowerCase() === params.skillName.toLowerCase() && s.enabled,
    );
  } catch {
    fresh = undefined;
  }
  if (!fresh) {
    params.resetToSkillPrefix();
    return false;
  }
  // R06: 若在 await 期间目标会话被删除，放弃发送
  if (!params.getSessions().some((s) => s.id === targetSessionId)) {
    return false;
  }

  const body = `<skill_content name="${fresh.name}">\n${fresh.content}\n</skill_content>`;
  // R19: 删除提前 markSkillLoaded 调用，统一由 Agent 转录接纳后的权威生效点标记
  params.onSend(params.args ? `${body}\n\nUser: ${params.args}` : body, targetSessionId, undefined, { preserveDraft: true });
  return true;
}

export function ChatInput({
  onSend,
  onStop,
  isStreaming,
  images = EMPTY_DRAFT_IMAGES,
  onAddImages,
  files = EMPTY_DRAFT_FILES,
  onAddFiles,
  onSyncAttachments,
  supportsVision,
  queuedMessages,
  onRemoveQueuedMessage,
  followUpSuggestions,
  onSelectFollowUp,
  settings,
  approvalMode,
  onSetApprovalMode,
  sessionId,
  onSelectModel,
  onChangeReasoningLevel,
  refTabs,
  pickedElements,
  onAddCurrentTab,
  onAddRefTab,
  onRemoveRefTab,
  onStartPickElement,
  onRemovePickedElement,
  onOpenSettings,
  disabled = false,
  placeholder = i18n.t('composer.placeholder'),
  initialInput = '',
  onInputChange,
  contextUsage,
  roleShares,
  isCompacting,
  onCompact,
  onCommand,
  overlap = true,
}: ChatInputProps) {
  // 提取文本内部 state:由编辑器 onUpdate 驱动(序列化含 <picked-element …/> 块原文),
  // 挂载时用会话草稿 seed(App 以 key=sessionId 重挂载),变化经 onInputChange 写回草稿。
  const [text, setText] = useState(initialInput);
  const [activeTabMeta, setActiveTabMeta] = useState<RefTab | null>(null);
  const [otherCandidateTabs, setOtherCandidateTabs] = useState<RefTab[]>([]);
  // 斜杠命令:输入以 '/' 开头且无空白 → 浮层;Esc 手动关;空格自然进参数模式
  const [slashClosed, setSlashClosed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  /**
   * 已安装且启用的技能:斜杠菜单的 `/skill:<name>` 条目来源。
   * 仅手动唤起的技能(disable-model-invocation)也列出——那个标记只把技能从模型的 catalog 拿掉,
   * 不影响用户自己发起;禁用的技能不列(用户已经关掉它)。
   */
  const [skills, setSkills] = useState<Skill[]>([]);
  /** 队列卡展开/收起(与引用栏多引用折叠态同构,默认收起) */
  const [queueExpanded, setQueueExpanded] = useState(false);
  // 记录上一帧的框选元素列表引用与数量,用于侦测「新框选完成」并在光标处插入徽章节点
  const prevPickedRef = useRef<PickedElement[]>(pickedElements);
  // 草稿恢复只执行一次(编辑器就绪后)
  const restoredRef = useRef(false);
  // 本地附件选择/拖拽/处理状态
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [encodingCount, setEncodingCount] = useState(0);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const imagesRef = useRef<DraftImage[]>(images);
  imagesRef.current = images;
  const filesRef = useRef<DraftFile[]>(files);
  filesRef.current = files;
  const onSyncAttachmentsRef = useRef(onSyncAttachments);
  onSyncAttachmentsRef.current = onSyncAttachments;
  const prevInlineIdsRef = useRef<{ images: Set<string>; files: Set<string> }>({
    images: new Set(),
    files: new Set(),
  });

  const attachmentsContextValue = useMemo(
    () => ({
      imagesById: new Map(images.map((img) => [img.id, img])),
      filesById: new Map(files.map((file) => [file.id, file])),
    }),
    [images, files],
  );

  const slashOpen = Boolean(onCommand) && !slashClosed && /^\/[^\s]*$/.test(text);
  const slashQuery = text.replace(/^\//, '').toLowerCase();
  /** 斜杠命令 = 内建 + 技能(`/skill:<name>`);`skill:` 自成命名空间,与裸名内建命令不冲突,故不做名字比较过滤 */
  const skillCommands: SlashCommand[] = skills
    .map((s) => ({
      name: `skill:${s.name}`,
      description: s.description.length > 160 ? `${s.description.slice(0, 159)}…` : s.description,
    }));
  const allCommands = [...SLASH_COMMANDS, ...skillCommands];
  const filteredCommands: SlashCommand[] = slashOpen
    ? allCommands.filter((c) => c.name.startsWith(slashQuery))
    : [];
  const slashActiveIndex = Math.min(slashIndex, Math.max(0, filteredCommands.length - 1));

  /** 技能列表 = 菜单条目与发送前校验的唯一来源 */
  const refreshSkills = useCallback(async () => {
    try {
      const list = await listSkills();
      setSkills(list.filter((s) => s.enabled));
    } catch {
      setSkills([]);
    }
  }, []);

  useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);
  // 每次打开斜杠菜单都重新读:设置页里刚新增/删除/启用的技能,当前窗口也要立即生效
  useEffect(() => {
    if (slashOpen) void refreshSkills();
  }, [slashOpen, refreshSkills]);

  const reportText = useCallback(
    (value: string) => {
      setText(value);
      // 斜杠命令文本不进草稿:以 '/' 开头的输入只在本地态流转
      if (!value.startsWith('/')) {
        onInputChange?.(value);
      }
    },
    [onInputChange]
  );

  /** 未知技能名的回填:把 `/skill:` 放回输入框并重开菜单(菜单里的名字是刚读出来的) */
  const resetToSkillPrefix = useCallback(() => {
    void refreshSkills();
    setSlashClosed(false);
    setSlashIndex(0);
    editorRef.current?.commands.setContent('/skill:');
    reportText('/skill:');
  }, [refreshSkills, reportText]);

  /**
   * 执行一条技能命令:正文作为一条普通用户消息发出(与普通发送同一条链路,不另建发送路径)。
   * 发送前**重读一遍**:菜单是打开时的快照,期间技能可能已被删除或禁用 ——
   * 那种情况不能把旧正文发出去,按"未知技能"回填菜单让用户重选。
   */
  const runSkillCommand = useCallback(
    async (skill: Skill, args: string) => {
      await dispatchSkillCommand({
        skillName: skill.name,
        args,
        disabled,
        getActiveSessionId: () => useAppStore.getState().activeSessionId,
        getSessions: () => useAppStore.getState().sessions,
        fetchSkills: listSkills,
        resetToSkillPrefix,
        onSend,
      });
    },
    [disabled, onSend, resetToSkillPrefix]
  );

  /** 执行斜杠命令:技能命令走正文注入,其余分发 App;清空编辑器与文本(命令文本不进草稿) */
  const executeCommand = useCallback(
    (name: string, args: string) => {
      const skill = skills.find((s) => `skill:${s.name}` === name);
      if (skill) void runSkillCommand(skill, args);
      else onCommand?.(name, args);
      setSlashClosed(false);
      setSlashIndex(0);
      editorRef.current?.commands.clearContent();
      reportText('');
    },
    [onCommand, reportText, skills, runSkillCommand]
  );

  /**
   * 斜杠命令识别:参数模式(浮层已关)与直接提交共用。命令名允许 `域:名`(技能命令 `/skill:<name>`)。
   * 未知**技能**名不外发(按普通文本发出会变成一条莫名其妙的用户消息)：
   * 把 `/skill:` 填回输入框并重开菜单,列出全部可用技能作为可见提示。其它未知命令照旧按普通文本发送。
   */
  const dispatchSlashCommand = (trimmed: string): boolean => {
    const m = /^\/([a-zA-Z][a-zA-Z0-9-]*(?::[a-zA-Z0-9-]*)?)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!m) return false;
    // 命令名大小写不敏感(菜单过滤已是小写):/SKILL:PDF-TOOLS 也应命中该技能
    const typed = m[1]!.toLowerCase();
    const canonical = allCommands.find((c) => c.name === typed)?.name;
    if (!canonical) {
      if (!typed.startsWith('skill:')) return false;
      resetToSkillPrefix();
      return true;
    }
    executeCommand(canonical, (m[2] ?? '').trim());
    return true;
  };

  const processAttachmentFiles = useCallback(
    async (incomingFiles: File[]) => {
      if (disabled || (!onAddImages && !onAddFiles) || incomingFiles.length === 0) return;
      const targetSessionId = sessionIdRef.current;

      const imageCandidates: File[] = [];
      const textCandidates: File[] = [];
      let unsupportedCount = 0;

      for (const file of incomingFiles) {
        if (isImageFile(file)) imageCandidates.push(file);
        else if (isSupportedTextFile(file)) textCandidates.push(file);
        else unsupportedCount += 1;
      }

      if (unsupportedCount > 0) {
        toast.warning(i18n.t('composer.fileUnsupportedToast'));
      }

      const remainingImages = onAddImages
        ? Math.max(0, MAX_DRAFT_IMAGES - imagesRef.current.length)
        : 0;
      if (imageCandidates.length > 0 && remainingImages <= 0) {
        toast.warning(i18n.t('composer.imageLimitToast', { max: MAX_DRAFT_IMAGES }));
      } else if (imageCandidates.length > remainingImages) {
        toast.warning(i18n.t('composer.imageLimitToast', { max: MAX_DRAFT_IMAGES }));
      }
      const imagesToProcess = imageCandidates.slice(0, remainingImages);

      const remainingFiles = onAddFiles
        ? Math.max(0, MAX_DRAFT_FILES - filesRef.current.length)
        : 0;
      if (textCandidates.length > 0 && remainingFiles <= 0) {
        toast.warning(i18n.t('composer.fileLimitToast', { max: MAX_DRAFT_FILES }));
      } else if (textCandidates.length > remainingFiles) {
        toast.warning(i18n.t('composer.fileLimitToast', { max: MAX_DRAFT_FILES }));
      }
      const filesToProcess = textCandidates.slice(0, remainingFiles);

      const totalCount = imagesToProcess.length + filesToProcess.length;
      if (totalCount === 0) return;

      setEncodingCount((count) => count + totalCount);
      try {
        const [imageResults, fileResults] = await Promise.all([
          Promise.all(
            imagesToProcess.map(async (file) => {
              const encoded = await encodeBlobForModel(file);
              if (!encoded) return null;
              const draftImg: DraftImage = {
                id: crypto.randomUUID(),
                data: encoded.data,
                mimeType: encoded.mimeType,
                ...(file.name ? { name: file.name } : {}),
              };
              return draftImg;
            }),
          ),
          Promise.all(filesToProcess.map((file) => readTextFileForModel(file))),
        ]);

        const addedImages = imageResults.filter((item): item is DraftImage => item !== null);
        if (addedImages.length < imagesToProcess.length) {
          toast.error(i18n.t('composer.imageDecodeFailed'));
        }

        const addedFiles: DraftFile[] = [];
        const failureReasons = new Set<string>();
        for (const res of fileResults) {
          if (res.ok) addedFiles.push(res.file);
          else failureReasons.add(res.reason);
        }
        if (failureReasons.has('too_large')) {
          toast.warning(i18n.t('composer.fileTooLargeToast'));
        }
        if (failureReasons.has('binary')) {
          toast.warning(i18n.t('composer.fileBinaryToast'));
        }
        if (failureReasons.has('unsupported')) {
          toast.warning(i18n.t('composer.fileUnsupportedToast'));
        }
        if (failureReasons.has('read_failed')) {
          toast.error(i18n.t('composer.fileReadFailedToast'));
        }

        if (addedImages.length > 0) {
          onAddImages?.(addedImages, targetSessionId);
        }
        if (addedFiles.length > 0) {
          onAddFiles?.(addedFiles, targetSessionId);
        }

        // 若用户仍停留在发起添加的同一会话，立即在编辑器光标处插入内联徽章节点
        if (
          sessionIdRef.current === targetSessionId &&
          editorRef.current &&
          (addedImages.length > 0 || addedFiles.length > 0)
        ) {
          const fallbackImgLabel = i18n.t('composer.imageAttachmentAlt');
          const nodes: Array<{ type: 'inlineBadge'; attrs: ReturnType<typeof buildImageBadgeAttrs> } | { type: 'text'; text: string }> = [];
          for (const img of addedImages) {
            nodes.push({ type: 'inlineBadge', attrs: buildImageBadgeAttrs(img, fallbackImgLabel) });
            nodes.push({ type: 'text', text: ' ' });
          }
          for (const file of addedFiles) {
            nodes.push({ type: 'inlineBadge', attrs: buildFileBadgeAttrs(file) });
            nodes.push({ type: 'text', text: ' ' });
          }
          editorRef.current.chain().focus().insertContent(nodes).run();
        }
      } finally {
        setEncodingCount((count) => Math.max(0, count - totalCount));
      }
    },
    [disabled, onAddImages, onAddFiles],
  );

  const handleSend = useCallback(() => {
    const liveState = editorRef.current ? extractEditorState(editorRef.current) : null;
    const trimmed = (liveState ? liveState.text : text).trim();
    const filteredImages = liveState ? images.filter((img) => liveState.imageIds.has(img.id)) : images;
    const filteredFiles = liveState ? files.filter((file) => liveState.fileIds.has(file.id)) : files;
    const attachedImages = filteredImages.length > 0 ? filteredImages : undefined;
    const attachedFiles = filteredFiles.length > 0 ? filteredFiles : undefined;
    if ((!trimmed && !attachedImages && !attachedFiles) || disabled || encodingCount > 0) return;
    if (trimmed && dispatchSlashCommand(trimmed)) return;
    onSend(trimmed, undefined, attachedImages, attachedFiles ? { files: attachedFiles } : undefined);
    // 规则 4:发送后草稿清空(先置空追踪集合防 clearContent 触发多余同步)
    prevInlineIdsRef.current = { images: new Set(), files: new Set() };
    editorRef.current?.commands.clearContent();
    reportText('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dispatchSlashCommand 为组件内函数;其依赖的技能列表由 skills 项保证同步重算
  }, [text, images, files, disabled, encodingCount, onSend, reportText, onCommand, onInputChange, skills]);

  // ── 编辑器回调经 ref 间接(useEditor options 只捕获稳定引用,回调取实时值)─────────
  const editorRef = useRef<Editor | null>(null);
  const sendRef = useRef<() => void>(() => {});
  const executeCommandRef = useRef<(name: string, args: string) => void>(() => {});
  const processAttachmentFilesRef = useRef<(files: File[]) => Promise<void>>(async () => {});
  const slashStateRef = useRef<{ open: boolean; commands: SlashCommand[]; activeIndex: number }>({
    open: false,
    commands: [],
    activeIndex: 0,
  });
  sendRef.current = handleSend;
  executeCommandRef.current = executeCommand;
  processAttachmentFilesRef.current = processAttachmentFiles;
  slashStateRef.current = { open: slashOpen, commands: filteredCommands, activeIndex: slashActiveIndex };

  const editor = useEditor({
    extensions: [
      // 最小化 StarterKit:纯文本 + 硬换行语义(关闭全部块级/标记扩展)
      StarterKit.configure({
        heading: false,
        blockquote: false,
        codeBlock: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
        horizontalRule: false,
        bold: false,
        italic: false,
        strike: false,
        code: false,
      }),
      InlineBadge,
    ],
    content: '',
    editable: !disabled,
    editorProps: {
      attributes: {
        class: 'composer-editor',
      },
      handleKeyDown: (_view, event) => {
        // 斜杠命令浮层键盘导航(优先于常规快捷键)
        const s = slashStateRef.current;
        if (s.open && s.commands.length > 0) {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setSlashIndex((i) => (i + 1) % s.commands.length);
            return true;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setSlashIndex((i) => (i - 1 + s.commands.length) % s.commands.length);
            return true;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setSlashClosed(true);
            return true;
          }
          if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            const cmd = s.commands[s.activeIndex];
            if (cmd) executeCommandRef.current(cmd.name, '');
            return true;
          }
          if (event.key === 'Tab') {
            // Tab = 自动补全:填入高亮命令文本(尾随空格进参数模式,浮层自然关闭)
            event.preventDefault();
            const cmd = s.commands[s.activeIndex];
            if (cmd) editorRef.current?.commands.setContent(`/${cmd.name} `);
            return true;
          }
          // 空格:不拦截,自然进参数模式
        }

        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          // Enter / Ctrl+Enter / Cmd+Enter → 发送;Shift+Enter 换行(默认 hardBreak);
          // isComposing 守卫:中文 IME 选字确认的 Enter 不发送(旧 textarea isComposingRef 守卫的迁移等价物)
          event.preventDefault();
          sendRef.current();
          return true;
        }
        return false;
      },
      handlePaste: (view, event) => {
        const pastedFiles = extractClipboardFiles(event.clipboardData);
        if (pastedFiles.length > 0) {
          event.preventDefault();
          void processAttachmentFilesRef.current(pastedFiles);
          return true;
        }
        const clipboardText = event.clipboardData?.getData('text/plain');
        if (!clipboardText) return false;
        // 单一 URL 粘贴 → url 徽章(多行/含空格走普通文本);
        // serialized = [url: label] 随 onUpdate 进草稿,模型侧自描述,不进 refs.elements
        if (isSingleUrlText(clipboardText)) {
          const badgeNode = view.state.schema.nodes.inlineBadge?.create(buildUrlBadgeAttrs(clipboardText.trim()));
          if (!badgeNode) return false;
          view.dispatch(view.state.tr.replaceSelectionWith(badgeNode));
          view.dispatch(view.state.tr.insertText(' '));
          return true;
        }
        // 其余粘贴:纯文本 insertText(屏蔽富文本/HTML)
        view.dispatch(view.state.tr.insertText(clipboardText));
        return true;
      },
    },
    onUpdate: ({ editor: ed }) => {
      // 序列化文本含内联徽章块原文 → reportText 同步 state + 草稿链
      const extracted = extractEditorState(ed);
      reportText(extracted.text);
      if (restoredRef.current) {
        const prev = prevInlineIdsRef.current;
        const removedImage = Array.from(prev.images).some((id) => !extracted.imageIds.has(id));
        const removedFile = Array.from(prev.files).some((id) => !extracted.fileIds.has(id));
        prevInlineIdsRef.current = {
          images: new Set(extracted.imageIds),
          files: new Set(extracted.fileIds),
        };
        if (removedImage || removedFile) {
          onSyncAttachmentsRef.current?.(extracted.imageIds, extracted.fileIds);
        }
      }
    },
    // 中文 IME:ProseMirror 原生处理 composition,无需任何自定义代码
  });

  editorRef.current = editor;

  // 侦测框选完成:新元素在光标处插入徽章节点 + 尾随空格(替代旧文本标记插入;
  // onUpdate 自动把 serialized(自闭合块)同步进 text/草稿,协议不变)
  useEffect(() => {
    const prev = prevPickedRef.current;
    prevPickedRef.current = pickedElements;

    if (!editor || pickedElements.length <= prev.length) return;
    const addedCount = pickedElements.length - prev.length;
    const newlyAdded = pickedElements.slice(-addedCount);
    for (const element of newlyAdded) {
      editor.chain().focus().insertContent([
        { type: 'inlineBadge', attrs: buildBadgeAttrs(element) },
        { type: 'text', text: ' ' },
      ]).run();
    }
  }, [pickedElements, editor]);

  // 草稿恢复: prepareDraftContentForEditor 统一还原四类内联徽章节点并补齐草稿中尚未内联的附件;
  // key=sessionId 重挂载保证会话切换重建。
  useEffect(() => {
    if (!editor || restoredRef.current) return;
    const prepared = prepareDraftContentForEditor(initialInput, images, files);
    if (prepared) {
      editor.commands.setContent(prepared);
    }
    const restored = extractEditorState(editor);
    prevInlineIdsRef.current = {
      images: new Set(restored.imageIds),
      files: new Set(restored.fileIds),
    };
    restoredRef.current = true;
    if (restored.text !== text) {
      reportText(restored.text);
    }
    if (initialInput || images.length > 0 || files.length > 0) {
      editor.commands.focus('end');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅挂载时执行(key 重挂载)
  }, [editor]);

  // disabled(未配置模型/压缩中)→ 编辑器只读
  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [disabled, editor]);

  // Load candidate tabs when dropdown menu opens
  const handleDropdownOpenChange = useCallback(async (open: boolean) => {
    if (!open) return;
    try {
      const [activeMeta, allCandidates] = await Promise.all([
        getActiveTabMeta().catch(() => null),
        listCandidateTabs().catch(() => []),
      ]);
      setActiveTabMeta(activeMeta);

      const seen = new Set<number>();
      if (activeMeta) seen.add(activeMeta.id);

      const others = allCandidates.filter((t) => {
        if (seen.has(t.id)) return false;
        seen.add(t.id);
        return true;
      });
      setOtherCandidateTabs(others);
    } catch {
      setActiveTabMeta(null);
      setOtherCandidateTabs([]);
    }
  }, []);

  const handleStop = (e: React.MouseEvent) => {
    e.preventDefault();
    onStop();
  };

  // Find active provider and model info
  const activeProvider = settings.providers.find((p) => p.id === settings.activeProviderId);
  const activeModel = activeProvider?.models.find((m) => m.id === settings.activeModelId);
  const modelDisplayName = activeModel?.displayName || activeModel?.id || i18n.t('composer.modelNotSelected');
  const supportsReasoning = activeModel?.reasoning === true;
  // 所有包含可用模型的提供商列表（用于模型切换下拉分组）
  const providersWithModels = settings.providers.filter((p) => p.models.length > 0);

  // Resolve dynamic selectable reasoning levels for this model (respects canDisableReasoning)
  const selectableLevels: ReasoningLevel[] = activeModel ? getSelectableReasoningLevels(activeModel) : [];
  const effectiveReasoningLevel = activeModel
    ? resolveReasoningLevel(activeModel, settings.reasoningLevel)
    : 'off';
  const currentReasoningShort =
    REASONING_LABEL_MAP(effectiveReasoningLevel).short;
  const currentReasoningFull =
    REASONING_LABEL_MAP(effectiveReasoningLevel).full;

  // Dropdown menu content for the unified [+] add menu
  const renderAddTabMenuContent = (align: 'start' | 'end' = 'start') => (
    <DropdownMenuContent align={align} className="w-64 max-h-72 overflow-y-auto">
      {/* 1. Pick Element Shortcut */}
      <DropdownMenuItem
        onClick={() => onStartPickElement()}
        className="flex items-center gap-2 text-xs py-1.5"
      >
        <SquareMousePointer className="size-3.5 shrink-0 text-foreground" />
        <span className="font-medium text-foreground">{i18n.t('composer.pickElement')}</span>
      </DropdownMenuItem>

      {/* 1b. Clear picked elements(全清一行入口;仅在有元素时出现) */}
      {pickedElements.length > 0 && onRemovePickedElement && (
        <DropdownMenuItem
          onClick={() => {
            for (const p of pickedElements) onRemovePickedElement(p.id);
          }}
          className="flex items-center gap-2 text-xs py-1.5 text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5 shrink-0" />
          <span>{i18n.t('composer.clearPicked', { count: pickedElements.length })}</span>
        </DropdownMenuItem>
      )}

      <DropdownMenuSeparator />

      {/* 2. Open Tabs List */}
      <DropdownMenuGroup>
      <DropdownMenuLabel className="text-[11px] text-muted-foreground font-normal">
        {i18n.t('composer.openTabs')}
      </DropdownMenuLabel>
      </DropdownMenuGroup>

      {/* Current Active Tab */}
      {activeTabMeta && (
        (() => {
          const isCurrentAdded = refTabs.some((r) => r.id === activeTabMeta.id);
          return (
            <DropdownMenuItem
              onClick={() => !isCurrentAdded && onAddCurrentTab()}
              disabled={isCurrentAdded}
              className="flex items-start justify-between gap-2 text-xs py-1.5"
            >
              <div className="flex items-start gap-2 min-w-0 pr-1 text-left flex-1">
                <FaviconIcon
                  url={activeTabMeta.url}
                  tabId={activeTabMeta.id}
                  className="size-3.5 mt-0.5"
                />
                <div className="flex flex-col min-w-0 flex-1">
                  <div className="flex items-center gap-1 min-w-0">
                    <span className="font-medium text-foreground truncate">
                      {activeTabMeta.title || activeTabMeta.url}
                    </span>
                    <span className="shrink-0 rounded bg-secondary px-1 text-[9px] leading-[14px] text-secondary-foreground font-normal">
                      当前
                    </span>
                  </div>
                  <span className="truncate text-[10px] text-muted-foreground font-mono">
                    {activeTabMeta.url}
                  </span>
                </div>
              </div>
              {isCurrentAdded && <Check className="size-3.5 text-muted-foreground shrink-0 mt-0.5" />}
            </DropdownMenuItem>
          );
        })()
      )}

      {/* Other Candidate Tabs */}
      {otherCandidateTabs.map((tab) => {
        const isAdded = refTabs.some((r) => r.id === tab.id);
        return (
          <DropdownMenuItem
            key={tab.id}
            onClick={() => !isAdded && onAddRefTab(tab)}
            disabled={isAdded}
            className="flex items-start justify-between gap-2 text-xs py-1.5"
          >
            <div className="flex items-start gap-2 min-w-0 pr-1 text-left flex-1">
              <FaviconIcon
                url={tab.url}
                tabId={tab.id}
                className="size-3.5 mt-0.5"
              />
              <div className="flex flex-col min-w-0 flex-1">
                <span className="truncate max-w-[190px] font-normal text-foreground">
                  {tab.title || tab.url}
                </span>
                <span className="truncate max-w-[190px] text-[10px] text-muted-foreground font-mono">
                  {tab.url}
                </span>
              </div>
            </div>
            {isAdded && <Check className="size-3.5 text-muted-foreground shrink-0 mt-0.5" />}
          </DropdownMenuItem>
        );
      })}

      {!activeTabMeta && otherCandidateTabs.length === 0 && (
        <div className="px-2 py-2 text-xs text-muted-foreground italic">
          {i18n.t('composer.noTabs')}
        </div>
      )}
    </DropdownMenuContent>
  );

  const hasRefTabs = Boolean(refTabs && refTabs.length > 0);
  const hasQueued = Boolean(queuedMessages && queuedMessages.length > 0);
  const hasImages = images.length > 0;
  const hasFiles = files.length > 0;
  const canAttach = Boolean(onAddImages || onAddFiles);
  const canSend = (text.trim().length > 0 || hasImages || hasFiles) && !disabled && encodingCount === 0;
  const showNonVisionNotice = hasImages && supportsVision === false;

  const handleComposerPaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented) return;
      const pastedFiles = extractClipboardFiles(event.clipboardData);
      if (pastedFiles.length > 0) {
        event.preventDefault();
        void processAttachmentFiles(pastedFiles);
      }
    },
    [processAttachmentFiles],
  );

  const handleDragEnter = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled || !canAttach || !isFileDragEvent(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsDraggingFiles(true);
    },
    [disabled, canAttach],
  );

  const handleDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled || !canAttach || !isFileDragEvent(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    [disabled, canAttach],
  );

  const handleDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (dragDepthRef.current === 0) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
      if (disabled || !canAttach) return;
      const droppedFiles = Array.from(event.dataTransfer.files);
      if (droppedFiles.length > 0) {
        event.preventDefault();
        void processAttachmentFiles(droppedFiles);
      }
    },
    [disabled, canAttach, processAttachmentFiles],
  );

  return (
    <div
      className={cn(
        'relative z-10 shrink-0 px-2.5 pb-2.5 transition-[margin,padding] duration-150 ease-out',
        overlap
          ? '-mt-9 pt-9 pointer-events-none before:absolute before:inset-0 before:right-3.5 before:-z-10 before:bg-gradient-to-b before:from-transparent before:via-background/80 before:via-20% before:to-background before:pointer-events-none'
          : 'pt-2.5 bg-background',
      )}
    >
      {/* 推荐跟进建议 (空闲时展示, 位于 composer 最顶端, 纯文本轻量无背景无边框) */}
      {!isStreaming && followUpSuggestions && followUpSuggestions.length > 0 && (
        <div className="pointer-events-auto mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 px-1 py-0.5 animate-in fade-in-0 duration-150 motion-reduce:animate-none">
          <Sparkles className="size-3 text-muted-foreground shrink-0" />
          <TooltipProvider delay={200}>
            {followUpSuggestions.map((item, idx) => (
              <Tooltip key={idx}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={() => onSelectFollowUp?.(item.prompt)}
                      className="bg-transparent border-0 p-0 text-xs text-muted-foreground hover:text-foreground hover:underline underline-offset-2 transition-colors text-left select-none max-w-[240px] truncate"
                    />
                  }
                >
                  <span className="truncate max-w-[240px]">{item.title}</span>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {item.prompt}
                </TooltipContent>
              </Tooltip>
            ))}
          </TooltipProvider>
        </div>
      )}

      {/* 队列提示条: 位于引用栏上方, 严格复刻 TabRefBar 列表形态, 底部被引用栏(或输入框)向上负 margin 压住层叠 */}
      {queuedMessages && queuedMessages.length > 0 && (
        <TooltipProvider delay={200}>
          <div className="pointer-events-auto relative z-0 w-full select-none rounded-t-lg border border-b-0 border-border/70 bg-muted/40 text-xs text-foreground animate-in fade-in-0 duration-150 motion-reduce:animate-none">
            {/* 头部摘要行 (点击展开/收起, 与 TabRefBar 多引用折叠态同构) */}
            <div
              onClick={() => setQueueExpanded((prev) => !prev)}
              className={`flex items-center justify-between gap-2 px-2.5 pt-1.5 hover:bg-muted/60 transition-colors cursor-pointer ${
                queueExpanded ? 'pb-1.5' : 'pb-3'
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                <span className="size-1.5 rounded-full bg-primary animate-pulse shrink-0" />
                <span className="text-[11px] text-foreground font-medium shrink-0">
                  {i18n.t('composer.queuedCount', { count: queuedMessages.length })}
                </span>
                <span className="text-[10px] text-muted-foreground truncate">
                  · {i18n.t('composer.queuedHint')}
                </span>
              </div>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setQueueExpanded((prev) => !prev);
                      }}
                      className="text-muted-foreground hover:text-foreground p-0.5 rounded transition-colors shrink-0"
                      aria-label={i18n.t(queueExpanded ? 'composer.collapseQueue' : 'composer.expandQueue')}
                    >
                      {queueExpanded ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
                    </button>
                  }
                />
                <TooltipContent side="top">
                  {i18n.t(queueExpanded ? 'composer.collapseQueue' : 'composer.expandQueue')}
                </TooltipContent>
              </Tooltip>
            </div>

            {/* 展开列表:grid-rows 技巧实现高度双向平滑动画(与 TabRefBar 展开列表同构) */}
            <div
              className={cn(
                'grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none',
                queueExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
              )}
            >
              <div className="overflow-hidden">
                <div className="px-1.5 pb-3 pt-0.5 space-y-0.5 max-h-40 overflow-y-auto border-t border-border/30">
              {queuedMessages.map((queued) => {
                const displaySummary = summarizeInlineMarkers(queued.text) || queued.text;
                return (
                <div
                  key={queued.id}
                  className="group/item flex items-center justify-between gap-2 px-2 py-1 rounded-md hover:bg-background/80 transition-colors text-[11px]"
                >
                  <span
                    className="truncate min-w-0 flex-1 font-normal text-foreground cursor-default"
                    title={displaySummary}
                  >
                    {displaySummary}
                  </span>

                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveQueuedMessage?.(queued.id);
                          }}
                          className="opacity-60 group-hover/item:opacity-100 text-muted-foreground hover:text-foreground p-0.5 hover:bg-muted rounded transition-colors shrink-0"
                          aria-label={i18n.t('composer.queuedRemove')}
                        >
                          <X className="size-3" />
                        </button>
                      }
                    />
                    <TooltipContent side="top">
                      {i18n.t('composer.queuedRemove')}
                    </TooltipContent>
                  </Tooltip>
                </div>
                );
              })}
                </div>
              </div>
            </div>
          </div>
        </TooltipProvider>
      )}

      {/* 标签页引用区 (独立小控件, 紧贴位于输入框卡片上方; 当队列存在时上移 -mt-2 压住队列条底部, 自身底部被输入框压住) */}
      {hasRefTabs && (
        <div
          className={cn(
            'pointer-events-auto relative z-10',
            hasQueued && '-mt-2',
          )}
        >
          <TabRefBar refTabs={refTabs} onRemoveRefTab={onRemoveRefTab} />
        </div>
      )}

      {/* Input container (TipTap 编辑器 + 底部工具栏, 向上 -mt-2 压住引用区或队列条底部) */}
      <div
        onPaste={handleComposerPaste}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          'pointer-events-auto relative z-20 flex flex-col rounded-xl border border-border/60 bg-card shadow-xs transition-[box-shadow,border-color] duration-200 ease-out focus-within:ring-1 focus-within:ring-ring',
          (hasRefTabs || hasQueued) && '-mt-2',
          isDraggingFiles && 'border-foreground/40 ring-1 ring-ring',
        )}
      >
        {/* 拖拽附件覆盖层 */}
        {isDraggingFiles && (
          <div
            className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed border-foreground/30 bg-card/95 backdrop-blur-[2px] text-xs font-medium text-foreground animate-in fade-in-0 duration-100 motion-reduce:animate-none"
            aria-hidden="true"
          >
            <Paperclip className="size-4 text-muted-foreground shrink-0" />
            <span>{i18n.t('composer.attachmentDropHint')}</span>
          </div>
        )}

        {/* 隐藏的本地图片/文本文件选择器 */}
        {canAttach && (
          <input
            ref={attachmentInputRef}
            type="file"
            accept={TEXT_FILE_ACCEPT}
            multiple
            className="hidden"
            onChange={(e) => {
              const selected = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = '';
              if (selected.length > 0) {
                void processAttachmentFiles(selected);
              }
            }}
          />
        )}

        {/* 斜杠命令浮层:输入框上方 */}
        {slashOpen && onCommand && (
          <SlashMenu
            commands={filteredCommands}
            activeIndex={slashActiveIndex}
            onSelect={(i) => {
              const cmd = filteredCommands[i];
              if (cmd) executeCommand(cmd.name, '');
            }}
            onHover={setSlashIndex}
          />
        )}

        {/* 轻量单行状态条:仅处理中或非视觉模型附加图片时展示(附件本身已内联在正文中) */}
        {(encodingCount > 0 || showNonVisionNotice) && (
          <div className="px-2.5 pt-2 pb-0.5 flex flex-col gap-1">
            {encodingCount > 0 && (
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground select-none">
                <Spinner className="size-3 text-muted-foreground shrink-0" />
                <span className="truncate">{i18n.t('composer.attachmentProcessing')}</span>
              </div>
            )}

            {showNonVisionNotice && (
              <TooltipProvider delay={200}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <div className="flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/50 px-2 py-1 text-[11px] leading-snug text-muted-foreground select-none min-w-0" />
                    }
                  >
                    <ImageOff className="size-3 shrink-0" />
                    <span className="truncate">{i18n.t('composer.imageUnsupportedModel')}</span>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {i18n.t('composer.imageUnsupportedModel')}
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
          </div>
        )}

        {/* TipTap 编辑器:inline 徽章原子节点(Backspace/删除由 PM 原生处理);
            空文档占位用覆盖层(text 状态驱动,无额外依赖) */}
        <div className="relative w-full">
          {!text && (editor?.isEmpty ?? true) && (
            <div className="pointer-events-none absolute left-3 top-2.5 max-w-[calc(100%-24px)] truncate text-sm text-muted-foreground">
              {disabled ? i18n.t('composer.disabledPlaceholder') : placeholder}
            </div>
          )}
          <ComposerAttachmentsContext.Provider value={attachmentsContextValue}>
            <EditorContent editor={editor} />
          </ComposerAttachmentsContext.Provider>
        </div>

        {/* Toolbar row inside composer */}
        <TooltipProvider delay={200}>
        <div className="flex items-center justify-between px-2 pb-2 pt-0.5 gap-1">
          {/* Left: [+] Add menu (Far left), Attach image, Model Switcher, Reasoning Level, Context Ring */}
          <div className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto">
            {/* 1. Permanent Unified Add [+] Menu on far left */}
            <DropdownMenu onOpenChange={handleDropdownOpenChange}>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-1.5 text-[11px] gap-0.5 text-muted-foreground hover:text-foreground shrink-0 font-normal"
                          aria-label={i18n.t('composer.addRefTitle')}
                        />
                      }
                    />
                  }
                >
                  <Plus className="size-3.5 shrink-0" />
                  <ChevronDown className="size-2.5 shrink-0 opacity-50" />
                </TooltipTrigger>
                <TooltipContent side="top">
                  {i18n.t('composer.addRefTitle')}
                </TooltipContent>
              </Tooltip>
              {renderAddTabMenuContent('start')}
            </DropdownMenu>

            {/* 1b. Attach local image or text/code file picker button */}
            {canAttach && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={disabled}
                      onClick={() => {
                        if (images.length >= MAX_DRAFT_IMAGES && files.length >= MAX_DRAFT_FILES) {
                          toast.warning(i18n.t('composer.fileLimitToast', { max: MAX_DRAFT_FILES }));
                          return;
                        }
                        attachmentInputRef.current?.click();
                      }}
                      className="size-6 text-muted-foreground hover:text-foreground shrink-0"
                      aria-label={i18n.t('composer.addAttachment')}
                    />
                  }
                >
                  <Paperclip className="size-3.5 shrink-0" />
                </TooltipTrigger>
                <TooltipContent side="top">
                  {i18n.t('composer.addAttachmentTooltip', { max: MAX_DRAFT_IMAGES })}
                </TooltipContent>
              </Tooltip>
            )}

            {/* 2. Model Switcher Dropdown */}
            {activeProvider && activeModel ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-1.5 text-[11px] gap-1 text-muted-foreground hover:text-foreground max-w-[120px] justify-start font-normal shrink-0"
                    />
                  }
                >
                  <Bot className="size-3.5 shrink-0" />
                  <span className="truncate">{modelDisplayName}</span>
                  <ChevronDown className="size-3 shrink-0 opacity-50" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-64 max-h-80 overflow-y-auto">
                  {providersWithModels.length === 0 ? (
                    <div className="px-2 py-2 text-xs text-muted-foreground italic">
                      {i18n.t('composer.noModel')}
                    </div>
                  ) : (
                    providersWithModels.map((p, idx) => (
                      <React.Fragment key={p.id}>
                        {idx > 0 && <DropdownMenuSeparator />}
                        <DropdownMenuGroup>
                          <DropdownMenuLabel className="text-xs text-muted-foreground font-normal">
                            {p.name || i18n.t('composer.unnamedProvider')}
                          </DropdownMenuLabel>
                          {p.models.map((m) => {
                            const isSelected =
                              p.id === settings.activeProviderId && m.id === settings.activeModelId;
                            return (
                              <DropdownMenuItem
                                key={m.id}
                                onClick={() => onSelectModel(p.id, m.id)}
                                className="flex items-center justify-between text-xs"
                              >
                                <div className="flex flex-col min-w-0 pr-2">
                                  <span className="truncate">{m.displayName || m.id}</span>
                                  {m.displayName && (
                                    <span className="truncate text-[10px] text-muted-foreground font-mono">
                                      {m.id}
                                    </span>
                                  )}
                                </div>
                                {isSelected && <Check className="size-3.5 shrink-0" />}
                              </DropdownMenuItem>
                            );
                          })}
                        </DropdownMenuGroup>
                      </React.Fragment>
                    ))
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={onOpenSettings}
                    className="text-xs gap-2"
                  >
                    <Sliders className="size-3.5" />
                    <span>{i18n.t('composer.manageProviders')}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onOpenSettings}
                className="h-6 px-1.5 text-[11px] gap-1 text-muted-foreground hover:text-foreground shrink-0"
              >
                <Bot className="size-3.5" />
                <span>{i18n.t('composer.configureModel')}</span>
              </Button>
            )}

            {/* 3. Reasoning Level Control (Only if model supports reasoning) */}
            {supportsReasoning && (
              selectableLevels.length <= 1 ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span
                        className="h-6 px-1.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground select-none shrink-0"
                        aria-label={i18n.t('composer.reasoningFixedTitle', { level: currentReasoningFull })}
                      />
                    }
                  >
                    <Brain className="size-3.5 shrink-0" />
                    <span>{currentReasoningShort}</span>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {i18n.t('composer.reasoningFixedTitle', { level: currentReasoningFull })}
                  </TooltipContent>
                </Tooltip>
              ) : (
                <DropdownMenu>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <DropdownMenuTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-6 px-1.5 text-[11px] gap-1 text-muted-foreground hover:text-foreground shrink-0 font-normal"
                              aria-label={i18n.t('composer.reasoningTitle', { level: currentReasoningShort })}
                            />
                          }
                        />
                      }
                    >
                      <Brain className="size-3.5 shrink-0" />
                      <span>{currentReasoningShort}</span>
                      <ChevronDown className="size-3 shrink-0 opacity-50" />
                    </TooltipTrigger>
                    <TooltipContent side="top">
                      {i18n.t('composer.reasoningTitle', { level: currentReasoningShort })}
                    </TooltipContent>
                  </Tooltip>
                  <DropdownMenuContent align="start" className="w-36">
                    <DropdownMenuGroup>
                      <DropdownMenuLabel className="text-xs text-muted-foreground font-normal">
                        {i18n.t('composer.thinkingDepth')}
                      </DropdownMenuLabel>
                    </DropdownMenuGroup>

                    {selectableLevels.map((lvl) => {
                      const isSelected = effectiveReasoningLevel === lvl;
                      const label =
                        lvl === 'off'
                          ? i18n.t('composer.thinkingOff')
                          : REASONING_LABEL_MAP(lvl).full;
                      return (
                        <DropdownMenuItem
                          key={lvl}
                          onClick={() => onChangeReasoningLevel(lvl)}
                          className="flex items-center justify-between text-xs"
                        >
                          <span>{label}</span>
                          {isSelected && <Check className="size-3.5 shrink-0" />}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              )
            )}

            {/* 4. Approval Mode Control (全局两档权限审批模式) */}
            <SessionApprovalControl
              mode={approvalMode ?? 'ask'}
              onSetMode={onSetApprovalMode ?? (() => Promise.resolve(false))}
              disabled={disabled}
            />

            {/* 5. Context Ring & Panel */}
            {contextUsage && (
              <ContextPanel
                usage={contextUsage}
                roleShares={roleShares}
                isStreaming={isStreaming}
                isCompacting={isCompacting}
                modelName={modelDisplayName}
                onCompact={onCompact}
              />
            )}
          </div>

          {/* Right: Send / Stop button */}
          <div className="flex items-center gap-1 shrink-0">
            {isStreaming && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon"
                      variant="destructive"
                      onClick={handleStop}
                      className="size-6"
                    >
                      <Square className="size-3 fill-current" />
                      <span className="sr-only">{i18n.t('composer.stopSr')}</span>
                    </Button>
                  }
                />
                <TooltipContent side="top">
                  {i18n.t('composer.stopHint')}
                </TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    disabled={!canSend}
                    onClick={handleSend}
                    className="size-6"
                  >
                    <ArrowUp className="size-3.5" />
                    <span className="sr-only">{i18n.t('composer.sendSr')}</span>
                  </Button>
                }
              />
              <TooltipContent side="top">
                {isStreaming ? i18n.t('composer.steerSendHint') : i18n.t('composer.sendHint')}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
        </TooltipProvider>
      </div>
    </div>
  );
}
