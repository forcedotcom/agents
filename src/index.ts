/*
 * Copyright 2026, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

export {
  // Agent Runner Types
  type BaseAgentConfig,
  type AgentPreviewStartResponse,
  type AgentPreviewSendResponse,
  type AgentPreviewEndResponse,
  type EndReason,
  type ApiStatus,
  type AgentJson,
  type AgentCompilationSuccess,
  type PublishedAgentInfo,

  // Agent Creation Types
  type AgentScriptContent,
  type AgentCreateConfig,
  type AgentCreateResponse,
  type AgentJobSpec,
  type AgentJobSpecCreateConfig,
  type AgentOptions,
  type AgentTone,
  type AgentType,
  type BotMetadata,
  type BotVersionMetadata,
  type PreviewableAgent,
  type CompilationError,
  type DraftAgentTopics,
  type DraftAgentTopicsBody,
  type DraftAgentTopicsResponse,
  type AvailableDefinition,

  // Agent Preview Types
  type AgentPreviewMessageLinks,
  type AgentPreviewMessage,
  type AgentPreviewError,
  type AgentPreviewStartOptions,
  type ContextVariable,
  type ContextVariableType,
  AgentSource,
  type ScriptAgentType,
  type ProductionAgentType,

  // Agent Testing Types
  type AgentTestResultsResponse,
  type AgentTestStartResponse,
  type AgentTestStatusResponse,
  type TestCaseResult,
  type TestStatus,
  type AgentTestConfig,
  type TestCase,
  type TestSpec,
  type MetadataMetric,
  type MetadataExpectation,
  type MetadataCustomEvaluation,
  type AiEvaluationDefinition,

  // NGT (Agentforce Studio) Authoring + Metadata Types
  type NgtTestSpec,
  type NgtTestCase,
  type NgtTestCaseInput,
  type NgtTestCaseScorer,
  type NgtContextVar,
  type NgtConversationTurn,
  type NgtPromptTestCase,
  type NgtPromptInputSet,
  type NgtPromptTestCaseInput,
  type AiTestingDefinition,
  type AiTestCase,
  type AiTestCaseInputXml,
  type AiTestCaseScorer,
  type AiConversationTurnXml,
  type AiPromptTestCase,
  type AiTestCasePromptInputXml,

  // Conversation-level test (CLT) authoring + API input types
  type ConversationPersona,
  type ConversationEvaluationMode,
  type CltTestSpec,
  type CltGenerateOptions,
  type CltTestCase,
  type CltTestCaseScorer,
  type CltProject,
  type CltConnections,
  type CltSimulation,
  type ConversationAgentTarget,
  type ConversationTestScorerInput,
  type ConversationTestCaseInput,
  type ConversationPreviewConfig,
  type EphemeralConversationTestInput,
  type SavedConversationTestCaseInput,
  type CreateAndRunConversationTestSuiteInput,
  type GenerateConversationTestSuiteInput,
  type RunTestSuiteInput,
  type ConversationRunStatus,
  type ConversationSuiteRunResponse,
  type ConversationRunStatusResponse,
  type ConversationTestResultsResponse,
  type ConversationTestCaseResult,
  type ConversationScorerOutcome,
  type AiTestScope,
  type AiTestSuiteSummary,
  type AiTestSuiteListResponse,
  type SavedConversationTestCase,
  type SavedConversationTestSuiteScorer,
  type ConversationTestCasesResponse,
  type ConversationTestCaseChangeFields,
  type ConversationTestCaseChange,
  type ConversationTestCaseChangeResult,
  type PatchConversationTestCasesResponse,
  type DeleteTestSuiteResponse,
  type RunHistoryQuery,
  type RunHistoryItem,
  type RunHistoryResponse,

  // Agentforce Studio Testing Types
  type AgentforceStudioTestStartResponse,
  type AgentforceStudioTestStatusResponse,
  type AgentforceStudioTestResultsResponse,
  type TestScorerResult,
  type AgentforceStudioTestCaseResult,

  // Agent Trace Types
  type AgentTraceResponse,
  type AgentTraceStep,
  type PlannerResponse,
  type PlanStep,
  type UserInputStep,
  type LLMExecutionStep,
  type UpdateTopicStep,
  type EventStep,
  type FunctionStep,
  type ReasoningStep,
  type PlannerResponseStep,

  // Compilation API exit codes (CLI contract)
  COMPILATION_API_EXIT_CODES,
} from './types';

export {
  metric,
  findAuthoringBundle,
  readTranscriptEntries,
  determineTestRunner,
  detectTestRunnerFromId,
  type TestRunnerType,
  createPreviewSessionCache,
  validatePreviewSession,
  removePreviewSessionCache,
  getCachedPreviewSessionIds,
  getCurrentPreviewSessionId,
  listCachedPreviewSessions,
  listSessionTraces,
  readSessionTrace,
  readTurnIndex,
  type TraceFileInfo,
  type TurnIndex,
  type TurnIndexEntry,
  type SessionType,
  type PreviewSessionMeta,
  type CachedPreviewSessionInfo,
  type CachedPreviewSessionEntry,
} from './utils';
export { Agent, AgentCreateLifecycleStages, type AgentInstance } from './agent';
export { AgentTester } from './agentTester';
export { AgentforceStudioTester, normalizeAgentforceStudioResults } from './agentforceStudioTester';
export {
  ConversationTester,
  CONVERSATION_RUN_POLLING_EVENT,
  normalizeConversationTestResults,
  parseConversationScorerResponse,
  classifyRunError,
} from './conversationTester';
export {
  type CltRunSummary,
  type CltScorerOutcome,
  type CltScorerSummary,
  type CltScorerVerdict,
  type CltTestCaseOutcome,
  type CltTestCaseSummary,
  summarizeConversationRunResults,
} from './cltRunSummary';
export { createAgentTester, type CreateAgentTesterOptions, type CreateAgentTesterResult } from './agentTesterFactory';
export {
  type NgtScorerName,
  type KnownNgtScorerName,
  type NgtScorerGrade,
  type NgtScorerEntry,
  NgtScorerCatalog,
  isNgtScorerName,
} from './ngtScorerCatalog';
export {
  type CltScorerName,
  type KnownCltScorerName,
  type CltScorerEntry,
  CltScorerCatalog,
  cltScorersFor,
  isCltScorerName,
  cltScorerApiName,
  cltScorerForResultLabel,
  EXPECTED_VALUE_FIELDS,
  type CltRunTarget,
} from './cltScorerCatalog';
export { type KnownCltPersona, type CltPersonaEntry, CltPersonaCatalog, cltPersonaApiName } from './cltPersonaCatalog';
export {
  CLT_PERSONAS,
  CLT_MAX_TURNS,
  CLT_MAX_TEST_CASES,
  CLT_MAX_SAVED_TEST_CASES,
  isCltSpec,
  validateCltSpec,
  cltSpecToEphemeralInput,
  cltSpecToCreateAndRunInput,
  cltGenerateInput,
} from './cltSpec';
export {
  type CltIgnoredScorer,
  type CltSuiteChange,
  type CltSuiteDiff,
  savedSuiteToCltSpec,
  diffCltSpecWithSavedSuite,
} from './cltSuite';
export {
  AgentTest,
  AgentTestCreateLifecycleStages,
  validateNgtSpec,
  convertToTestingMetadata,
  convertToNgtSpec,
  buildTestingMetadataXml,
  parseNgtMetadataXml,
} from './agentTest';
export { ProductionAgent } from './agents/productionAgent';
export { ScriptAgent } from './agents/scriptAgent';
export { AgentBase } from './agents/agentBase';
export { convertTestResultsToFormat, humanFriendlyName } from './agentTestResults';
export { writeDebugLog } from './apexUtils';
export {
  applyStringReplacements,
  applyStringReplacementsToAgent,
  type ReplacementConfig,
  type ReplacementResult,
} from './stringReplacements';
export {
  normalizePayload,
  normalizeMcpShorthand,
  autoCorrectFields,
  normalizeCamelCase,
  normalizeEvaluatorFields,
  convertShorthandRefs,
  injectDefaults,
  stripUnrecognizedFields,
  splitIntoBatches,
  type EvalPayload,
  type EvalTest,
  type EvalStep,
} from './evalNormalizer';
export {
  formatResults,
  type EvalApiResponse,
  type EvalOutput,
  type EvalResult,
  type TestError,
  type TestResult,
  type ResultFormat,
} from './evalFormatter';
export { isYamlTestSpec, parseTestSpec, translateTestSpec, translateTestCase } from './yamlSpecTranslator';
export { resolveAgent, executeBatches, buildResultSummary, type AgentEvalRunResult } from './agentEvalRunner';
export { AgentDataLibrary } from './agentDataLibrary';
export {
  type DataLibrarySummary,
  type DataLibraryDetail,
  type IndexingStatusResponse,
  type CreateLibraryInput,
  type UpdateLibraryInput,
  type UploadResult,
  type FileAddResult,
  type GroundingFileRef,
  type GroundingSource,
  type StageDetail,
  type SourceType,
  type RetrieverDetail,
  type RetrieverActionDetail,
  type StageArtifact,
  type FileListResponse,
} from './dataLibraryTypes';
export { AgentExpressContext } from './agentExpressContext';
export {
  type ExpressContextLibrarySummary,
  type ExpressContextFileRef,
  type ExpressContextFileListResponse,
  type ExpressContextStatusResponse,
  type CreateExpressContextInput,
  type ExpressContextUploadResult,
  type ExpressContextRetrieverDetail,
} from './expressContextTypes';
export { ApiCatalog } from './apiCatalog';
export { McpAgentScript, type McpAgentScriptActionOutput, type McpAgentScriptActionsOutput } from './mcpAgentScript';
export {
  type McpServerType,
  type McpAuthType,
  type McpAssetKind,
  type McpConnectionStatus,
  type McpServerStatusFilter,
  type McpServerAuthorizationOutput,
  type McpServerAuthorizationInput,
  type McpServerOutput,
  type McpServerCollection,
  type McpServerCreateInput,
  type McpServerUpdateInput,
  type McpFetchedAsset,
  type McpServerCreateOutput,
  type McpServerFetchOutput,
  type McpServerAssetOutput,
  type McpServerAssetCollection,
  type McpServerAssetReplaceItem,
  type McpServerAssetReplaceInput,
  type ListMcpServersOptions,
} from './apiCatalogTypes';
