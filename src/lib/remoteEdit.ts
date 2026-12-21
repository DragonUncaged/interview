import { history } from '@codemirror/commands';
import { Annotation, Compartment, Transaction, type EditorState, type StateEffect } from '@codemirror/state';

/** Suppresses the change broadcast for incoming edits and document replacements. */
export const remoteAnnotation = Annotation.define<boolean>();

export const remoteAnnotations = () => [remoteAnnotation.of(true), Transaction.addToHistory.of(false)];

export const documentHistory = new Compartment();

export function replaceDocumentTransactions(state: EditorState, text: string, effects: StateEffect<unknown>[] = []) {
  // Remove the history field in a separate transaction so reinstalling it starts with empty stacks.
  const withoutHistory = state.update({ effects: documentHistory.reconfigure([]) });
  const replacement = withoutHistory.state.update({
    changes: { from: 0, to: state.doc.length, insert: text },
    effects: [documentHistory.reconfigure(history()), ...effects],
    annotations: remoteAnnotations(),
  });
  return [withoutHistory, replacement];
}
