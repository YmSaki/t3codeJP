import { MetaProjectId } from "@t3tools/contracts";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";

import { MetaProjectDashboard } from "../components/metaProject/MetaProjectDashboard";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { usePrimaryEnvironmentId } from "../state/environments";
import { openRepository } from "../state/repositoryNavigation";

function WorkspaceMetaProjectRouteComponent() {
  const params = Route.useParams();
  const navigate = useNavigate();
  const router = useRouter();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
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
      onOpenProject={(ref) =>
        void openRepository(ref, {
          openThread: ({ environmentId, threadId }) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId },
            }),
          newThread: (projectRef) => void handleNewThread(projectRef),
          subscribeNavigation: (invalidate) => router.subscribe("onBeforeNavigate", invalidate),
        })
      }
      onDeleted={() => {
        void navigate({ to: "/" });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/workspace/$metaProjectId")({
  component: WorkspaceMetaProjectRouteComponent,
});
