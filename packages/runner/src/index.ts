/**
 * `@mc-test/runner` — the MCTP client/orchestrator. Public surface: the fluent
 * authoring API, the engine (`Runner`, `Session`, `SelectorWaits`,
 * capability matching), driver selection, config loaders, the JUnit reporter,
 * and the minimal Paper provisioner.
 */
export { test, FluentTest } from "./authoring/fluent.js";
export { Runner } from "./engine/Runner.js";
export type { ProvisionHandle, TargetMeta, AgentConn, RunnerOptions, CaseRunOptions, ByHandVerdict } from "./engine/Runner.js";
export {
  judgeCheck,
  toldSatisfies,
  normalizeToldText,
  capturesOf,
  describeExpected,
  describeActual,
  type CheckVerdict,
} from "./engine/MacroJudge.js";
export { watchBench, watchedResult, type WatchOptions } from "./watch/Watch.js";
export {
  MacroRunFollower,
  runJudgedMacro,
  parseMacroShorthand,
  describeMacroRequest,
  MacroStartError,
  type MacroRequest,
  type JudgedMacroRun,
  type JudgedMacroStep,
  type MacroRunHooks,
  type MacroRunOptions,
  type MacroStepVerdict,
} from "./engine/BenchMacros.js";
export { SessionGroup, type ConnDef } from "./engine/SessionGroup.js";
export {
  DriverRegistry,
  defaultRegistry,
  SERVER_DRIVER_CAPABILITIES,
  SERVER_DRIVER_SENTINEL,
  type DriverDescriptor,
  type DriverHandle,
  type DriverLaunchContext,
  type SelectionResult,
} from "./drivers/DriverRegistry.js";
export { MctpClient, MctpRpcError } from "./drivers/MctpClient.js";
export { Session } from "./engine/Session.js";
export {
  withSelectorWaits,
  UnsatisfiedError,
  type SelectorWaitOptions,
} from "./engine/SelectorWaits.js";
export {
  matchCapabilities,
  requiredKeys,
  advertisedKeys,
  capsFromKeys,
} from "./engine/CapabilityMatch.js";
export type { Capabilities, RequiredCapabilities, CapabilityKey } from "@mc-test/protocol";
export {
  executeStep,
  VERB_CAPABILITY,
  StepFailure,
  StepSkip,
  singleSessionRouter,
  type ExecContext,
  type SessionRouter,
  type StepCapReq,
} from "./engine/StepExecutor.js";
export { stepCapMatch } from "./engine/CapabilityMatch.js";
export {
  canonicalJson,
  deepEqual,
  describeItem,
  matchBlockType,
  matchItem,
  matchProperties,
  matchSubset,
  type TruthItem,
} from "./engine/TruthMatch.js";
export { loadSteps, parseStepDocument } from "./config/loadSteps.js";
export {
  loadFeatures,
  validateFeatures,
  selectExpectations,
  expectationHash,
  allExpectations,
  featuresRoot,
  defaultFeaturesPath,
  findAgentCoreJar,
  guideProblems,
  toldInLang,
  formatProblem,
  macroFolders,
  type FeatureProblem,
  type LoadedFeatures,
  type SelectedExpectation,
  type ExpectationFilter,
  type ValidateOptions as FeatureValidateOptions,
} from "./features/Features.js";
export { planFeatureRun, setupGate, type FeatureRunPlan } from "./features/RunFeatures.js";
export {
  TargetCoverage,
  CoverageCapture,
  resolveJacoco,
  jacocoResource,
  execNameOf,
  JACOCO_VERSION,
  type CaseCoverage,
  type TargetCoverageReport,
  type CoverageSettings,
} from "./coverage/Coverage.js";
export {
  expandMatrix,
  declaredCaseCount,
  declaredCases,
  type MatrixCase,
  type MatrixCoverage,
  type MatrixDefinition,
  type MatrixBinding,
} from "./engine/MatrixExpansion.js";
export { stringify, substituteBindings } from "./engine/Substitute.js";
export {
  applyInvariants,
  compileInvariantSteps,
  parseAnchors,
  parseExcept,
  parseExpect,
  resolvePos,
  selectBranches,
  whenMatches,
  CLAUSE_KINDS,
  INVARIANT_STEP_BASE,
  type ClauseKind,
  type ExceptEntry,
  type ExpectBranch,
  type ExpectClause,
  type InvariantAnnotation,
  type SelectedBranch,
  type Vec3,
} from "./engine/Invariants.js";
export { loadMatrix, parseMatrix, findTarget, resolveWorld, collectUnknownKeys } from "./config/loadMatrix.js";
export { renderJUnit, writeJUnit } from "./report/JUnitReporter.js";
export { buildResultsReport, toResultCase, writeResults, resultStepsOf } from "./report/ResultsReporter.js";
export type {
  ResultsReport,
  ResultsReportOptions,
  ResultCase,
  ResultLint,
  ResultStep,
  CaseStatus,
} from "./report/ResultsReporter.js";
export {
  lintMatrix,
  renderLints,
  type MatrixLint,
  type MatrixLintRule,
} from "./engine/MatrixLints.js";
export { caseIdOf, caseConfigOf } from "./report/ResultsReporter.js";
export {
  EventStream,
  openEventStream,
  parseEventLine,
  replayEvents,
  caseFieldsOf,
  type McTestEvent,
  type McTestEventType,
  type EventSummary,
  type EventDeclaredCase,
  type EventStepFields,
  type EventCheckFields,
  type EventCaseFields,
  type ReplayedRun,
} from "./report/EventStream.js";
export {
  runValidation,
  decideValidation,
  parseCaseSelector,
  detectBuildCommand,
  detectArtifact,
  type ValidateOptions,
  type ValidateDeps,
  type ValidationVerdict,
} from "./validate/Validate.js";
export {
  buildSkipMatrix,
  renderSkipMatrix,
  type SkipMatrix,
  type SkipCell,
} from "./report/SkipMatrix.js";
export { collectArtifacts, artifactDirFor, baselineDirFor } from "./report/Artifacts.js";
export {
  decodePng,
  comparePng,
  isDecoded,
  type DecodedPng,
  type DecodeResult,
  type PngComparison,
} from "./report/pngDiff.js";
export {
  captureScreenshot,
  tryCaptureOnFailure,
  diffAgainstBaseline,
  type ScreenshotArtifact,
  type ScreenshotCaller,
  type CaptureOptions,
  type BaselineDiff,
} from "./report/screenshots.js";
export {
  provisionPaper,
  resolvePaperJar,
  resolveMojangServerJar,
  findFreePort,
  type PaperProvisionOptions,
  type ProvisionedServer,
  type AgentSpec,
  type AgentEndpoint,
} from "./provision/PaperProvisioner.js";
export { provisionServer, type ServerProvisionOptions } from "./provision/provisionServer.js";
export {
  provisionModded,
  loaderFamily,
  fabricServerLauncherUrl,
  loaderInstallerMaven,
  findArgsFile,
  type ModdedProvisionOptions,
  type ModSpec,
  type ServerLoaderFamily,
} from "./provision/ModdedProvisioner.js";
export { parseLoadedMods, modLoadResult, type ModLoad } from "./provision/serverCommon.js";
export { resolveModrinth, type ModrinthRef } from "./provision/modrinth.js";
export type { NormalizedTest, NormalizedStep } from "./model/Step.js";
export { loadExplorationProfile, validateExplorationProfile, expandActions } from "./explore/Profile.js";
export type { ExplorationProfile, ExplorationAction, ExplorationStep } from "./explore/Profile.js";
export { exploreBreadthFirst, attachExplorationCoverage, stateId } from "./explore/BreadthFirst.js";
export type { ExplorationRuntime, ExplorationSnapshot, ExplorationReport, ExplorationEdge, ActionOutcome } from "./explore/BreadthFirst.js";
export { openPlayerExploration } from "./explore/PlayerRuntime.js";
export { writeExplorationReport, explorationExitCode } from "./explore/ExplorationReporter.js";
export type { MatrixFile, MatrixTarget, WorldDef, Source, ProvisionPolicy } from "./model/Target.js";
export type {
  TestResult,
  StepResult,
  SuiteResult,
  SkipInfo,
  Outcome,
  BaselineDiffInfo,
  InvariantVerdict,
  MacroSubStep,
  MacroRunRecord,
  ExpectationRef,
} from "./model/result.js";
