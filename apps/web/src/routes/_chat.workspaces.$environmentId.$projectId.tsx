import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceProjectPage } from "../components/metaProject/WorkspaceProjectPage";

export const Route = createFileRoute("/_chat/workspaces/$environmentId/$projectId")({
  component: WorkspaceProjectRoute,
});

function WorkspaceProjectRoute() {
  const params = Route.useParams();
  return (
    <WorkspaceProjectPage
      projectRef={{
        environmentId: EnvironmentId.make(params.environmentId),
        projectId: ProjectId.make(params.projectId),
      }}
    />
  );
}
