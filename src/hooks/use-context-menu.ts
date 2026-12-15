import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";

/** Where a context menu opens, and whether a keyboard opened it. */
export interface ContextMenuAnchor {
  x: number;
  y: number;
  keyboard: boolean;
}

const LONG_PRESS_MS = 500;
const MOVE_TOLERANCE_PX = 10;

/**
 * Opens a context menu from a trigger element: right click (and the browser's own
 * `contextmenu`, which also covers the ContextMenu key and Shift+F10), or a touch/pen
 * long press. Moving or scrolling cancels the press, and the click that ends a long
 * press is swallowed so it does not also activate the trigger.
 */
export function useContextMenu() {
  const [anchor, setAnchor] = useState<ContextMenuAnchor | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const suppressClick = useRef(false);

  const cancelPress = useCallback(() => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }, []);
  useEffect(() => cancelPress, [cancelPress]);

  const openAtTrigger = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setAnchor({ x: rect.right + 4, y: rect.top, keyboard: true });
  }, []);

  const close = useCallback(() => setAnchor(null), []);

  const triggerProps = {
    ref: triggerRef,
    onContextMenu: (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      cancelPress();
      // A keyboard-raised contextmenu carries no pointer position.
      if (event.clientX === 0 && event.clientY === 0) openAtTrigger();
      else setAnchor({ x: event.clientX, y: event.clientY, keyboard: false });
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      // A long press that ended without a click must not swallow a keyboard click.
      suppressClick.current = false;
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        openAtTrigger();
      }
    },
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      suppressClick.current = false;
      if (event.pointerType === "mouse") return;
      cancelPress();
      const { clientX: x, clientY: y } = event;
      press.current = {
        x, y,
        timer: setTimeout(() => {
          press.current = null;
          suppressClick.current = true;
          setAnchor({ x, y, keyboard: false });
        }, LONG_PRESS_MS),
      };
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const start = press.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_TOLERANCE_PX) cancelPress();
    },
    onPointerUp: cancelPress,
    onPointerCancel: cancelPress,
    onPointerLeave: cancelPress,
    onClickCapture: (event: MouseEvent<HTMLButtonElement>) => {
      if (!suppressClick.current) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  return { anchor, close, triggerProps, triggerRef };
}
