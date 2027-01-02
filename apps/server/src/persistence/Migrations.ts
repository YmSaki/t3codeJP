import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [
    52,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [53, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    54,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    56,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  [57, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [58, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  [59, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  [
    60,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  [61, "PullRequestReviewGuides", () => import("./Migrations/061_PullRequestReviewGuides.ts")],
  [62, "ThreadFailureLookupIndex", () => import("./Migrations/062_ThreadFailureLookupIndex.ts")],
  [63, "DropUnusedV1Projections", () => import("./Migrations/063_DropUnusedV1Projections.ts")],
  [
    64,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  [65, "CodexUsageNativeTurnIndex", () => import("./Migrations/065_CodexUsageNativeTurnIndex.ts")],
  [
    66,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
  ],
  [67, "WebhookDedupe", () => import("./Migrations/067_WebhookDedupe.ts")],
  [68, "ShellStopRequestIndex", () => import("./Migrations/068_ShellStopRequestIndex.ts")],
  [69, "ThreadMessageSearch", () => import("./Migrations/069_ThreadMessageSearch.ts")],
  [70, "PeerLinks", () => import("./Migrations/070_PeerLinks.ts")],
  [71, "PeerLinkFence", () => import("./Migrations/071_PeerLinkFence.ts")],
  [72, "WaitingLinkRequestIndex", () => import("./Migrations/072_WaitingLinkRequestIndex.ts")],
  [73, "ActiveTurnItemIndexes", () => import("./Migrations/073_ActiveTurnItemIndexes.ts")],
  [
    74,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [75, "SubagentDeliveryState", () => import("./Migrations/075_SubagentDeliveryState.ts")],
  [
    76,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
  ],
  [
    77,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/077_RepairBooleanSettledOverride.ts"),
  ],
  [
    78,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/078_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [79, "DelegatedRecoveryIndexes", () => import("./Migrations/079_DelegatedRecoveryIndexes.ts")],
  [80, "ScheduledTaskThreadMode", () => import("./Migrations/080_ScheduledTaskThreadMode.ts")],
  [
    81,
    "ProjectionMessageSearchText",
    () => import("./Migrations/081_ProjectionMessageSearchText.ts"),
  ],
  [82, "TurnItemConversationIndex", () => import("./Migrations/082_TurnItemConversationIndex.ts")],
  [83, "CommandReadIndexes", () => import("./Migrations/083_CommandReadIndexes.ts")],
  [84, "LastExecutedRunIndex", () => import("./Migrations/084_LastExecutedRunIndex.ts")],
  [85, "TurnItemCounts", () => import("./Migrations/085_TurnItemCounts.ts")],
  [86, "QueuedTurnInputIndex", () => import("./Migrations/086_QueuedTurnInputIndex.ts")],
  [
    87,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/087_ProjectionProjectsCustomTitle.ts"),
  ],
  [88, "TurnItemTypeStatusIndex", () => import("./Migrations/088_TurnItemTypeStatusIndex.ts")],
  [89, "ShellThreadReadIndexes", () => import("./Migrations/089_ShellThreadReadIndexes.ts")],
  [90, "AuthConnectDevices", () => import("./Migrations/090_AuthConnectDevices.ts")],
  [91, "AuthConnectDeniedRequests", () => import("./Migrations/091_AuthConnectDeniedRequests.ts")],
  [
    92,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/092_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [93, "ProviderTurnAttemptIndex", () => import("./Migrations/093_ProviderTurnAttemptIndex.ts")],
  [
    94,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/094_TurnItemMessageOrdinalIndex.ts"),
  ],
  [95, "TurnItemInlineWorkOutput", () => import("./Migrations/095_TurnItemInlineWorkOutput.ts")],
  [
    96,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/096_RepairStaleTitleRegeneration.ts"),
  ],
  [97, "IssueTrackerBindings", () => import("./Migrations/097_IssueTrackerBindings.ts")],
  [98, "ActiveShellIndexIndexes", () => import("./Migrations/098_ActiveShellIndexIndexes.ts")],
  [99, "BackgroundRecoveryIndexes", () => import("./Migrations/099_BackgroundRecoveryIndexes.ts")],
  [100, "TurnStartReadIndexes", () => import("./Migrations/100_TurnStartReadIndexes.ts")],
  [101, "DelegatedTaskReadIndexes", () => import("./Migrations/101_DelegatedTaskReadIndexes.ts")],
  [102, "ThreadItemCounts", () => import("./Migrations/102_ThreadItemCounts.ts")],
  [
    103,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/103_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    104,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/104_ProjectionProjectsTrackedFolders.ts"),
  ],
  [105, "TaskFolders", () => import("./Migrations/105_TaskFolders.ts")],
  // Deployed T3CodeJP histories keep these ids, including the shared steps at 120–134.
  [106, "MetaProjects", () => import("./Migrations/106_MetaProjects.ts")],
  [107, "PmOrchestration", () => import("./Migrations/107_PmOrchestration.ts")],
  [108, "Artifacts", () => import("./Migrations/108_Artifacts.ts")],
  [109, "RepoMonitors", () => import("./Migrations/109_RepoMonitors.ts")],
  [110, "Worklog", () => import("./Migrations/110_Worklog.ts")],
  [111, "WebPushSubscriptions", () => import("./Migrations/111_WebPushSubscriptions.ts")],
  [112, "PmDispatchIdempotency", () => import("./Migrations/112_PmDispatchIdempotency.ts")],
  [
    113,
    "AuthPairingCredentialDigests",
    () => import("./Migrations/113_AuthPairingCredentialDigests.ts"),
  ],
  [114, "MetaProjectAppearance", () => import("./Migrations/114_MetaProjectAppearance.ts")],
  [
    115,
    "ProjectionThreadLastExecution",
    () => import("./Migrations/115_ProjectionThreadLastExecution.ts"),
  ],
  [116, "SessionMonitors", () => import("./Migrations/116_SessionMonitors.ts")],
  [
    117,
    "RepoMonitorRuleModelSelection",
    () => import("./Migrations/117_RepoMonitorRuleModelSelection.ts"),
  ],
  [118, "RepoMonitorPendingActions", () => import("./Migrations/118_RepoMonitorPendingActions.ts")],
  [119, "SecretStoreEnvelopeFormat", () => import("./Migrations/119_SecretStoreEnvelopeFormat.ts")],
  [120, "IssueTrackerAccounts", () => import("./Migrations/120_IssueTrackerAccounts.ts")],
  [121, "Workflows", () => import("./Migrations/121_Workflows.ts")],
  [122, "WorkflowSkippedRuns", () => import("./Migrations/122_WorkflowSkippedRuns.ts")],
  [123, "WorkflowRunIndexes", () => import("./Migrations/123_WorkflowRunIndexes.ts")],
  [124, "WorkflowRunTags", () => import("./Migrations/124_WorkflowRunTags.ts")],
  [125, "WorkflowMailSender", () => import("./Migrations/125_WorkflowMailSender.ts")],
  [126, "WorkflowPools", () => import("./Migrations/126_WorkflowPools.ts")],
  [127, "WorkflowRunSubject", () => import("./Migrations/127_WorkflowRunSubject.ts")],
  [128, "WorkflowOpenedRunReceipts", () => import("./Migrations/128_WorkflowOpenedRunReceipts.ts")],
  [129, "WorkflowRunTagIndex", () => import("./Migrations/129_WorkflowRunTagIndex.ts")],
  [
    130,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/130_WorkflowRunReferenceLookup.ts"),
  ],
  [131, "WorkflowRunResultPreviews", () => import("./Migrations/131_WorkflowRunResultPreviews.ts")],
  [132, "PullRequestThreadIndex", () => import("./Migrations/132_PullRequestThreadIndex.ts")],
  [133, "ScheduledRunPromptIndex", () => import("./Migrations/133_ScheduledRunPromptIndex.ts")],
  [
    134,
    "RunRestartContinuationIndex",
    () => import("./Migrations/134_RunRestartContinuationIndex.ts"),
  ],
  // Upstream 106–131 excluding steps already shipped above. From upstream 132 onward the offset is 14.
  [135, "WorktreePathKeyIndex", () => import("./Migrations/135_WorktreePathKeyIndex.ts")],
  [136, "DeferredSlashCommandIndex", () => import("./Migrations/136_DeferredSlashCommandIndex.ts")],
  [137, "AgentFeedback", () => import("./Migrations/137_AgentFeedback.ts")],
  [138, "SupersededRunAttemptIndex", () => import("./Migrations/138_SupersededRunAttemptIndex.ts")],
  [139, "LayoutCommandApprovals", () => import("./Migrations/139_LayoutCommandApprovals.ts")],
  [140, "ForkHistoryMembership", () => import("./Migrations/140_ForkHistoryMembership.ts")],
  [
    141,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/141_PeerLinkReachabilityErrors.ts"),
  ],
  [142, "AgentFeedbackErrorCode", () => import("./Migrations/142_AgentFeedbackErrorCode.ts")],
  [
    143,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/143_ScheduledTaskPendingOutcome.ts"),
  ],
  [144, "PendingSettleScripts", () => import("./Migrations/144_PendingSettleScripts.ts")],
  [145, "CleanMessageSearchIndex", () => import("./Migrations/145_CleanMessageSearchIndex.ts")],
  [
    146,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/146_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    147,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/147_StripStoredToolOutputImageBytes.ts"),
  ],
  [
    148,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/148_RefreshLinkLabelSearchText.ts"),
  ],
  [149, "ScheduledTaskGateScript", () => import("./Migrations/149_ScheduledTaskGateScript.ts")],
  [
    150,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/150_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [151, "EffectClaimIndex", () => import("./Migrations/151_EffectClaimIndex.ts")],
  [
    152,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/152_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    153,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/153_TurnItemFoldPlanningIndexes.ts"),
  ],
  [154, "LimitRecoveryWakeIndex", () => import("./Migrations/154_LimitRecoveryWakeIndex.ts")],
  [155, "PendingHandoffIndex", () => import("./Migrations/155_PendingHandoffIndex.ts")],
  [156, "ThreadWorktreeLookupIndex", () => import("./Migrations/156_ThreadWorktreeLookupIndex.ts")],
  [157, "IssueThreadIndex", () => import("./Migrations/157_IssueThreadIndex.ts")],
  [158, "ScheduledTaskSendMode", () => import("./Migrations/158_ScheduledTaskSendMode.ts")],
  [
    159,
    "SubagentResultTransferIndex",
    () => import("./Migrations/159_SubagentResultTransferIndex.ts"),
  ],
  [160, "EffectOutboxPruneIndex", () => import("./Migrations/160_EffectOutboxPruneIndex.ts")],
  [161, "WorkflowStepThreadIndex", () => import("./Migrations/161_WorkflowStepThreadIndex.ts")],
  [162, "HomeWidgets", () => import("./Migrations/162_HomeWidgets.ts")],
  [
    163,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/163_HomeWidgetInlineWorkOutput.ts"),
  ],
  [164, "ActiveThreadGroupIndex", () => import("./Migrations/164_ActiveThreadGroupIndex.ts")],
  [165, "WebhookTaskDueIndex", () => import("./Migrations/165_WebhookTaskDueIndex.ts")],
  [166, "GuestShareLookupIndex", () => import("./Migrations/166_GuestShareLookupIndex.ts")],
  [167, "RunUpdatedEventIndex", () => import("./Migrations/167_RunUpdatedEventIndex.ts")],
  [
    168,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/168_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [169, "WorkflowExpiryIndexes", () => import("./Migrations/169_WorkflowExpiryIndexes.ts")],
  [170, "WorkflowRunningStepIndex", () => import("./Migrations/170_WorkflowRunningStepIndex.ts")],
  [171, "FreshContextRunIndex", () => import("./Migrations/171_FreshContextRunIndex.ts")],
  [
    172,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/172_WorkflowRunsParentWaitIndex.ts"),
  ],
  [173, "LiveRunForkIndex", () => import("./Migrations/173_LiveRunForkIndex.ts")],
  [
    174,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/174_ProjectSettledThreadsIndex.ts"),
  ],
  [
    175,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/175_TimelineHistoryReadIndexes.ts"),
  ],
  [
    176,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/176_LegacyCommandReceiptsIndex.ts"),
  ],
  [177, "ThreadMessageCjkSearch", () => import("./Migrations/177_ThreadMessageCjkSearch.ts")],
  [
    178,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/178_ProviderThreadNativeIdIndex.ts"),
  ],
  [179, "ProviderTurnUsageIndex", () => import("./Migrations/179_ProviderTurnUsageIndex.ts")],
  [
    180,
    "PendingMergeBackTransferIndex",
    () => import("./Migrations/180_PendingMergeBackTransferIndex.ts"),
  ],
  [181, "RemoteDelegatedTaskIndex", () => import("./Migrations/181_RemoteDelegatedTaskIndex.ts")],
  [182, "TurnPlanningIndexes", () => import("./Migrations/182_TurnPlanningIndexes.ts")],
  [183, "LiveWindowReadIndexes", () => import("./Migrations/183_LiveWindowReadIndexes.ts")],
  [184, "TaskFolderBaseBranch", () => import("./Migrations/184_TaskFolderBaseBranch.ts")],
  [
    185,
    "DeletedThreadWorktreeIndex",
    () => import("./Migrations/185_DeletedThreadWorktreeIndex.ts"),
  ],
  [
    186,
    "PullRequestWatchCandidateIndex",
    () => import("./Migrations/186_PullRequestWatchCandidateIndex.ts"),
  ],
  [187, "RemoteResultIndex", () => import("./Migrations/187_RemoteResultIndex.ts")],
  [188, "DeletedThreadIndex", () => import("./Migrations/188_DeletedThreadIndex.ts")],
  [189, "RunProviderInstanceIndex", () => import("./Migrations/189_RunProviderInstanceIndex.ts")],
  [190, "WorkflowStepThreadIndexes", () => import("./Migrations/190_WorkflowStepThreadIndexes.ts")],
  [
    191,
    "ProviderAutoUpdateReleases",
    () => import("./Migrations/191_ProviderAutoUpdateReleases.ts"),
  ],
  [192, "ScheduledTaskCreatedFrom", () => import("./Migrations/192_ScheduledTaskCreatedFrom.ts")],
  [193, "ContextHandoffWindowIndex", () => import("./Migrations/193_ContextHandoffWindowIndex.ts")],
  [
    194,
    "ScopedMessageSearchThreadTriggers",
    () => import("./Migrations/194_ScopedMessageSearchThreadTriggers.ts"),
  ],
  [195, "RefreshEscapeSearchText", () => import("./Migrations/195_RefreshEscapeSearchText.ts")],
  [196, "WorkflowStepMessage", () => import("./Migrations/196_WorkflowStepMessage.ts")],
  [
    197,
    "DeletedThreadCleanupClaims",
    () => import("./Migrations/197_DeletedThreadCleanupClaims.ts"),
  ],
  [
    198,
    "LatestAuthoredMessageIndex",
    () => import("./Migrations/198_LatestAuthoredMessageIndex.ts"),
  ],
  [199, "FewerEventIndexWrites", () => import("./Migrations/199_FewerEventIndexWrites.ts")],
  [200, "ResumingMessageIndex", () => import("./Migrations/200_ResumingMessageIndex.ts")],
  [
    201,
    "RunningNativeSubagentIndex",
    () => import("./Migrations/201_RunningNativeSubagentIndex.ts"),
  ],
  [
    202,
    "RefreshMultilineInlineCodeSearchText",
    () => import("./Migrations/202_RefreshMultilineInlineCodeSearchText.ts"),
  ],
  [
    203,
    "SharedSessionSubagentIndexes",
    () => import("./Migrations/203_SharedSessionSubagentIndexes.ts"),
  ],
  [204, "LaunchNotices", () => import("./Migrations/204_LaunchNotices.ts")],
  [205, "SubagentThreadIndex", () => import("./Migrations/205_SubagentThreadIndex.ts")],
  [206, "WorklogPeerSync", () => import("./Migrations/206_WorklogPeerSync.ts")],
  [207, "PmWorkPlans", () => import("./Migrations/207_PmWorkPlans.ts")],
  [208, "PmWorklog", () => import("./Migrations/208_PmWorklog.ts")],
  [209, "PmWorkReservations", () => import("./Migrations/209_PmWorkReservations.ts")],
  [210, "PmWorkPreparation", () => import("./Migrations/210_PmWorkPreparation.ts")],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 68, 69, 72, 73, 81, 82, 85, 86, 88, 92, 94, 95, 99, 145, 147, 148, 153, 163, 167,
  175, 177, 179, 182, 195, 198, 199, 200, 202,
]);

// The newest migration that can outlast the fixed 30-minute deadline of older service launchers on
// a large database. Under one, a remote update refuses a large database with it pending. Move this
// to a newer migration that rebuilds indexes over every turn item, event, or message.
export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 153;

// Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
export const migrationPrefetchBytes = (availableBytes: number) => Math.floor(availableBytes * 0.75);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 134 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor(migrationPrefetchBytes(available()) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

/** Recorded before the secret store changes format, so the service preflight refuses older builds. */
export const SECRET_STORE_FORMAT_MIGRATION_ID = 119;

export const isMigrationRecorded = Effect.fn("isMigrationRecorded")(function* (id: number) {
  const sql = yield* SqlClient.SqlClient;
  const name = migrationEntries.find(([entryId]) => entryId === id)?.[1] ?? "";
  const rows = yield* sql`
    SELECT 1 FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}
  `;
  return rows.length > 0;
});

/**
 * With `synchronous = NORMAL` a WAL commit can roll back on power loss. A complete checkpoint
 * syncs the WAL and the database file, so what it reports as committed survives.
 */
export const checkpointDatabase = Effect.fn("checkpointDatabase")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const checkpoint = sql<{
    readonly busy: number;
    readonly log: number;
    readonly checkpointed: number;
  }>`PRAGMA wal_checkpoint(FULL)`.pipe(
    Effect.map(([result]) => result ?? { busy: 1, log: 0, checkpointed: 0 }),
  );
  let result = yield* checkpoint;
  // While another connection checkpoints, SQLite reports busy with log -1 at once and ignores
  // busy_timeout. Wait out that lock in real time, as busy_timeout would, and not on Effect's clock.
  for (let waited = 0; result.busy === 1 && result.log === -1 && waited < 5000; waited += 25) {
    yield* Effect.callback<void>((resume) => {
      // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- An SQLite lock held by another connection.
      const timer = setTimeout(() => resume(Effect.void), 25);
      return Effect.sync(() => clearTimeout(timer));
    });
    result = yield* checkpoint;
  }
  return { ...result, complete: result.busy === 0 && result.log === result.checkpointed };
});

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// Upstream 106–117, in the order in which the supported import source applied them.
const upstream117Ids: ReadonlyArray<number> = [
  135, 136, 137, 120, 121, 138, 139, 122, 123, 124, 140, 125,
];
const upstream117Head = 140;

function matchesUpstream117(rows: ReadonlyArray<MigrationRow>) {
  return (
    rows.length === upstream117Ids.length &&
    rows.every(
      ({ id, name }, index) =>
        id === 106 + index && name === manifestNames.get(upstream117Ids[index]!),
    )
  );
}

const checkUpstreamSchema = Effect.fn("checkUpstreamSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const missing = yield* sql<{ readonly name: string }>`
    WITH required(type, name) AS (VALUES
      ('table', 'agent_feedback'),
      ('table', 'issue_tracker_accounts'),
      ('table', 'layout_command_approvals'),
      ('table', 'workflow_steps'),
      ('table', 'workflow_waits'),
      ('table', 'workflow_marks'),
      ('table', 'workflow_signals'),
      ('table', 'workflow_triggers'),
      ('table', 'workflow_hooks'),
      ('table', 'workflow_store'),
      ('table', 'workflow_run_references'),
      ('index', 'orchestration_v2_projection_threads_worktree_path_key_idx'),
      ('index', 'orchestration_v2_projection_messages_deferred_command_idx'),
      ('index', 'orchestration_v2_projection_run_attempts_superseded_idx'),
      ('index', 'workflow_runs_skipped'),
      ('index', 'workflow_runs_status_started'),
      ('index', 'workflow_runs_listed'),
      ('index', 'workflow_runs_unfinished'),
      ('index', 'agent_feedback_run_idx'),
      ('index', 'workflow_runs_parent'),
      ('index', 'workflow_runs_key'),
      ('index', 'workflow_runs_unpruned'),
      ('index', 'workflow_waits_key'),
      ('index', 'workflow_mail_address')
    )
    SELECT type,name FROM required EXCEPT SELECT type,name FROM sqlite_master
  `;
  if (missing.length > 0) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `Incomplete upstream 117 database schema: missing ${missing[0]!.name}.`,
    });
  }
  yield* sql`SELECT account_id FROM issue_tracker_bindings LIMIT 0`;
  yield* sql`SELECT tags_json FROM workflow_runs LIMIT 0`;
  yield* sql`SELECT sender_json FROM workflow_mail LIMIT 0`;
  yield* sql`SELECT fork_run_ids_json FROM orchestration_v2_projection_threads LIMIT 0`;
});

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  if (
    recorded.length === 117 &&
    matchesUpstream117(recorded.slice(105)) &&
    recorded
      .slice(0, 105)
      .every(({ id, name }, index) => id === index + 1 && manifestNames.get(id) === name)
  ) {
    return { history: recorded, latest: 105, preview: false, upstream: true };
  }
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded, upstream: false };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('effect_sql_migrations','t3codejp_upstream_migrations')
  `;
  const archived = tables.some(({ name }) => name === "t3codejp_upstream_migrations");
  if (archived && tables.length !== 2) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: "Orphaned upstream migration archive.",
    });
  }
  const recorded =
    tables.length === 0
      ? []
      : yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  if (recorded.length === 0) {
    const existing = yield* sql`
      SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name IN ('orchestration_events', 'orchestration_v2_events',
        'agent_feedback', 'layout_command_approvals')
      LIMIT 1
    `;
    if (archived || existing.length > 0) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: "Existing database tables without matching migration history.",
      });
    }
    return { latest: 0, preview: false, importRequired: false };
  }
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  if (archived) {
    const saved =
      yield* sql<MigrationRow>`SELECT migration_id AS id, name FROM t3codejp_upstream_migrations ORDER BY migration_id`;
    if (
      result.latest < 134 ||
      (result.latest > 134 && result.latest < upstream117Head) ||
      !matchesUpstream117(saved)
    ) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: "Inconsistent upstream migration archive.",
      });
    }
  }
  if (result.upstream || (archived && result.latest === 134)) {
    if (throughId !== undefined && throughId < upstream117Head) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: "Cannot partially import upstream 117.",
      });
    }
    yield* checkUpstreamSchema();
    return { latest: result.latest, preview: false, importRequired: true };
  }
  if (result.latest < upstream117Head && (throughId ?? BUILD_MIGRATION_HEAD) >= 135) {
    const unrecorded = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND (
        (name = 'agent_feedback' AND ${result.latest} < 137) OR
        (name = 'layout_command_approvals' AND ${result.latest} < 139)
      )
      UNION ALL
      SELECT name FROM pragma_table_info('orchestration_v2_projection_threads') WHERE name = 'fork_run_ids_json'
    `;
    if (unrecorded.length > 0) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: "Upstream schema without matching migration history.",
      });
    }
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview, importRequired: false };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const importUpstream117 = Effect.fn("importUpstream117")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { latest, importRequired } = yield* checkMigrations();
      if (!importRequired) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Migration history changed before import.",
        });
      }
      if (latest === 105) {
        yield* sql`CREATE TABLE t3codejp_upstream_migrations AS SELECT * FROM effect_sql_migrations WHERE migration_id >= 106`;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 106`;
      }
      const converted: Array<readonly [number, string]> = [];
      for (const [id, name, load] of migrationEntries) {
        if (id <= latest || id > upstream117Head) continue;
        if (!upstream117Ids.includes(id)) {
          const migration = yield* Effect.promise(load);
          yield* migration.default.pipe(
            Effect.mapError(
              (cause) =>
                new Migrator.MigrationError({
                  cause,
                  kind: "Failed",
                  message: `Migration "${id}_${name}" failed`,
                }),
            ),
          );
        }
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
        converted.push([id, name]);
      }
      return converted;
    }),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest, preview, importRequired } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latest < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const imported = importRequired ? yield* importUpstream117() : [];
  const latestRecordedId = imported.at(-1)?.[0] ?? latest;
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [
    ...previewMigrations,
    ...imported,
  ];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 &&
      pending.some(([id]) => id === 153 || id === 163 || id === 167 || id === 199)
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
