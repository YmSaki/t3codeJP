import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createProfileDialog } from "@t3tools/client-runtime/state/orchestration";
import type { ScopedAgentProfile } from "@t3tools/contracts/agentProfile";
import { CommandId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useContext, useState } from "react";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useGT } from "gt-react-native";
import { Modal, ScrollView, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { uuidv4 } from "../../lib/uuid";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

export function AgentProfileDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly draftKey: string;
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: ModelSelection;
  readonly onCreated: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { environmentId, projectId, runtimeMode } = props;
  const registry = useContext(RegistryContext);
  const [dialog] = useState(() =>
    createProfileDialog(registry, orchestrationEnvironment, {
      environmentId,
      projectId,
      runtimeMode,
      draftKey: props.draftKey,
      creationSource: "mobile",
    }),
  );
  const { phase, profiles, problem, selected } = useAtomValue(dialog.state);
  const permitted = useAtomValue(
    orchestrationEnvironment.launchProfileThread.permissionAtom(environmentId),
  );
  if (!permitted) return null;
  const { close, open } = dialog;
  const select = (item: ScopedAgentProfile) =>
    dialog.select(item, props.modelSelection, CommandId.make(uuidv4()));
  const start = async () => {
    const threadId = await dialog.start();
    if (!threadId) return;
    props.onCreated(threadId);
  };
  const profile = selected?.preview.profile;
  const error =
    problem === "list"
      ? gt`Could not load profiles. Check the connection and permissions.`
      : problem === "preview"
        ? gt`Profile unavailable. Check the file and choose a supported Codex model.`
        : problem === "launch"
          ? gt`Could not confirm the launch. Check your threads before retrying or review the profile again.`
          : null;
  const scope = (value: ScopedAgentProfile) => (value.scope === "user" ? gt`User` : gt`Project`);
  const loading = phase === "loading";
  const starting = phase === "starting";

  return (
    <>
      <Button
        size="compact"
        tone="text"
        label={gt`New thread from profile`}
        onPress={() => void open()}
      />
      <Modal visible={phase !== "closed"} onRequestClose={close} animationType="slide">
        <SafeAreaProvider>
          <SafeAreaView style={{ flex: 1 }} className="bg-screen">
            <View className="flex-1 gap-3 p-4">
              <Text className="text-xl font-t3-medium">
                {profile ? gt`Review agent profile` : gt`New thread from profile`}
              </Text>
              <ScrollView>
                <View className="gap-3">
                  <Text>{gt`Create a separate, empty thread. Your draft stays here.`}</Text>
                  <Text className="text-xs text-foreground-muted">
                    {environmentId} · {props.projectRoot}
                  </Text>
                  {error ? (
                    <Text accessibilityRole="alert" className="text-danger">
                      {error}
                    </Text>
                  ) : null}
                  {loading ? (
                    <Text>{gt`Loading…`}</Text>
                  ) : profile ? (
                    <>
                      <Text className="text-lg font-t3-medium">
                        {profile.name} · {scope(profile)}
                      </Text>
                      {profile.description ? <Text>{profile.description}</Text> : null}
                      <Text>
                        {gt`Model`} · {profile.driverKind} · {profile.modelSelection.instanceId} ·{" "}
                        {profile.modelSelection.model}
                      </Text>
                      {profile.modelSelection.options?.map(({ id, value }) => (
                        <Text key={id}>
                          {id} · {String(value)}
                        </Text>
                      ))}
                      <Text>
                        {gt`Permissions`} · {runtimeMode}
                      </Text>
                      <Text className="font-t3-medium">{gt`Instructions`}</Text>
                      <Text selectable className="rounded-xl bg-secondary p-3">
                        {profile.instructions}
                      </Text>
                      <Text className="text-sm text-foreground-muted">{gt`This thread keeps the instructions and model. Project and PM rules and permissions still apply.`}</Text>
                    </>
                  ) : profiles.length === 0 && !error ? (
                    <Text>{gt`No valid profiles found. Add a Markdown file in agents/ under T3 home or .t3codejp/agents/ in this project.`}</Text>
                  ) : (
                    profiles.map((item) => (
                      <Button
                        fullWidth
                        key={item.scope + ":" + item.name}
                        onPress={() => void select(item)}
                        label={item.name + " · " + scope(item)}
                      />
                    ))
                  )}
                </View>
              </ScrollView>
              {profile ? (
                <Button
                  fullWidth
                  tone="primary"
                  loading={starting}
                  label={gt`Confirm and create thread`}
                  onPress={() => void start()}
                />
              ) : null}
              <Button fullWidth disabled={starting} label={gt`Cancel`} onPress={close} />
            </View>
          </SafeAreaView>
        </SafeAreaProvider>
      </Modal>
    </>
  );
}
