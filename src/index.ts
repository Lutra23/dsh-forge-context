/**
 * `@dsh-external/dsh-forge-context` — agent-authored context compaction for the
 * DSH forge preset.
 *
 * The default export is the plugin itself, mirroring how
 * `@deepseek-ai/dsh-compaction-basic` exports its backend: the kernel's own
 * contract allows exactly one `ctx.compaction` owner per context, and the
 * blueprint fixes "只设一个压缩服务所有者", so the forge preset mounts THIS
 * class in place of the stock backend rather than alongside it.
 *
 * Mounting both would not merely be redundant — the second registration loses,
 * and which one loses is not something the design should leave to load order.
 *
 * CC01 ships the commit path only: admission, idempotence, the engine seam and
 * the receipt. The model-facing tools (`forge_context *`) and the state
 * adapters belong to CC02-CC04.
 */

export { ForgeCompactionEngine, ForgeCompactionEngine as default } from './compaction/engine.js';
export type { AuthoredSummary } from './compaction/engine.js';

export { commitCompaction } from './compaction/transaction.js';
export type {
  CompressionReceipt,
  CompactionRequestInput,
  DurabilityState,
  ReceiptStatus,
  TransactionDeps,
} from './compaction/transaction.js';

export { admitCandidate, admitVerdict, firstShadowableIndex, isSystemHead } from './compaction/admission.js';
export type { AdmissionRefusal, AdmissionVerdict, AdmittedSpan, CandidateSpan } from './compaction/admission.js';

export {
  classifyOperation,
  encodeLedgerPayload,
  hashRequest,
  readLedger,
} from './compaction/idempotence.js';
export type { CompactionRequest, LedgerEntry, OperationState } from './compaction/idempotence.js';

export {
  ForgeContextError,
  classifyKnownError,
  isAbortError,
  mayHaveWritten,
} from './compaction/errors.js';
export type { ForgeContextErrorCode, ForgeContextErrorInit, NextAction } from './compaction/errors.js';

// ── CC02: state adapters and protection ────────────────────────────────────
export {
  absent,
  describeField,
  forgeExtension,
  known,
  readContextSnapshot,
  surfaceHashOf,
  unavailable,
} from './state/snapshot.js';
export type {
  ContextSnapshot,
  Field,
  ForgeBinding,
  MemoBinding,
  MirroredTodo,
} from './state/snapshot.js';

export {
  computeProtection,
  spansProtected,
  staleAgainstSurface,
  staleAgainstUserInput,
} from './state/protection.js';
export type { ProtectionEntry, ProtectionOptions, ProtectionReason, ProtectionSet } from './state/protection.js';

export {
  candidateDataDirs,
  handshake,
  readForgeLiveState,
  readManifest,
  supportsContextSnapshot,
} from './state/forge-adapter.js';
export type {
  EngineCapabilities,
  EngineManifest,
  ForgeAdapterOptions,
  ForgeLiveState,
  Handshake,
} from './state/forge-adapter.js';

export {
  assessEvidence,
  buildStageIndex,
  dependencies,
  falselyCompleted,
  haltedPreserved,
} from './state/stage.js';
export type {
  EvidenceAssessment,
  EvidenceRef,
  EvidenceValidity,
  StageClass,
  StageIndex,
  StageItem,
} from './state/stage.js';

// ── CC03: original-text search and paging ──────────────────────────────────
export { blockById, buildBlockIndex, corpusHashOf, logVersionChanged, readLogVersion } from './history/blocks.js';
export type { Block, BlockIndex, BlockKind, LogVersion, SourceRef } from './history/blocks.js';

export { extractContent, joinParts, readAttachmentRef, sliceSafe, snapEnd, snapStart } from './history/text.js';
export type { AttachmentRef, ExtractedContent, TextPart } from './history/text.js';

export {
  DEFAULT_MAX_BLOCKS,
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_TOKENS,
  PAGE_CHAR_BUDGET,
  approxTokens,
  readAll,
  readPage,
} from './history/read.js';
export type { ReadCursor, ReadItem, ReadPage, ReadRequest, StopReason, TokenEstimator } from './history/read.js';

export { CorpusCache, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, parseQuery, searchSession } from './history/search.js';
export type { SearchHit, SearchPage } from './history/search.js';

export {
  attachmentPath,
  defaultAttachmentRoot,
  parseContentAddress,
  resolveAttachment,
  summarizeAttachments,
} from './history/attachments.js';
export type { AttachmentResolution, AttachmentState, AttachmentSummary } from './history/attachments.js';

// ── User messages: the enumeration the caller used to reconstruct by hand ───
export {
  DEFAULT_USER_MESSAGE_LIMIT,
  MAX_USER_MESSAGE_LIMIT,
  USER_MESSAGE_EXCERPT_CHARS,
  USER_MESSAGE_FLOOR_CHARS,
  USER_MESSAGE_LIST_CHARS,
  USER_MESSAGE_PAGE_CHARS,
  USER_MESSAGE_SPAN_CHARS,
  USER_MESSAGE_SPAN_FLOOR_CHARS,
  isRealUserEvent,
  readSpanUserMessages,
  readUserMessages,
} from './history/users.js';
export type {
  UserMessage,
  UserMessageBudget,
  UserMessageList,
  UserMessageOptions,
  UserMessageOrder,
  UserMessageSpanView,
} from './history/users.js';

// ── CC04: forge_context tools and the structured summary ───────────────────
export {
  MAX_SUMMARY_CHARS,
  MIN_GAIN_RATIO,
  MIN_GAIN_TOKENS,
  SUMMARY_SCHEMA_VERSION,
  estimateGain,
  extractHardTokenEntries,
  extractHardTokens,
  normalisePathToken,
  reviewSummary,
  serializeHardTokenBlock,
  serializeSummary,
  spanHash,
  summaryBlockId,
  throwIfRefused,
} from './summary.js';
export type {
  GainEstimate,
  HardTokenEntry,
  HardTokenLabel,
  PinnedRequest,
  RequirementOrigin,
  ReviewContext,
  SummaryBlock,
  SummaryDraft,
  SummaryEvidenceRef,
  SummaryPinned,
  SummaryRefusal,
  SummaryRequirement,
  SummaryReview,
  SummaryTaskRef,
} from './summary.js';
export {
  DEFAULT_CANDIDATE_LIMIT,
  MAX_CANDIDATE_LIMIT,
  MIN_SUBSTANTIVE_USER_CHARS,
  SUMMARY_BUDGET_RATIO,
  NoGainMemory,
  PinStore,
  compactWithSummary,
  compactBatchWithSummaries,
  compactOutcomeView,
  readCompressionReceipt,
  readSpanUserInput,
  resolveCompactParams,
  MAX_COMPACT_BATCH,
  previewCompaction,
  computeSnapshotId,
  computeSpanId,
  issuedCandidate,
  createNoGainMemory,
  createPinStore,
  listCandidates,
  statusReport,
} from './tools.js';
export { queueCompressionCleanup, cleanupCompressionExchange } from './exchange-cleanup.js';
export type {
  CandidateClassification,
  CandidateList,
  CandidateOptions,
  CompactDeps,
  CompactOutcome,
  CompactParams,
  OpenObjectives,
  PinEntry,
  PinResult,
  PressureReading,
  SpanCandidate,
  SpanStageRef,
  StatusOptions,
  StatusReport,
  UserSpanReading,
} from './tools.js';

// ── CC05: forge_blueprint reading and revision ──────────────────────────────
export {
  DEFAULT_READ_BUDGET,
  SUMMARY_TOKEN_BUDGET,
  WORK_PACKAGE_TOKEN_BUDGET,
  BlueprintVault,
  blueprintOutline,
  createBlueprintVault,
  digestOf,
  digestStale,
  parseBlueprint,
  readBlueprint,
  revisionRefusals,
} from './blueprints.js';
export type {
  BlueprintDigest,
  BlueprintOutline,
  BlueprintReadCursor,
  BlueprintReadPage,
  BlueprintReadRequest,
  BlueprintSection,
  BlueprintWorkItem,
  Freshness,
  ParsedBlueprint,
  RevisionPlan,
  RevisionRefusal,
  VaultWriter,
  VersionRecord,
} from './blueprints.js';

// ── CC06: pressure, flow guard, optimizer bypass ────────────────────────────
export {
  CAPACITY_RATIO,
  AUTO_TIDY_RATIO,
  DEFAULT_WORK_BUDGET_TOKENS,
  workBudget,
  DEFAULT_MIN_STEP_GAP,
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  DEFAULT_SAFETY_MARGIN_RATIO,
  PREFER_TIDY_RATIO,
  REMIND_RATIO,
  ReminderGate,
  createReminderGate,
  effectiveRatio,
  pressureStage,
  reachedTargetHigh,
  TARGET_HIGH_RATIO,
  TARGET_LOW_RATIO,
  TARGET_TOLERANCE_RATIO,
  readPressure,
} from './pressure.js';
export type { PressureInput, PressureStage } from './pressure.js';
export { AutoTidy, TIDY_LIMITS, TIDY_GRACE, ZERO_WRITE_REFUSALS } from './auto-tidy.js';
export { fingerprintEvidence } from './evidence.js';
export type { TidyState } from './auto-tidy.js';

export { capacityVerdict, resumePolicy } from './flow-guard.js';
export type { FlowVerdict, FlowVerdictAction } from './flow-guard.js';

export { OPTIMIZER_FEATURES, bypassDecision, bypassMatrix } from './bypass.js';
export type { BypassDecision, BypassInput, BypassVerdict, OptimizerFeature } from './bypass.js';

// ── CC07: the host-side panel service ──────────────────────────────────────
export { ForgeContextPanelService, createPanelService, getSharedPanelService } from './panel-service.js';
export type { PanelHandle, PressureSource, SummaryRequest } from './panel-service.js';
