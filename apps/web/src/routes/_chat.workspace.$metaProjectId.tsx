import { MetaProjectId } from "@t3tools/contracts/metaProject";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";

import { MetaProjectDashboard } from "../components/metaProject/MetaProjectDashboard";
import { usePrimaryEnvironmentId } from "../state/environments";
import { openRepository } from "../state/repositoryNavigation";

function WorkspaceMetaProjectRouteComponent() {
  const params = Route.useParams();
  const navigate = useNavigate();
  const router = useRouter();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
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
      onOpenProject={(ref) => void openRepository(ref, router)}
      onDeleted={() => {
        void navigate({ to: "/" });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/workspace/$metaProjectId")({
  component: WorkspaceMetaProjectRouteComponent,
});
