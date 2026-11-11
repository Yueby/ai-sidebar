import './helpers/browser-stub';
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBObjectStore } from 'fake-indexeddb';
import * as store from '../lib/sessionStore';
import type { Session, SessionApprovalMode } from '../lib/types';

const makeSession = (id: string, mode: SessionApprovalMode = 'ask'): Session => ({
  id, title: id, approvalMode: mode, messages: [], createdAt: 1700000000000, updatedAt: 1700000000000,
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Intercept native requests, keeping the real IDB transaction alive until released. */
function interceptPuts(options: { hold?: number; fail?: number[]; abort?: number[] } = {}) {
  const original = IDBObjectStore.prototype.put;
  const started = deferred();
  const rows: Array<{ id: string; jsonl: string }> = [];
  let released = false;
  IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
    rows.push(args[0]);
    const n = rows.length;
    if (options.fail?.includes(n)) throw new Error(`injected put failure ${n}`);
    const request = original.apply(this, args);
    if (options.abort?.includes(n)) {
      const tx = this.transaction;
      request.addEventListener('success', () => tx.abort());
    }
    if (n === options.hold) {
      const tx = this.transaction;
      const name = this.name;
      const keepAlive = () => {
        if (released) return;
        const read = tx.objectStore(name).get('__keep_alive__');
        read.addEventListener('success', keepAlive);
      };
      request.addEventListener('success', keepAlive);
      started.resolve();
    }
    return request;
  };
  return {
    rows, started: started.promise,
    release() { released = true; },
    restore() { released = true; IDBObjectStore.prototype.put = original; },
  };
}

/** Only live state, monotonic caller guard and synchronous publication; all I/O runs production store. */
function adapter(initial: Session) {
  let latest: Session | undefined = initial;
  let ticket = 0;
  const publications: SessionApprovalMode[] = [];
  store.setSessionModeProvider((id) => latest?.id === id ? latest.approvalMode ?? 'ask' : undefined);
  return {
    get latest() { return latest; },
    patch(patch: Partial<Session>) { latest = { ...latest!, ...patch }; },
    invalidate() { ticket++; latest = undefined; },
    publications,
    write(mode: SessionApprovalMode) {
      const mine = ++ticket;
      if (mode === 'ask') latest = { ...latest!, approvalMode: 'ask' };
      return store.writeSessionApprovalMode(initial.id, mode, {
        isCurrent: () => mine === ticket,
        getLatest: () => latest,
        publish: (savedMode) => {
          latest = { ...latest!, approvalMode: savedMode };
          publications.push(savedMode);
        },
      });
    },
    cancelToAsk() { ticket++; latest = { ...latest!, approvalMode: 'ask' }; },
  };
}

async function reset() {
  store.setSessionModeProvider(null);
  await store.replaceAllSessions([]);
}
async function disk(id: string) {
  return (await store.listSessions()).find((s) => s.id === id);
}

test('FIFO: queued metadata after committed full reads provider after in-slot publish', async () => {
  await reset();
  const session = makeSession('fifo-full');
  await store.saveSession(session);
  const live = adapter(session);
  const io = interceptPuts({ hold: 1 });
  try {
    const full = live.write('full');
    await io.started;
    live.patch({ title: 'latest title', draft: { input: 'new draft', refTabs: [], pickedElements: [] } });
    const metadata = store.saveSession({ ...live.latest!, approvalMode: 'ask' });
    await Promise.resolve();
    assert.equal(io.rows.length, 1, 'metadata must not start another transaction yet');
    io.release();
    assert.equal(await full, true);
    await metadata;
    assert.equal((await disk(session.id))?.approvalMode, 'full');
    assert.equal((await disk(session.id))?.title, 'latest title');
    assert.equal(live.latest?.draft?.input, 'new draft', 'publication must merge current metadata');
    assert.deepEqual(live.publications, ['full']);
  } finally { io.restore(); store.setSessionModeProvider(null); }
});

test('candidate full bypasses provider; failed full cannot contaminate earlier or later metadata', async () => {
  await reset();
  const session = makeSession('failed-full');
  await store.saveSession(session);
  const live = adapter(session);
  const io = interceptPuts({ hold: 1, fail: [2] });
  try {
    const first = store.saveSession({ ...session, title: 'before' });
    await io.started;
    const full = live.write('full');
    const failed = assert.rejects(full, /injected put failure/);
    const last = store.saveSession({ ...session, title: 'after' });
    io.release();
    await first;
    await failed;
    await last;
    assert.equal(live.latest?.approvalMode, 'ask');
    assert.equal((await disk(session.id))?.approvalMode, 'ask');
    assert.equal((await disk(session.id))?.title, 'after');
    assert.match(io.rows[1]!.jsonl, /"approvalMode":"full"/, 'explicit candidate ignores ordinary ask provider');
    assert.deepEqual(live.publications, []);
  } finally { io.restore(); store.setSessionModeProvider(null); }
});

test('dispatched full revoked to ask compensates inside same slot before queued metadata', async () => {
  await reset();
  const session = makeSession('compensate');
  await store.saveSession(session);
  const live = adapter(session);
  const io = interceptPuts({ hold: 1 });
  try {
    const full = live.write('full');
    await io.started;
    live.cancelToAsk();
    live.patch({ title: 'changed during IO', draft: { input: 'during IO', refTabs: [], pickedElements: [] } });
    const metadata = store.saveSession(live.latest!);
    io.release();
    assert.equal(await full, false, 'revoked intent must not report published success');
    await metadata;
    assert.equal(io.rows.length, 3);
    assert.match(io.rows[1]!.jsonl, /"approvalMode":"ask"/);
    assert.match(io.rows[1]!.jsonl, /changed during IO/);
    assert.match(io.rows[1]!.jsonl, /during IO/);
    assert.equal((await disk(session.id))?.approvalMode, 'ask');
    assert.deepEqual(live.publications, []);
  } finally { io.restore(); store.setSessionModeProvider(null); }
});

test('compensation failure rejects, runtime remains ask and retry really writes disk ask', async () => {
  await reset();
  const session = makeSession('failed-compensation');
  await store.saveSession(session);
  const live = adapter(session);
  const io = interceptPuts({ hold: 1, fail: [2] });
  try {
    const full = live.write('full');
    const failed = assert.rejects(full, /injected put failure/);
    await io.started;
    live.cancelToAsk();
    io.release();
    await failed;
    assert.equal(live.latest?.approvalMode, 'ask');
    assert.equal((await disk(session.id))?.approvalMode, 'full', 'failed compensation must not claim disk safety');
    assert.equal(await live.write('ask'), true);
    assert.equal((await disk(session.id))?.approvalMode, 'ask');
  } finally { io.restore(); store.setSessionModeProvider(null); }
});

test('delete invalidates dispatched/queued modes and stale snapshots; same-ID full restore reopens writes', async () => {
  await reset();
  const session = makeSession('delete-inflight');
  await store.saveSession(session);
  const live = adapter(session);
  const io = interceptPuts({ hold: 1 });
  try {
    const full = live.write('full');
    await io.started;
    const queuedMode = live.write('full');
    const oldMetadata = store.saveSession(session);
    const deletion = store.deleteSession(session.id);
    // A caller guard that still returns true must not defeat the storage lifecycle guard.
    io.release();
    assert.equal(await full, false);
    assert.equal(await queuedMode, false);
    await oldMetadata;
    await deletion;
    await store.saveSession(session);
    assert.equal(await disk(session.id), undefined);
    assert.deepEqual(live.publications, []);
    const restored = makeSession(session.id, 'full');
    await store.replaceAllSessions([restored], () => {
      live.patch(restored);
    });
    await store.saveSession({ ...restored, title: 'restored full metadata' });
    assert.equal((await disk(session.id))?.approvalMode, 'full');
    assert.equal((await disk(session.id))?.title, 'restored full metadata');
  } finally { io.restore(); store.setSessionModeProvider(null); }
});

test('restore during dispatched full wins; old epoch queued IO and barrier-time producers cannot overwrite full restore', async () => {
  await reset();
  const session = makeSession('restore-inflight');
  await store.saveSession(session);
  const live = adapter(session);
  const io = interceptPuts({ hold: 1 });
  try {
    const full = live.write('full');
    await io.started;
    const queuedMetadata = store.saveSession({ ...session, title: 'old metadata' });
    const queuedMode = live.write('ask');
    const restored = { ...makeSession(session.id, 'full'), title: 'restored full' };
    const restore = store.replaceAllSessions([restored], () => {
      live.patch(restored);
    });
    const duringRestore = store.saveSession(session);
    io.release();
    assert.equal(await full, false);
    assert.equal(await queuedMode, false);
    await Promise.all([restore, queuedMetadata, duringRestore]);
    assert.equal((await disk(session.id))?.approvalMode, 'full');
    assert.equal((await disk(session.id))?.title, 'restored full');
    assert.deepEqual(live.publications, []);
    await store.saveSession({ ...live.latest!, title: 'post restore' });
    assert.equal((await disk(session.id))?.approvalMode, 'full');
    assert.equal((await disk(session.id))?.title, 'post restore');
  } finally { io.restore(); store.setSessionModeProvider(null); }
});

test('real transaction abort after successful request is a mode failure; repeated ask retries disk', async () => {
  await reset();
  const session = makeSession('retry-ask', 'full');
  await store.saveSession(session);
  const live = adapter(session);
  const io = interceptPuts({ abort: [1] });
  try {
    await assert.rejects(live.write('ask'), { name: 'AbortError' });
    assert.equal(live.latest?.approvalMode, 'ask');
    assert.equal((await disk(session.id))?.approvalMode, 'full');
    assert.deepEqual(live.publications, []);
    assert.equal(await live.write('ask'), true);
    assert.equal((await disk(session.id))?.approvalMode, 'ask');
    assert.equal(io.rows.length, 2, 'same-mode ask must really retry, not report a no-op success');
  } finally { io.restore(); store.setSessionModeProvider(null); }
});

test('transaction failure aborts partial replacement, observes rejection and does not poison FIFO', async () => {
  await reset();
  const session = makeSession('kept', 'full');
  await store.saveSession(session);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const io = interceptPuts({ fail: [2] });
  try {
    await assert.rejects(store.replaceAllSessions([makeSession('new-a'), makeSession('new-b')]), /injected/);
    assert.deepEqual((await store.listSessions()).map((s) => s.id), ['kept']);
    await store.saveSession({ ...session, title: 'queue recovered' });
    assert.equal((await disk(session.id))?.title, 'queue recovered');
    assert.equal((await disk(session.id))?.approvalMode, 'full');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally { io.restore(); process.off('unhandledRejection', onUnhandled); }
});
