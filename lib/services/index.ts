// Service layer exports
export { auditLogger, createAuditLogger } from './auditLogger';
export type {
  AuditLogger,
  AuditEntry,
  AuditAction,
  PrismaTransactionClient,
} from './auditLogger';

export { pollService, createPollService } from './pollService';
export type { PollService, PublicPollView } from './pollService';

export { questionService, createQuestionService } from './questionService';
export type { QuestionService } from './questionService';

export { responseService, createResponseService } from './responseService';
export type {
  ResponseService,
  ResultOptions,
  AggregatedResults,
  QuestionResult,
  OptionResult,
  CustomResponse,
} from './responseService';

export { facilitatorService, createFacilitatorService } from './facilitatorService';
export type {
  FacilitatorService,
  FacilitatorState,
  RevealStage,
} from './facilitatorService';

export { teamService, createTeamService } from './teamService';
export type { TeamService } from './teamService';

export { retentionService, createRetentionService } from './retentionService';
export type { RetentionService, PurgeResult } from './retentionService';

export { profileService, createProfileService } from './profileService';
export type { ProfileService, FacilitatorProfile } from './profileService';

export { tokenService, createTokenService } from './tokenService';
export type { TokenService, ValidatedPoll } from './tokenService';

export { qrService, createQRService } from './qrService';
export type { QRService } from './qrService';

export { pseudonymService, createPseudonymService } from './pseudonymService';
export type { PseudonymService } from './pseudonymService';

export {
  tokenVault,
  createTokenVault,
  VaultConfigError,
  VaultDecryptError,
} from './tokenVault';
export type { TokenVault, VaultEnvelope } from './tokenVault';

export {
  connectionService,
  createConnectionService,
  ApiTokenModeDisabledError,
  ConnectionConfigError,
  CredentialsRejectedError,
  ReauthorizationRequiredError,
} from './connectionService';
export {
  oauthService,
  createOAuthService,
  OAuthCallbackRejectedError,
  OAuthCallbackFailedError,
  OAuthPendingNotFoundError,
  OAuthSiteNotAllowedError,
} from './oauthService';
export type {
  OAuthService,
  OAuthServiceDeps,
  OAuthCallbackResult,
  StartOAuthResult,
} from './oauthService';

export type {
  ConnectionService,
  ConnectionServiceDeps,
  ConnectionDTO,
  CapabilityReportDTO,
  HealthDTO,
} from './connectionService';

export {
  configurationService,
  createConfigurationService,
  ConfigConflictError,
  ScopeLinkError,
} from './configurationService';
export type {
  ConfigurationService,
  ConfigurationServiceDeps,
  TeamConfigurationDTO,
  TeamConfigurationVersionSummary,
  ConnectionScopeDTO,
  ScopeLinkFailure,
} from './configurationService';

export {
  discoveryService,
  createDiscoveryService,
  ConnectionNotReadyError,
  DiscoveryFailedError,
} from './discoveryService';
export type {
  DiscoveryService,
  DiscoveryServiceDeps,
  MappingProposal,
  ProposedStatus,
  StatusSetName,
} from './discoveryService';

export { rateLimiter, createRateLimiter } from './rateLimiter';
export type {
  RateLimiter,
  RateLimiterDeps,
  AcquireKey,
  AcquireResult,
  RecordResponseKey,
  RecordResponseOptions,
  RetryDecision,
  WaitReason,
} from './rateLimiter';

export { requestCounter, createRequestCounter } from './requestCounter';
export type { RequestCounter, RequestCountSummary } from './requestCounter';

export {
  snapshotService,
  createSnapshotService,
  IterationRequiredError,
  AsOfOutOfRangeError,
  AnnotationsUnavailableError,
  OPEN_JOB_STATES,
} from './snapshotService';
export type {
  SnapshotService,
  SnapshotServiceDeps,
  RefreshInput,
  RefreshResult,
  AsOfBound,
  SnapshotListDTO,
  SnapshotSummaryDTO,
  ItemDetailDTO,
  AnnotationDTO,
} from './snapshotService';

export {
  extractionJobRunner,
  createExtractionJobRunner,
  TERMINAL_JOB_STATES,
  PHASE_ORDER,
  isSweepEligible,
} from './extractionJobRunner';
export type {
  ExtractionJobRunner,
  ExtractionJobRunnerDeps,
  JobProgressDTO,
  SweepResult,
  JobState,
  TerminalJobState,
  Phase,
  RunnerFailureReason,
  PhaseStepFn,
  PhaseStepOutcome,
} from './extractionJobRunner';

export {
  experimentService,
  createExperimentService,
} from './experimentService';
export type {
  ExperimentService,
  ExperimentServiceDeps,
  ExperimentDTO,
  ExperimentDetailDTO,
  ExperimentIterationDTO,
  ExperimentStatus,
} from './experimentService';

export { backfillService, createBackfillService } from './backfillService';
export type {
  BackfillService,
  BackfillServiceDeps,
  BackfillDTO,
  BackfillEstimate,
  BackfillStatus,
  BackfillCurrentJobDTO,
} from './backfillService';

export { comparisonService, createComparisonService } from './comparisonService';
export type {
  ComparisonService,
  ComparisonServiceDeps,
  ComparisonDTO,
  ComparisonInputsDTO,
  CoverageDTO,
} from './comparisonService';
export { exportService, createExportService } from './exportService';
export type { ExportService, ExportServiceDeps, ExportFormat, ExportResult } from './exportService';
export { ExperimentRuleError, BackfillRuleError } from './experimentErrors';
export { RestageUnavailableError } from './snapshotService';
