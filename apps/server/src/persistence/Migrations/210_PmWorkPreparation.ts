import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pm_work_preparations (
      parent_thread_id TEXT PRIMARY KEY NOT NULL,
      command_id TEXT UNIQUE NOT NULL,
      request_hash TEXT NOT NULL,
      launch_id TEXT UNIQUE NOT NULL,
      revision INTEGER NOT NULL,
      base_commit TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      worktree_path TEXT UNIQUE NOT NULL,
      ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0,1))
    )
  `;
  // Ordinary creates cannot set lineage. EventSink already checks that a deleted source's run
  // is still shown by a live fork inside this transaction.
  yield* sql`
    CREATE TRIGGER pm_reserved_thread AFTER INSERT ON orchestration_events
    WHEN NEW.aggregate_kind = 'thread' AND NEW.event_type IN ('thread.created','thread.metadata-updated')
      AND EXISTS (SELECT 1 FROM pm_work_reservations)
      -- Replay can store opaque payloads. A reserved parent must still pass the checks below.
      AND CASE WHEN json_valid(NEW.payload_json) THEN 1
        WHEN EXISTS (
          SELECT 1 FROM pm_work_reservations r WHERE r.parent_thread_id = NEW.stream_id
            AND r.version = (SELECT MAX(version) FROM pm_work_reservations
              WHERE pm_thread_id = r.pm_thread_id AND plan_id = r.plan_id AND wp_id = r.wp_id)
        ) THEN RAISE(ABORT, 'Reserved work package')
        ELSE 0 END
    BEGIN
      SELECT RAISE(ABORT, 'Reserved work package')
      WHERE EXISTS (
        SELECT 1 FROM pm_work_reservations r
        LEFT JOIN pm_work_preparations p USING (parent_thread_id)
        WHERE (r.parent_thread_id = NEW.stream_id
          OR r.branch = json_extract(NEW.payload_json,'$.branch')
          OR r.parent_thread_id = (SELECT parent_thread_id FROM pm_work_preparations
               WHERE worktree_path = json_extract(NEW.payload_json,'$.worktreePath')))
        AND r.version = (SELECT MAX(version) FROM pm_work_reservations
          WHERE pm_thread_id = r.pm_thread_id AND plan_id = r.plan_id AND wp_id = r.wp_id)
        AND NOT (
          r.project_id IS json_extract(NEW.payload_json,'$.projectId')
          AND p.worktree_path IS json_extract(NEW.payload_json,'$.worktreePath')
          AND (
            (p.ready IS 1 AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads source
              WHERE source.thread_id = CASE NEW.event_type WHEN 'thread.metadata-updated' THEN NEW.stream_id
                ELSE json_extract(NEW.payload_json,'$.lineage.parentThreadId') END
                AND source.project_id = r.project_id
                AND json_extract(source.payload_json,'$.worktreePath') = p.worktree_path
                AND ((NEW.event_type = 'thread.metadata-updated' AND source.deleted_at IS NULL)
                  OR (NEW.event_type = 'thread.created' AND NEW.stream_id <> r.parent_thread_id
                    AND json_extract(source.payload_json,'$.branch') IS json_extract(NEW.payload_json,'$.branch')
                    AND CASE json_extract(NEW.payload_json,'$.lineage.relationshipToParent')
                      WHEN 'subagent' THEN source.deleted_at IS NULL
                        AND json_extract(NEW.payload_json,'$.forkedFrom.type') = 'node'
                        AND json_extract(NEW.payload_json,'$.forkedFrom.nodeId') IS NOT NULL
                      WHEN 'fork' THEN source.deleted_at IS NULL OR (
                        json_extract(NEW.payload_json,'$.forkedFrom.type') = 'run'
                        AND json_extract(NEW.payload_json,'$.forkedFrom.threadId') = source.thread_id
                        AND json_extract(NEW.payload_json,'$.forkedFrom.runId') IS NOT NULL)
                    END))
            ))
            -- A delegated child's first message updates it before its projection is written.
            OR (NEW.event_type = 'thread.metadata-updated' AND p.ready IS 1 AND EXISTS (
              SELECT 1 FROM orchestration_events created
              WHERE created.aggregate_kind = 'thread' AND created.stream_id = NEW.stream_id
                AND created.command_id = NEW.command_id AND created.event_type = 'thread.created'
                AND json_extract(created.payload_json,'$.projectId') = r.project_id
                AND json_extract(created.payload_json,'$.worktreePath') = p.worktree_path
                AND json_extract(created.payload_json,'$.branch') IS json_extract(NEW.payload_json,'$.branch')
            ))
            OR (NEW.event_type = 'thread.created' AND p.ready IS 0 AND p.launch_id IS NEW.command_id
              AND r.parent_thread_id IS NEW.stream_id AND r.branch IS json_extract(NEW.payload_json,'$.branch')
              AND EXISTS (
                SELECT 1 FROM pm_thread_configs c JOIN orchestration_v2_projection_threads t
                  ON c.thread_id = t.thread_id JOIN projection_projects j ON t.project_id = j.project_id
                WHERE c.thread_id = r.pm_thread_id AND c.role = 'pm' AND c.kill_switch_active = 0
                  AND t.deleted_at IS NULL AND t.archived_at IS NULL AND j.project_id = r.project_id
                  AND j.workspace_root = p.workspace_root AND j.archived_at IS NULL AND j.deleted_at IS NULL
                  AND json_array_length(j.tracked_folders_json) = 0
                  AND p.revision = (SELECT MAX(revision) FROM pm_work_plan_revisions
                    WHERE pm_thread_id = r.pm_thread_id AND plan_id = r.plan_id)
                  AND NOT EXISTS (SELECT 1 FROM pm_worklog_links l
                    LEFT JOIN orchestration_v2_projection_runs a ON l.run_id = a.run_id
                    WHERE l.pm_thread_id = r.pm_thread_id AND l.plan_id = r.plan_id AND l.wp_id = r.wp_id
                      AND (a.status IS NULL OR a.status NOT IN ('completed','interrupted','failed','cancelled','rolled_back')))
              ))
          )
        )
      );
      UPDATE pm_work_preparations SET ready = 1
      WHERE NEW.event_type = 'thread.created' AND parent_thread_id = NEW.stream_id AND launch_id = NEW.command_id;
    END
  `;
});
