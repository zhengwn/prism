import { useRef, type ChangeEvent, type KeyboardEvent, type SyntheticEvent } from 'react';
import { createTextHistory, projectText } from '@prism/markdown';

type FieldState = {
  edit: ReturnType<typeof createTextHistory>;
  selection?: { start: number; end: number };
};

// A textarea projects all line endings to LF. On repeated lines the pre-edit
// selection tells editText which of the original line endings to preserve.
export function useSourceText(source: string, change: (text: string, event: ChangeEvent<HTMLTextAreaElement>) => void) {
  // Switching modes remounts the textarea, including its native undo stack.
  const fields = useRef(new WeakMap<HTMLTextAreaElement, FieldState>());
  function state(field: HTMLTextAreaElement) {
    let entry = fields.current.get(field);
    if (!entry) {
      entry = { edit: createTextHistory() };
      fields.current.set(field, entry);
    }
    return entry;
  }
  function remember(field: HTMLTextAreaElement, forward = false) {
    const { selectionStart: start, selectionEnd: end } = field;
    state(field).selection = { start, end: forward && start === end ? end + 1 : end };
  }
  return {
    value: projectText(source),
    onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) => remember(event.currentTarget),
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => remember(event.currentTarget, event.key === 'Delete'),
    onChange(event: ChangeEvent<HTMLTextAreaElement>) {
      const field = event.currentTarget;
      const entry = state(field);
      const inputType = event.nativeEvent instanceof InputEvent ? event.nativeEvent.inputType : undefined;
      const text = entry.edit(source, field.value, entry.selection, inputType,
        { start: field.selectionStart, end: field.selectionEnd });
      delete entry.selection;
      change(text, event);
    },
  };
}
