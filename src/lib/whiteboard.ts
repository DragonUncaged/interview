import type { WbObject } from './types';

export type WbEdit = { type: 'wb-add'; obj: WbObject } | { type: 'wb-erase'; ids: string[] };

export function applyWbEdit(objects: Map<string, WbObject>, edit: WbEdit) {
  if (edit.type === 'wb-add') {
    objects.set(edit.obj.id, edit.obj);
  } else {
    for (const id of edit.ids) objects.delete(id);
  }
}

export function createWbHistoryLoader() {
  let pendingEdits: WbEdit[] | null = null;

  return {
    buffer(edit: WbEdit) {
      if (!pendingEdits) return false;
      pendingEdits.push(edit);
      return true;
    },
    start(
      readHistory: () => Promise<WbObject[] | null>,
      complete: (objects: Map<string, WbObject> | null) => void,
    ) {
      const edits: WbEdit[] = [];
      pendingEdits = edits;
      readHistory().then((history) => {
        if (pendingEdits !== edits) return;
        pendingEdits = null;
        if (!history) {
          complete(null);
          return;
        }
        const objects = new Map(history.map((obj) => [obj.id, obj]));
        for (const edit of edits) applyWbEdit(objects, edit);
        complete(objects);
      });
      return () => {
        if (pendingEdits === edits) pendingEdits = null;
      };
    },
  };
}

/**
 * Rows asked for per request. PostgREST caps a response (1,000 rows by default) without
 * saying so, which is why the event log is read in pages instead of in one query.
 */
export const WB_PAGE_SIZE = 500;

export interface WbEvent {
  id: number;
  kind: string;
  payload: unknown;
}

/** One page of a session's events with id > afterId, in id order. Null means the read failed. */
export type WbPageFetcher = (afterId: number | null, limit: number) => Promise<WbEvent[] | null>;

/**
 * Reads the whole event log, or returns null if any page fails: a board replayed from
 * part of its log looks complete and is not.
 *
 * Ends on an empty page, not a short one. A server capped below the page size returns
 * short pages all the way through, and stopping at the first would drop the rest.
 */
export async function loadWbEvents(fetchPage: WbPageFetcher, pageSize = WB_PAGE_SIZE): Promise<WbEvent[] | null> {
  const events: WbEvent[] = [];
  let afterId: number | null = null;
  for (;;) {
    let page: WbEvent[] | null;
    try {
      page = await fetchPage(afterId, pageSize);
    } catch {
      return null;
    }
    if (!page) return null;
    if (!page.length) return events;
    const lastId = page[page.length - 1].id;
    // A cursor that does not advance would repeat this request forever.
    if (typeof lastId !== 'number' || (afterId !== null && lastId <= afterId)) return null;
    events.push(...page);
    afterId = lastId;
  }
}

/** Folds the event log into the objects currently on the board. */
export function replayWbEvents(events: readonly WbEvent[]): WbObject[] {
  const map = new Map<string, WbObject>();
  for (const ev of events) {
    if (ev.kind === 'add') {
      const obj = ev.payload as WbObject;
      map.set(obj.id, obj);
    } else if (ev.kind === 'erase') {
      for (const id of (ev.payload as { ids: string[] }).ids ?? []) map.delete(id);
    } else if (ev.kind === 'clear') {
      map.clear();
    }
  }
  return [...map.values()];
}
