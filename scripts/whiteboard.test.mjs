/**
 * Whiteboard history paging. A reload must replay the whole event log or report
 * that it could not; a partly replayed board looks complete and is not.
 *
 *   node --experimental-strip-types scripts/whiteboard.test.mjs
 */
import assert from 'node:assert/strict';
import { createWbHistoryLoader, loadWbEvents, replayWbEvents, WB_PAGE_SIZE } from '../src/lib/whiteboard.ts';

const add = (id, n) => ({ id, kind: 'add', payload: { id: `o${n ?? id}`, kind: 'rect', color: '#fff', authorId: 'u' } });

/** A fake table: serves rows after the cursor, never more than `cap` per request. */
function table(rows, cap = Infinity) {
  const calls = [];
  const fetchPage = async (afterId, limit) => {
    calls.push({ afterId, limit });
    return rows.filter((r) => afterId === null || r.id > afterId).slice(0, Math.min(limit, cap));
  };
  return { fetchPage, calls };
}

function loadBoard(loader, fetchPage) {
  return new Promise((resolve) => {
    loader.start(async () => {
      const history = await loadWbEvents(fetchPage);
      return history && replayWbEvents(history);
    }, resolve);
  });
}

// Ids with gaps, as an identity column shared by every session produces.
const log = (n) => Array.from({ length: n }, (_, i) => add(i * 3 + 7));

// 1. the page size fits inside the default response cap
assert.ok(WB_PAGE_SIZE > 0 && WB_PAGE_SIZE <= 1000, 'page size exceeds the default row cap');

// 2. every event comes back, in order, whatever the log length
for (const n of [0, 1, WB_PAGE_SIZE - 1, WB_PAGE_SIZE, WB_PAGE_SIZE + 1, 2 * WB_PAGE_SIZE, 2750]) {
  const rows = log(n);
  const { fetchPage, calls } = table(rows);
  const got = await loadWbEvents(fetchPage);
  assert.deepEqual(got?.map((e) => e.id), rows.map((e) => e.id), `log of ${n} events`);
  assert.equal(calls.length, Math.ceil(n / WB_PAGE_SIZE) + 1, `requests for ${n} events`);
  assert.equal(calls[0].afterId, null);
}

// 3. the bug this replaces: a board with more history than one response holds
{
  const rows = log(1500);
  const got = await loadWbEvents(table(rows, 1000).fetchPage, 1000);
  assert.equal(got?.length, 1500, 'events past the first 1,000 were dropped');
}

// 4. a server capped below the page size still yields the whole log
{
  const rows = log(1234);
  const got = await loadWbEvents(table(rows, 100).fetchPage);
  assert.equal(got?.length, 1234, 'short pages ended the load early');
}

// 5. a failed page fails the load, whether reported or thrown
for (const fail of [async () => null, async () => Promise.reject(new Error('offline'))]) {
  const { fetchPage } = table(log(1200));
  let n = 0;
  const got = await loadWbEvents((afterId, limit) => (++n === 2 ? fail() : fetchPage(afterId, limit)));
  assert.equal(got, null, 'a partial log was returned as if complete');
}

// 6. a cursor that does not advance fails instead of looping
{
  const page = [add(5), add(6)];
  let n = 0;
  const got = await loadWbEvents(async () => (++n > 5 ? assert.fail('looped') : page));
  assert.equal(got, null);
}

// 7. replay: add, erase, clear, and re-adding the same object
{
  const ids = (events) => [...replayWbEvents(events).objects.keys()];
  assert.deepEqual(ids([add(1), add(2), add(3)]), ['o1', 'o2', 'o3']);
  assert.deepEqual(ids([add(1), add(2), { id: 3, kind: 'erase', payload: { ids: ['o1', 'missing'] } }]), ['o2']);
  assert.deepEqual(ids([add(1), add(2), { id: 3, kind: 'clear', payload: {} }, add(4)]), ['o4']);
  assert.deepEqual(ids([add(1), { id: 2, kind: 'erase', payload: {} }, { id: 3, kind: 'other', payload: {} }]), ['o1']);
  assert.deepEqual(ids([add(1, 'x'), add(2, 'x')]), ['ox']);
}

// 8. an erase on a later page removes an object added on an earlier one
{
  const rows = [...log(WB_PAGE_SIZE + 10), { id: 9_000_000, kind: 'erase', payload: { ids: ['o7'] } }];
  const { objects } = replayWbEvents(await loadWbEvents(table(rows).fetchPage));
  assert.equal(objects.size, WB_PAGE_SIZE + 9);
  assert.ok(!objects.has('o7'));
}

{
  const erased = add(1);
  const retained = add(2);
  const rows = [erased];
  const { fetchPage } = table(rows, 1);
  const loader = createWbHistoryLoader();
  const failed = loadBoard(loader, async (afterId, limit) => afterId === null ? fetchPage(afterId, limit) : null);
  assert.equal(loader.buffer({ type: 'wb-add', obj: erased.payload }), true);
  assert.equal(loader.buffer({ type: 'wb-add', obj: add(6).payload }), true);
  assert.equal(await failed, null);
  assert.equal(loader.buffer({ type: 'wb-add', obj: erased.payload }), false);

  rows.push(retained, { id: 3, kind: 'erase', payload: { ids: [erased.payload.id] } });
  const retry = loadBoard(loader, fetchPage);
  const live = add(4).payload;
  const transient = add(5).payload;
  loader.buffer({ type: 'wb-add', obj: live });
  loader.buffer({ type: 'wb-erase', ids: [live.id] });
  loader.buffer({ type: 'wb-add', obj: live });
  loader.buffer({ type: 'wb-add', obj: transient });
  loader.buffer({ type: 'wb-erase', ids: [transient.id] });

  const objects = await retry;
  assert.deepEqual([...objects.values()], [retained.payload, live]);
}

{
  const cleared = add(1);
  const erased = add(3);
  const retained = add(5);
  const erasedLive = add(6);
  const rows = [
    cleared,
    { id: 2, kind: 'clear', payload: {} },
    erased,
    { id: 4, kind: 'erase', payload: { ids: [erased.payload.id] } },
    retained,
    erasedLive,
  ];
  const loader = createWbHistoryLoader();
  const ready = loadBoard(loader, table(rows, 1).fetchPage);
  loader.buffer({ type: 'wb-add', obj: cleared.payload });
  loader.buffer({ type: 'wb-add', obj: erased.payload });
  loader.buffer({ type: 'wb-add', obj: { ...retained.payload, color: '#000' } });
  loader.buffer({ type: 'wb-erase', ids: [erasedLive.payload.id] });

  const objects = await ready;
  assert.deepEqual([...objects.values()], [retained.payload]);
}

console.log('whiteboard paging and retry invariants hold');
