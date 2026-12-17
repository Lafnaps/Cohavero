/**
 * Shared IME composition guard for CJK/Arabic/dead-key input (P1-7).
 * Prevents Enter/Escape from submitting messages, renaming items, selecting rows,
 * or closing dialogs while an Input Method Editor is actively composing characters.
 */
export function isImeComposing(
  event: {
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
  } | null | undefined,
): boolean {
  if (!event) return false;
  if (event.isComposing === true || event.nativeEvent?.isComposing === true) return true;
  if (event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return true;
  return false;
}
