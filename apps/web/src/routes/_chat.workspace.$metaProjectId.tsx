import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { MetaProjectId } from "@t3tools/contracts";
import { createFileRoute, useNavigate } from "@tanstack/react-router";

import { MetaProjectDashboard } from "../components/metaProject/MetaProjectDashboard";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { resolveRepositoryNavigationTarget } from "../sidebarMetaProject.logic";
import { useQuietThreadShells } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";

function WorkspaceMetaProjectRouteComponent() {
  const params = Route.useParams();
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const threads = useQuietThreadShells();
  const handleNewThread = useNewThreadHandler();
  const metaProjectId = MetaProjectId.make(params.metaProjectId);

  return (
    <MetaProjectDashboard
      environmentId={primaryEnvironmentId}
      metaProjectId={metaProjectId}
      onOpenThread={({ environmentId, threadId }) => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId },
        });
      }}
      onOpenProject={({ environmentId, projectId }) => {
        const threadId = resolveRepositoryNavigationTarget(threads, { environmentId, projectId });
        if (threadId === null) {
          void handleNewThread(scopeProjectRef(environmentId, projectId));
          return;
        }
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId },
        });
      }}
      onDeleted={() => {
        void navigate({ to: "/" });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/workspace/$metaProjectId")({
  component: WorkspaceMetaProjectRouteComponent,
});
