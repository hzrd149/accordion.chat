// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useContextMenu } from "./use-context-menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let menu: ReturnType<typeof useContextMenu> | undefined;
const onClick = vi.fn();

function Probe() {
  menu = useContextMenu();
  return createElement("button", { ...menu.triggerProps, onClick }, "Trigger");
}

function pointer(target: Element, type: string, pointerType = "touch") {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 20, clientY: 30 });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  target.dispatchEvent(event);
}

const button = () => container.querySelector("button")!;
const click = () => act(() => { button().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });

beforeEach(() => {
  vi.useFakeTimers();
  onClick.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(Probe)));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("useContextMenu", () => {
  it("opens on a long press and swallows the click that ends it", () => {
    act(() => pointer(button(), "pointerdown"));
    act(() => { vi.advanceTimersByTime(500); });
    expect(menu?.anchor).toEqual({ x: 20, y: 30, keyboard: false });
    act(() => pointer(button(), "pointerup"));
    click();
    expect(onClick).not.toHaveBeenCalled();
    click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("lets a keyboard click through after a long press that ended without a click", () => {
    act(() => pointer(button(), "pointerdown"));
    act(() => { vi.advanceTimersByTime(500); });
    act(() => pointer(button(), "pointercancel"));
    act(() => { button().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("does not open on a short press", () => {
    act(() => pointer(button(), "pointerdown"));
    act(() => pointer(button(), "pointerup"));
    act(() => { vi.advanceTimersByTime(600); });
    expect(menu?.anchor).toBeNull();
    click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
