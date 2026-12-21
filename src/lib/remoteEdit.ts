import { history } from '@codemirror/commands';
import { Annotation, Compartment, Transaction, type EditorState, type StateEffect } from '@codemirror/state';

/** Marks a transaction as applied on someone else's behalf, so it is not echoed back. */
export const remoteAnnotation = Annotation.define<boolean>();

/**
 * Annotations for every change the editor applies for another participant.
 * Keeping it out of the undo history means Ctrl+Z only reverts your own typing.
 */
export const remoteAnnotations = () => [remoteAnnotation.of(true), Transaction.addToHistory.of(false)];

export const documentHistory = new Compartment();

export function replaceDocumentTransactions(state: EditorState, text: string, effects: StateEffect<unknown>[] = []) {
  const withoutHistory = state.update({ effects: documentHistory.reconfigure([]) });
  const replacement = withoutHistory.state.update({
    changes: { from: 0, to: state.doc.length, insert: text },
    effects: [documentHistory.reconfigure(history()), ...effects],
    annotations: remoteAnnotations(),
  });
  return [withoutHistory, replacement];
}
