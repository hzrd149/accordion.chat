// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setDiscoverGlobalAck } from "../services/discover-prefs";
import { useDiscoverGlobalAck } from "./use-discover-global-ack";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

/** The Settings "Reset Global warning" button: enabled only while the warning is acknowledged. */
function ResetButton() {
  const acknowledged = useDiscoverGlobalAck();
  return createElement("button", { disabled: !acknowledged, onClick: () => setDiscoverGlobalAck(false) }, "Reset");
}
const button = () => container.querySelector("button")!;

beforeEach(() => {
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("enables the reset button once acknowledged and disables it after a reset", () => {
  act(() => root.render(createElement(ResetButton)));
  expect(button().disabled).toBe(true);
  act(() => setDiscoverGlobalAck(true));
  expect(button().disabled).toBe(false);
  act(() => { button().click(); });
  expect(button().disabled).toBe(true);
});

it("starts enabled when the acknowledgment is already stored", () => {
  setDiscoverGlobalAck(true);
  act(() => root.render(createElement(ResetButton)));
  expect(button().disabled).toBe(false);
  setDiscoverGlobalAck(false);
});
