/**
 * Undo only reverts your own typing: a change applied on another participant's
 * behalf must stay out of the local undo history.
 *
 *   node --experimental-strip-types scripts/undo.test.mjs
 */
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { history, isolateHistory, undo, redo, undoDepth, redoDepth } from '@codemirror/commands';
import { documentHistory, remoteAnnotations, replaceDocumentTransactions } from '../src/lib/remoteEdit.ts';

let state = EditorState.create({ doc: 'base\n', extensions: [documentHistory.of(history())] });
const dispatch = (tr) => {
  state = tr.state;
};

// local edit, then the partner types after it
state = state.update({ changes: { from: 0, insert: 'mine ' } }).state;
state = state.update({ changes: { from: state.doc.length, insert: 'theirs\n' }, annotations: remoteAnnotations() }).state;
assert.equal(state.doc.toString(), 'mine base\ntheirs\n');

// undo takes back the local edit and leaves the partner's text alone
assert.ok(undo({ state, dispatch }), 'nothing to undo');
assert.equal(state.doc.toString(), 'base\ntheirs\n');

// the remote change was never in the history
assert.equal(undo({ state, dispatch }), false, 'remote change was undoable');
assert.equal(state.doc.toString(), 'base\ntheirs\n');

// redo still restores the local edit
assert.ok(redo({ state, dispatch }), 'nothing to redo');
assert.equal(state.doc.toString(), 'mine base\ntheirs\n');

state = EditorState.create({ doc: 'axb', extensions: [documentHistory.of(history())] });
state = state.update({ changes: { from: 1, to: 2 } }).state;
state = state.update({
  changes: { from: 2, insert: 'c' },
  annotations: isolateHistory.of('full'),
}).state;
assert.ok(undo({ state, dispatch }));
assert.equal(undoDepth(state), 1);
assert.equal(redoDepth(state), 1);

for (const transaction of replaceDocumentTransactions(state, 'print()')) dispatch(transaction);
assert.equal(undo({ state, dispatch }), false);
assert.equal(redo({ state, dispatch }), false);
assert.equal(state.doc.toString(), 'print()');

state = state.update({ changes: { from: 6, insert: '1' } }).state;
assert.equal(state.doc.toString(), 'print(1)');
assert.ok(undo({ state, dispatch }));
assert.equal(state.doc.toString(), 'print()');

console.log('undo.test: ok');
