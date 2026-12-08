import {
  EnvironmentId,
  IssueOperationError,
  IssueTrackerKind,
  ProjectId,
  type IssueDetail,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  detail: null as unknown,
  canWrite: true,
  posted: [] as unknown[],
  failure: null as unknown,
}));

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data: atom === null ? null : state.detail,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: atom !== null,
    refresh: () => undefined,
  })) as never,
}));
vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (() => Atom.make(AsyncResult.success(state.detail))) as never,
      comment: Object.assign(Object.create(actual.issueEnvironment.comment), {
        permissionAtom: () => Atom.make(state.canWrite),
      }),
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => async (input: unknown) => {
    state.posted.push(input);
    return state.failure === null
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(state.failure));
  }) as never,
}));
vi.mock(import("./IssueThreadLinks"), async (original) => ({
  ...(await original()),
  IssueThreadLinks: (() => null) as never,
}));

import { render } from "../../../test/render";
import { IssueDetailPanel } from "./IssueDetailPanel";

const url = "https://github.com/acme/web/issues/156";
const reference = {
  projectId: ProjectId.make("project"),
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/web",
  key: "156",
};

function setup(overrides: Partial<IssueDetail> = {}, { failure = null as unknown } = {}) {
  state.canWrite = true;
  state.posted = [];
  state.failure = failure;
  state.detail = {
    tracker: reference.tracker,
    host: "github.com",
    scope: "acme/web",
    key: "156",
    displayKey: "#156",
    title: "Issue viewer is read-only",
    url,
    author: null,
    state: { category: "open", name: "Open" },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: reference.projectId,
    projectTitle: "web",
    writable: true,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: true,
    },
    viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
    states: [],
    viewer: "julius",
    body: "The body stays readable.",
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
    ...overrides,
  } satisfies IssueDetail;
}

const panel = () => (
  <IssueDetailPanel environmentId={EnvironmentId.make("environment")} reference={reference} />
);

async function expectReadOnly(reason: string) {
  await expect.element(page.getByText("The body stays readable.")).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Add a comment" })).toBeDisabled();
  await expect
    .element(page.getByRole("textbox", { name: "Add a comment" }))
    .toHaveAttribute("placeholder", reason);
  await expect
    .element(page.getByRole("link", { name: "Comment on GitHub" }))
    .toHaveAttribute("href", url);
}

it("keeps an unmatched issue readable but sends its comments to GitHub", async () => {
  setup({ writable: false, readOnlyReason: "scope-unverified" });
  await using _screen = await render(panel());

  await expectReadOnly(
    "This issue's repository could not be matched to its project, so it is read-only here. Refresh to try again.",
  );
});

it("names the tracker's refusal before the viewer types a comment", async () => {
  setup({
    viewerPermissions: {
      setState: true,
      comment: false,
      commentRestriction: "locked",
      edit: true,
      labels: true,
      assignees: true,
    },
  });
  await using _screen = await render(panel());

  await expectReadOnly("This issue is locked, so only collaborators can comment on it.");
});

it("posts a comment when the issue and the account allow it", async () => {
  setup();
  await using _screen = await render(panel());

  await expect
    .element(page.getByRole("link", { name: "Comment on GitHub" }))
    .not.toBeInTheDocument();
  await userEvent.type(page.getByRole("textbox", { name: "Add a comment" }), "Looks good");
  await userEvent.click(page.getByRole("button", { name: "Comment" }));

  await vi.waitFor(() =>
    expect(state.posted).toEqual([
      {
        environmentId: "environment",
        input: { ...reference, body: "Looks good" },
      },
    ]),
  );
  await expect.element(page.getByRole("textbox", { name: "Add a comment" })).toHaveValue("");
});

it("offers GitHub when the tracker refuses a comment the detail allowed", async () => {
  setup(
    {},
    {
      failure: new IssueOperationError({
        operation: "comment",
        reason: "forbidden",
        detail: "GitHub refused this for the signed-in account.",
      }),
    },
  );
  await using _screen = await render(panel());

  await userEvent.type(page.getByRole("textbox", { name: "Add a comment" }), "Looks good");
  await userEvent.click(page.getByRole("button", { name: "Comment" }));

  await expect
    .element(page.getByRole("link", { name: "Comment on GitHub" }))
    .toHaveAttribute("href", url);
  // The draft survives, to be pasted on GitHub.
  await expect
    .element(page.getByRole("textbox", { name: "Add a comment" }))
    .toHaveValue("Looks good");
});
