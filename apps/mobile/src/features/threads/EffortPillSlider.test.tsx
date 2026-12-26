import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Touch = { nativeEvent: { locationX: number } };
type Track = {
  onLayout: (event: { nativeEvent: { layout: { width: number } } }) => void;
  onResponderGrant: (event: Touch) => void;
  onResponderMove: (event: Touch) => void;
  onResponderTerminate: () => void;
  onResponderRelease: () => void;
};

const track = vi.hoisted(() => vi.fn<(props: Track) => void>());
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("react-native", () => ({
  View: (
    props: { children?: ReactNode; style: { left?: number } } & (Track | { pointerEvents: "none" }),
  ) => {
    if ("onResponderGrant" in props) track(props);
    return <div style={{ left: props.style.left }}>{props.children}</div>;
  },
}));

import { EffortPillSlider } from "./EffortPillSlider";

it("restores the committed effort on interruption and saves only a released change", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  const handlers = () => track.mock.lastCall![0];
  const thumb = () =>
    container.querySelector<HTMLElement>(":scope > div > div:last-child")!.style.left;
  const touch = (locationX: number) => ({ nativeEvent: { locationX } });
  try {
    act(() =>
      root.render(
        <EffortPillSlider
          steps={3}
          value={1}
          accessibilityLabel="Effort"
          valueLabel="Medium"
          onChange={onChange}
        />,
      ),
    );
    act(() => handlers().onLayout({ nativeEvent: { layout: { width: 300 } } }));
    const initial = thumb();
    act(() => {
      handlers().onResponderGrant(touch(150));
      handlers().onResponderMove(touch(300));
    });
    expect(thumb()).not.toBe(initial);
    expect(onChange).not.toHaveBeenCalled();

    act(() => handlers().onResponderTerminate());
    expect(thumb()).toBe(initial);
    expect(onChange).not.toHaveBeenCalled();

    act(() => handlers().onResponderRelease());
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      handlers().onResponderGrant(touch(150));
      handlers().onResponderMove(touch(0));
      handlers().onResponderRelease();
    });
    expect(onChange.mock.calls).toEqual([[0]]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
