import { Annotation, Transaction } from '@codemirror/state';

/** Marks a transaction as applied on someone else's behalf, so it is not echoed back. */
export const remoteAnnotation = Annotation.define<boolean>();

/**
 * Annotations for every change the editor applies for another participant.
 * Keeping it out of the undo history means Ctrl+Z only reverts your own typing.
 */
export const remoteAnnotations = () => [remoteAnnotation.of(true), Transaction.addToHistory.of(false)];
