import { plural, part } from "gt-react";
import type { ProjectThreadCount } from "@t3tools/client-runtime/state/threads";
import {
  CopyIcon,
  EllipsisIcon,
  PinOffIcon,
  SettingsIcon,
  SquarePenIcon,
  Trash2Icon,
} from "lucide-react";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { ChevronDownIcon, PinIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

import { SIDEBAR_PROJECT_FOLDER_DRAG_TYPE as PROJECT_DRAG_TYPE } from "../../sidebarMetaProject.logic";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

function folderSection(group: SidebarProjectSnapshot) {
  return group.archived ? "archived" : group.pinned ? "pinned" : "open";
}

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count only while closed and a status dot whenever hidden
 * threads need you.
 */
type MenuAnchor = { readonly getBoundingClientRect: () => DOMRect } | null;

export interface ProjectFolderMenuActions {
  /** The same count a removal confirm uses. */
  readonly readThreadCount: (member: SidebarProjectGroupMember) => ProjectThreadCount;
  readonly canPin: (group: SidebarProjectSnapshot) => boolean;
  readonly setPinned: (group: SidebarProjectSnapshot, pinned: boolean) => void;
  readonly copyPath: (path: string) => void;
  readonly openSettings: (group: SidebarProjectSnapshot) => void;
  readonly canRemove: (member: SidebarProjectGroupMember) => boolean;
  /** Confirms first; the folder on disk and its files are kept. */
  readonly remove: (group: SidebarProjectSnapshot, member: SidebarProjectGroupMember) => void;
}

export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  allowWorkspaceCopy: boolean;
  menu: ProjectFolderMenuActions;
  manualOrder: boolean;
  onDragProject: ((key: string | null) => void) | undefined;
  readDraggedProject: () => SidebarProjectSnapshot | undefined;
  onDropProject: (group: SidebarProjectSnapshot) => void;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads } = props;
  // Null anchors the menu to its "…" button; a right-click anchors it at the pointer.
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor>(null);
  const handleContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    const { clientX: x, clientY: y } = event;
    // The context-menu key reports no pointer position.
    setMenuAnchor(
      x === 0 && y === 0
        ? null
        : { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) },
    );
    setMenuOpen(true);
  };
  const [menuOpen, setMenuOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [cutOffName, setCutOffName] = useState<string | null>(null);
  const canDrop = () => {
    const source = props.readDraggedProject();
    return (
      props.manualOrder &&
      !group.archived &&
      !group.isScratch &&
      props.onDragProject &&
      source &&
      source.projectKey !== group.projectKey &&
      folderSection(source) === folderSection(group)
    );
  };
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const dot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const hasCount = collapsed && hiddenThreads.length > 0;
  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2 list-none first:mt-0"
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        data-project-folder={group.projectKey}
        aria-expanded={!collapsed}
        draggable={!!props.onDragProject}
        onDragStart={(event) => {
          event.dataTransfer.setData(PROJECT_DRAG_TYPE, "project");
          event.dataTransfer.effectAllowed = props.allowWorkspaceCopy
            ? props.manualOrder
              ? "copyMove"
              : "copy"
            : "move";
          props.onDragProject?.(group.projectKey);
        }}
        onDragEnd={() => props.onDragProject?.(null)}
        onDragOver={(event) => {
          if (!canDrop() || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
          setDragOver(false);
        }}
        onDrop={(event) => {
          if (!canDrop() || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          setDragOver(false);
          props.onDropProject(group);
        }}
        data-thread-move-over={dragOver ? "" : undefined}
        onClick={() => props.onToggle(group)}
        onContextMenu={handleContextMenu}
        className="flex h-8 w-full cursor-pointer [&[draggable=true]]:cursor-grab items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70"
      >
        <ProjectFavicon
          project={group}
          fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
          className="pointer-events-none size-4 shrink-0"
        />
        <SharedTooltipTrigger
          render={
            <span
              ref={(name) => {
                if (name === null) return;
                return observeResize(name, () =>
                  setCutOffName(name.scrollWidth > name.clientWidth ? group.displayName : null),
                );
              }}
              className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90"
              dir={textDirection(group.displayName)}
            />
          }
          label={group.displayName}
          align="start"
          disabled={cutOffName !== group.displayName}
        >
          {group.displayName}
        </SharedTooltipTrigger>
        {group.pinned ? (
          <PinIcon
            aria-label={gt`Pinned`}
            role="img"
            className="size-3 shrink-0 text-sidebar-muted-foreground"
          />
        ) : null}
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {/* Widens to the new-thread button while it shows; empty, it also gives back its flex gap. */}
        <span
          className={cn(
            "flex min-w-0 shrink-0 justify-end group-hover/project-folder:min-w-10 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-10 pointer-coarse:min-w-10",
            !hasCount &&
              "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
          )}
        >
          {hasCount ? (
            <span className="text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
              {hiddenThreads.length}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span className="absolute inset-y-0 right-6 flex items-center opacity-0 has-[[aria-expanded=true]]:opacity-100 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
        <ProjectFolderMenu
          group={group}
          actionFor={rowId}
          actions={props.menu}
          open={menuOpen}
          anchor={menuAnchor}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) setMenuAnchor(null);
          }}
          onNewThread={() => props.onNewThread(group)}
        />
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`New thread in ${{ project: group.displayName }}`}
              onClick={() => props.onNewThread(group)}
            />
          }
          label={
            <>
              <T>
                New thread in <Var>{group.displayName}</Var>
              </T>
            </>
          }
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});

function ProjectFolderMenu(props: {
  group: SidebarProjectSnapshot;
  actionFor: string;
  actions: ProjectFolderMenuActions;
  anchor: MenuAnchor;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNewThread: () => void;
}) {
  const gt = useGT();
  const { group, actions, open } = props;
  const members = group.memberProjects;
  const several = members.length > 1;
  const environmentName = (member: SidebarProjectGroupMember) =>
    member.environmentLabel ?? member.environmentId;
  // Read only while open; folders render far more often than the menu opens.
  const threadCounts = open ? members.map(actions.readThreadCount) : [];
  const canPin = open && actions.canPin(group);
  const removable = open ? members.filter(actions.canRemove) : [];
  return (
    <Menu open={open} onOpenChange={props.onOpenChange}>
      <MenuTrigger
        render={
          <Button
            data-sidebar-action-for={props.actionFor}
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Actions for ${{ name: group.displayName }}`}
          />
        }
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup
        side="bottom"
        align={props.anchor === null ? "end" : "start"}
        {...(props.anchor === null ? {} : { anchor: props.anchor })}
        className="max-w-80"
      >
        <div className="flex flex-col gap-1 px-2 py-1.5 text-xs">
          <span className="truncate font-medium text-foreground">{group.displayName}</span>
          {members.map((member, index) => (
            <span key={member.physicalProjectKey} className="flex flex-col">
              <span className="text-muted-foreground">
                {threadCounts[index] === undefined || threadCounts[index].complete
                  ? gt`${plural({ count: threadCounts[index]?.count ?? 0 }, { one: part`${{ count: threadCounts[index]?.count ?? 0 }} thread`, other: part`${{ count: threadCounts[index]?.count ?? 0 }} threads` })}`
                  : gt`${plural({ count: threadCounts[index].count }, { one: part`At least ${{ count: threadCounts[index].count }} thread`, other: part`At least ${{ count: threadCounts[index].count }} threads` })}`}
                {member.environmentLabel !== null ? ` · ${member.environmentLabel}` : null}
              </span>
              <span className="break-all font-mono text-2xs text-muted-foreground">
                {member.workspaceRoot}
              </span>
            </span>
          ))}
        </div>
        <MenuSeparator />
        <MenuItem onClick={props.onNewThread}>
          <SquarePenIcon />
          <T>New thread</T>
        </MenuItem>
        {members.map((member) => (
          <MenuItem
            key={member.physicalProjectKey}
            onClick={() => actions.copyPath(member.workspaceRoot)}
          >
            <CopyIcon />
            {several ? gt`Copy path on ${{ environment: environmentName(member) }}` : gt`Copy path`}
          </MenuItem>
        ))}
        {canPin ? (
          <MenuItem onClick={() => actions.setPinned(group, !group.pinned)}>
            {group.pinned ? <PinOffIcon /> : <PinIcon />}
            {group.pinned ? <T>Unpin workspace</T> : <T>Pin workspace</T>}
          </MenuItem>
        ) : null}
        <MenuItem onClick={() => actions.openSettings(group)}>
          <SettingsIcon />
          <T>Workspace settings</T>
        </MenuItem>
        {removable.length > 0 ? <MenuSeparator /> : null}
        {removable.map((member) => (
          <MenuItem
            key={member.physicalProjectKey}
            variant="destructive"
            onClick={() => actions.remove(group, member)}
          >
            <Trash2Icon />
            {several
              ? gt`Remove from T3 Code on ${{ environment: environmentName(member) }}…`
              : gt`Remove from T3 Code…`}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
