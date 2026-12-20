import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { PullRequestSearchInput } from "./PullRequestListFilters";

it("searches on Enter, but not on the Enter that confirms an IME conversion", async () => {
  const onSubmit = vi.fn();
  await using _screen = await render(
    <PullRequestSearchInput
      value=""
      label="Search pull requests"
      placeholder="Search"
      onChange={() => {}}
      onSubmit={onSubmit}
    />,
  );
  const search = page.getByRole("searchbox", { name: "Search pull requests" });
  await userEvent.type(search, "検索");

  for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }]) {
    await act(async () => {
      search.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ...composition,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  }
  expect(onSubmit).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith("検索");
});
