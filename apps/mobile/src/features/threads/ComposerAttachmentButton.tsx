import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderPlugin } from "@t3tools/contracts/server";
import { Image } from "expo-image";

import { AppText as Text } from "../../components/ui/AppText";
import { PaneSheet } from "../../components/ui/PaneSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { formSheetDetents } from "../../native/sheet-surface";
import { useComposerPathSearch } from "../../state/queries";

import type { MenuAction } from "@react-native-menu/menu";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useState, useRef, type ComponentProps, type ReactNode } from "react";
import { Keyboard, Pressable, ScrollView, TextInput, View } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { useComposerCamera } from "./ComposerCamera";

const MEDIA_MENU_ACTIONS: MenuAction[] = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };
const SECRET_MENU_ACTION: MenuAction = { id: "secret", title: msg("Add Secret"), image: "lock" };

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scale } = useAndroidControlSizing();
  const { camera, captureMedia } = useComposerCamera();
  const label = props.children ? gt`Add image` : gt`Add attachment`;
  const button = props.children ?? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
    >
      <SymbolView
        name="plus"
        size={Math.round((props.size === "large" ? 26 : 20) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

  const actions = [
    ...MEDIA_MENU_ACTIONS,
    ...(props.supportsFiles && props.onPickFiles ? [FILES_MENU_ACTION] : []),
    ...(props.onAddSecret ? [SECRET_MENU_ACTION] : []),
  ];

  return (
    <>
      {camera}
      {props.disabled ? (
        button
      ) : (
        <Menu
          accessible
          accessibilityLabel={label}
          accessibilityRole="button"
          actions={actions.map((action) => ({
            ...action,
            title: m(
              action.id === "camera" && props.supportsFiles
                ? msg("Take Photo or Video")
                : action.title,
            ),
          }))}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "camera") {
              void props.onPickMedia({ captureMedia });
            } else if (nativeEvent.event === "photos") {
              void props.onPickMedia("library");
            } else if (nativeEvent.event === "files") {
              void props.onPickFiles?.();
            } else if (nativeEvent.event === "secret") {
              props.onAddSecret?.();
            }
          }}
        >
          {button}
        </Menu>
      )}
    </>
  );
}

function AddRow(props: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly symbol: ComponentProps<typeof SymbolView>["name"];
  readonly iconUrl?: string | undefined;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      className="min-h-11 flex-row items-center gap-3 rounded-xl px-3 py-2 active:bg-foreground/10"
      onPress={props.onPress}
    >
      {props.iconUrl ? (
        <Image source={props.iconUrl} style={{ width: 20, height: 20 }} contentFit="contain" />
      ) : (
        <SymbolView name={props.symbol} size={20} tintColorClassName="accent-icon" />
      )}
      <View className="min-w-0 flex-1">
        <Text className="text-sm text-foreground" numberOfLines={1}>
          {props.title}
        </Text>
        {props.description ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={2}>
            {props.description}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

export function ComposerAddMenu(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles: boolean;
  readonly references?: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string | null;
    readonly plugins: ReadonlyArray<ServerProviderPlugin>;
    readonly onFolder: (path: string) => void;
    readonly onPlugin: (plugin: ServerProviderPlugin) => void;
  };
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onAddSecret?: () => void;
  readonly onPickFiles: () => Promise<void>;
}) {
  const gt = useGT();
  const { camera, captureMedia } = useComposerCamera();
  const { scale } = useAndroidControlSizing();
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  const [browsingFolders, setBrowsingFolders] = useState(false);
  const [query, setQuery] = useState("");
  const afterDismiss = useRef<(() => void) | null>(null);
  const folders = useComposerPathSearch({
    environmentId: props.references?.environmentId ?? null,
    cwd: browsingFolders && phase !== "closed" ? (props.references?.cwd ?? null) : null,
    query: browsingFolders ? query : null,
    kind: "directory",
  });
  const close = (action?: () => void) => {
    if (phase !== "open") return;
    afterDismiss.current = action ?? null;
    setPhase("closing");
  };
  const dismissed = () => {
    const action = afterDismiss.current;
    afterDismiss.current = null;
    setBrowsingFolders(false);
    setQuery("");
    setPhase("closed");
    action?.();
  };

  return (
    <>
      {camera}
      <Pressable
        accessibilityLabel={props.references ? gt`Add` : gt`Add attachment`}
        accessibilityRole="button"
        accessibilityState={{ disabled: props.disabled }}
        className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
        disabled={props.disabled}
        onPress={() => {
          Keyboard.dismiss();
          setPhase("open");
        }}
      >
        <SymbolView
          name="plus"
          size={Math.round((props.size === "large" ? 26 : 20) * scale)}
          weight="regular"
          tintColorClassName="accent-icon"
          type="monochrome"
        />
      </Pressable>
      {phase !== "closed" && (
        <PaneSheet
          isOpen={phase === "open"}
          detents={formSheetDetents(0.5, 0.9)}
          onDismiss={dismissed}
          onNativeDismiss={dismissed}
        >
          <SheetHeader
            presentation="inline"
            title={browsingFolders ? gt`Reference a folder` : gt`Add`}
            onClose={() => close()}
            actions={
              browsingFolders
                ? [
                    {
                      accessibilityLabel: gt`Back`,
                      icon: "chevron.left",
                      onPress: () => {
                        setQuery("");
                        setBrowsingFolders(false);
                      },
                    },
                  ]
                : []
            }
          />
          <ScrollView
            className="flex-1 px-3"
            contentContainerStyle={{ paddingBottom: 24 }}
            keyboardShouldPersistTaps="handled"
          >
            {browsingFolders ? (
              <>
                <TextInput
                  accessibilityLabel={gt`Search folders in the working folder`}
                  placeholder={gt`Search folders in the working folder`}
                  className="mx-2 my-2 rounded-lg bg-grouped-card px-3 py-2 text-foreground"
                  value={query}
                  onChangeText={setQuery}
                />
                {folders.isPending || folders.error || folders.entries.length === 0 ? (
                  <Text
                    accessibilityLiveRegion="polite"
                    className="px-3 py-2 text-sm text-foreground-muted"
                  >
                    {folders.error ?? (folders.isPending ? gt`Searching…` : gt`No folders found`)}
                  </Text>
                ) : (
                  folders.entries.map(({ path }) => (
                    <AddRow
                      key={path}
                      title={path}
                      symbol="folder"
                      onPress={() => close(() => props.references?.onFolder(path))}
                    />
                  ))
                )}
              </>
            ) : (
              <>
                <Text className="px-3 pb-1 text-xs text-foreground-muted">
                  <T>Files and folders</T>
                </Text>
                <AddRow
                  title={props.supportsFiles ? gt`Take Photo or Video` : gt`Take Photo`}
                  symbol="camera"
                  onPress={() => close(() => void props.onPickMedia({ captureMedia }))}
                />
                <AddRow
                  title={gt`Photo Library`}
                  symbol="photo"
                  onPress={() => close(() => void props.onPickMedia("library"))}
                />
                {props.supportsFiles && (
                  <AddRow
                    title={gt`Choose Files`}
                    symbol="folder"
                    onPress={() => close(() => void props.onPickFiles())}
                  />
                )}
                {props.onAddSecret && (
                  <AddRow
                    title={gt`Add Secret`}
                    symbol="lock"
                    onPress={() => close(props.onAddSecret)}
                  />
                )}
                {props.references?.cwd && (
                  <AddRow
                    title={gt`Reference a folder`}
                    symbol="folder"
                    onPress={() => setBrowsingFolders(true)}
                  />
                )}
                {props.references && props.references.plugins.length > 0 && (
                  <>
                    <Text className="px-3 pt-3 pb-1 text-xs text-foreground-muted">
                      <T>Plugins</T>
                    </Text>
                    {props.references.plugins.map((plugin) => (
                      <AddRow
                        key={plugin.id}
                        title={plugin.displayName}
                        description={plugin.description}
                        symbol="square.grid.2x2"
                        iconUrl={plugin.iconUrl}
                        onPress={() => close(() => props.references?.onPlugin(plugin))}
                      />
                    ))}
                  </>
                )}
              </>
            )}
          </ScrollView>
        </PaneSheet>
      )}
    </>
  );
}
