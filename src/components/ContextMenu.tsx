import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import type { ContextMenuAnchor } from "../hooks/use-context-menu";

const MARGIN = 8;

/**
 * A small actions menu at a point. Rendered into `document.body`: the mobile rail is
 * a transformed, scrolling drawer, which would clip a fixed-position child.
 * Takes focus when it opens. Closes on Escape, an outside press, focus leaving it and
 * its trigger, scroll, resize or window blur, and hands focus back to its trigger.
 */
export function ContextMenu({ anchor, label, triggerRef, onClose, children }: {
  anchor: ContextMenuAnchor;
  label: string;
  triggerRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLUListElement>(null);
  const [position, setPosition] = useState({ left: anchor.x, top: anchor.y });

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPosition({
      left: Math.max(MARGIN, Math.min(anchor.x, window.innerWidth - width - MARGIN)),
      top: Math.max(MARGIN, Math.min(anchor.y, window.innerHeight - height - MARGIN)),
    });
    (items(menu)[0] ?? menu).focus({ preventScroll: true });
  }, [anchor]);

  useEffect(() => {
    const trigger = triggerRef?.current;
    const dismiss = () => onClose();
    const inside = (node: EventTarget | null) =>
      node instanceof Node && (!!ref.current?.contains(node) || !!trigger?.contains(node));
    const onFocusOut = (event: FocusEvent) => {
      if (inside(event.target) && !inside(event.relatedTarget)) onClose();
    };
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && ref.current?.contains(event.target))) onClose();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
      trigger?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [onClose, triggerRef]);

  return createPortal(
    <ul
      ref={ref}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className="menu fixed z-50 w-52 bg-base-200 rounded-box shadow-lg border border-base-300 focus:outline-none"
      style={position}
      onContextMenu={(event) => event.preventDefault()}
      onClick={(event) => {
        // Any activated item closes the menu; its own handler runs first.
        if ((event.target as HTMLElement).closest("[role=menuitem]")) {
          onClose();
          triggerRef?.current?.focus();
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const list = items(event.currentTarget);
        const index = list.indexOf(document.activeElement as HTMLElement);
        const step = event.key === "ArrowDown" ? 1 : -1;
        list[(index + step + list.length) % list.length]?.focus();
      }}
    >
      {children}
    </ul>,
    document.body,
  );
}

/** One full-size menu action. */
export function ContextMenuItem({ onSelect, children, danger }: {
  onSelect: () => void;
  children: ReactNode;
  danger?: boolean;
}) {
  return (
    <li role="none">
      <button role="menuitem" className={danger ? "text-error" : undefined} onClick={onSelect}>
        {children}
      </button>
    </li>
  );
}

function items(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>("[role=menuitem]")];
}
