/**
 * Copies `text` for a tap on `control`, rejecting when the browser lets
 * neither way copy. `navigator.clipboard` exists only in a secure context,
 * and the app is also opened over plain HTTP: without it, or refused by it,
 * the text is copied out of a field of its own. Without it that happens
 * before this returns, while the tap still counts. Bundled into each module
 * that imports it (actions.ts, outbox.ts).
 */
export function copyText(text: string, control: HTMLElement): Promise<void> {
  const fromField = () =>
    new Promise<void>((resolve) => {
      copyFromField(text, control);
      resolve();
    });
  if (!navigator.clipboard) return fromField();
  return navigator.clipboard.writeText(text).catch(fromField);
}

function copyFromField(text: string, control: HTMLElement): void {
  const focused = document.activeElement;
  const field = document.createElement('textarea');
  field.readOnly = true;
  field.value = text;
  field.style.position = 'fixed';
  field.style.top = '0';
  field.style.left = '-9999px';
  // A modal dialog makes the rest of the page inert: a field outside it
  // takes no focus, so nothing would be selected.
  (control.closest('dialog[open]') ?? document.body).append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    // iOS Safari has left a read-only field unselected after select().
    field.setSelectionRange(0, text.length);
    // Deprecated, and still the one way to copy without a secure context.
    if (!document.execCommand('copy')) throw new Error('execCommand refused');
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}
