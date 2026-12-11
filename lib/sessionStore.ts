import { openDB, type IDBPDatabase } from 'idb';
import type { Session } from './types';
import { sanitizeSessions } from './storage';
import { sessionToJsonl, jsonlToSession } from './sessionRecord';

/**
 * 会话持久化:**JSONL 记录**为唯一执行格式。
 *
 * 开发阶段决策:不做任何旧版兼容——不设旧格式迁移链,全新安装即 v2 格式。
 * 唯一存储 = IndexedDB 库 'ai-sidebar-sessions' 的 'sessions' store(JSONL 文本行)。
 *
 * 消费方面对 Session 对象; JSONL 序列化/解析封装在本层内部(lib/sessionRecord.ts)。
 * 所有写入共用 FIFO,模式发布与删除/恢复屏障均在同一写序内完成。
 */

const DB_NAME = 'ai-sidebar-sessions';
const DB_VERSION = 1;
const SESSION_STORE = 'sessions'; // JSONL 文本行

/** 行:JSONL 文本 + 冗余 updatedAt(排序用,免解析) */
interface SessionRecordRow {
  id: string;
  jsonl: string;
  updatedAt: number;
}

/** 模块级惰性单例 */
let dbPromise: Promise<IDBPDatabase> | null = null;

function getDB(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        db.createObjectStore(SESSION_STORE, { keyPath: 'id' });
      },
    });
  }
  return dbPromise;
}

// ── JSONL 行 ↔ Session(封装在本层,消费方零感知)────────────────────────

function toRow(session: Session): SessionRecordRow {
  return {
    id: session.id,
    jsonl: sessionToJsonl(session),
    updatedAt: session.updatedAt,
  };
}

function fromRow(row: SessionRecordRow): Session {
  const parsed = jsonlToSession(row.jsonl);
  return {
    id: parsed.id,
    title: parsed.title,
    customTitle: parsed.customTitle,
    messages: parsed.messages,
    createdAt: parsed.createdAt,
    updatedAt: row.updatedAt,
    compaction: parsed.compaction,
    draft: parsed.draft,
  };
}

// ── 写 FIFO 与会话生命周期屏障 ─────────────────────────────────────────

let writeTail: Promise<void> = Promise.resolve();
let storageEpoch = 0;
let pendingReplacements = 0;
const sessionRevisions = new Map<string, number>();
const deletedIds = new Set<string>();
const knownIds = new Set<string>();

function enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
  const operation = writeTail.then(write);
  // 调用者仍收到原始失败,但失败绝不毒化后续写入。
  writeTail = operation.then(() => {}, () => {});
  return operation;
}

function sessionWriteGuard(id: string): () => boolean {
  const epoch = storageEpoch;
  const revision = sessionRevisions.get(id) ?? 0;
  const admitted = pendingReplacements === 0 && !deletedIds.has(id);
  return () => admitted && epoch === storageEpoch &&
    revision === (sessionRevisions.get(id) ?? 0) && !deletedIds.has(id);
}

/** 请求和 done 都被观察;同步 put 抛错也必须 abort,避免 clear/部分 put 提交。 */
async function writeRows(db: IDBPDatabase, rows: SessionRecordRow[], clear = false): Promise<void> {
  const tx = db.transaction(SESSION_STORE, 'readwrite');
  const done = tx.done;
  void done.catch(() => {});
  try {
    if (clear) await tx.store.clear();
    for (const row of rows) await tx.store.put(row);
    await done;
  } catch (err) {
    try { tx.abort(); } catch { /* 事务可能已经自动 abort/完成。 */ }
    await done.catch(() => {});
    throw err;
  }
}

// ── 公开 API ──────────────────────────────────────────────────────────

/** 全部会话,按 updatedAt 降序;读取路径统一过 sanitize(防御清洗,pi 形状归一) */
export async function listSessions(): Promise<Session[]> {
  const db = await getDB();
  const rows = (await db.getAll(SESSION_STORE)) as SessionRecordRow[];
  // 容错:单行损坏(外部改写/未来格式漂移)不得炸全表——坏行丢弃并告警
  const sessions: Session[] = [];
  for (const row of rows) {
    try {
      sessions.push(fromRow(row));
      knownIds.add(row.id);
    } catch (err) {
      console.warn('[sessionStore] skipping corrupted session row:', row.id, err);
    }
  }
  return sanitizeSessions(sessions.sort((a, b) => b.updatedAt - a.updatedAt));
}

export function saveSession(session: Session): Promise<void> {
  const isCurrent = sessionWriteGuard(session.id);
  return enqueueWrite(async () => {
    if (!isCurrent()) return;
    const db = await getDB();
    if (!isCurrent()) return;
    await writeRows(db, [toRow(session)]);
    knownIds.add(session.id);
  });
}

export function deleteSession(id: string): Promise<void> {
  // 入口即失效旧/待发写,而不是等 FIFO 获得 slot 后再失效。
  sessionRevisions.set(id, (sessionRevisions.get(id) ?? 0) + 1);
  deletedIds.add(id);
  return enqueueWrite(async () => {
    const db = await getDB();
    const tx = db.transaction(SESSION_STORE, 'readwrite');
    const done = tx.done;
    void done.catch(() => {});
    try {
      await tx.store.delete(id);
      await done;
      knownIds.delete(id);
    } catch (err) {
      try { tx.abort(); } catch { /* 已完成/自动 abort。 */ }
      await done.catch(() => {});
      throw err;
    }
  });
}

/**
 * 全量替换(WebDAV 恢复用):单事务 clear+put 全部,IDB 事务原子性保证无丢失窗口。
 *
 * 关键:全部序列化在**开事务之前**完成 —— 非法日期(如 1e100 通过 number 校验却让
 * toISOString 抛 RangeError)或任何序列化失败必须在 clear 之前就抛出,旧库原封不动。
 * 事务内失败显式 abort 并**观察** done 的拒绝,不留半写状态。
 */
export function replaceAllSessions(sessions: Session[], publish?: () => void): Promise<void> {
  storageEpoch++;
  pendingReplacements++;
  return enqueueWrite(async () => {
    try {
      const rows = sessions.map((s) => toRow(s));
      const db = await getDB();
      await writeRows(db, rows, true);
      const restoredIds = new Set(sessions.map((session) => session.id));
      for (const id of knownIds) if (!restoredIds.has(id)) deletedIds.add(id);
      knownIds.clear();
      for (const id of restoredIds) {
        // 合法同 ID 恢复进入新 epoch,不是永久墓碑。原样保留 full。
        deletedIds.delete(id);
        knownIds.add(id);
      }
      // 恢复运行态与落盘同 slot,后续 producer 不会读取恢复前的 provider。
      publish?.();
    } finally {
      pendingReplacements--;
    }
  });
}
