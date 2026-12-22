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

import { Lifecycle, Messages, SfError } from '@salesforce/core';
import type {
  CltGenerateOptions,
  CltSimulation,
  CltTestCase,
  CltTestCaseScorer,
  CltTestSpec,
  ConversationAgentTarget,
  CreateAndRunConversationTestSuiteInput,
  GenerateConversationTestSuiteInput,
  SavedConversationTestCaseInput,
  ConversationPersona,
  ConversationPreviewConfig,
  ConversationTestCaseInput,
  ConversationTestScorerInput,
  EphemeralConversationTestInput,
} from './types';
import {
  type CltRunTarget,
  type CltSuiteOperation,
  CltScorerCatalog,
  cltScorerAllowedFor,
  cltScorersFor,
  type KnownCltScorerName,
  cltScorerApiName,
  isCltScorerName,
} from './cltScorerCatalog';
import { CltPersonaCatalog, cltPersonaApiName } from './cltPersonaCatalog';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/agents', 'cltSpec');

/** How each target reads in a user-facing message. */
const TARGET_PHRASES: Readonly<Record<CltRunTarget, string>> = {
  ephemeral: 'when running without saving',
  saved: 'in a saved suite',
};

/** How each saved-suite operation reads in a user-facing message. */
const OPERATION_PHRASES: Readonly<Record<CltSuiteOperation, string>> = {
  create: 'creating a suite',
  update: "changing a saved suite's test cases",
  generate: 'generating test cases',
};

/** Label each scorer's API key with its Testing Center name, for error messages. */
const withUiLabels = (names: KnownCltScorerName[]): string =>
  names.map((name) => `${name} (${CltScorerCatalog[name].uiLabel})`).join(', ');

/**
 * Personas Core accepts in 264 (`ConversationPersonas`), from `CltPersonaCatalog`. A spec can also use a
 * persona's alias (the UI's `DISTRACTED`), in any case. Other values get a warning and are sent as
 * written (upper-cased), so Core decides.
 */
export const CLT_PERSONAS: readonly ConversationPersona[] = Object.keys(CltPersonaCatalog);

/** Label each persona's API name with its Testing Center name, for warnings. */
const PERSONA_LABELS = Object.entries(CltPersonaCatalog)
  .map(([name, entry]) => `${name} (${entry.uiLabel})`)
  .join(', ');

/**
 * Most turns (simulated-user message + agent reply) in one conversation.
 * - ephemeral: Core rejects values outside 1–30 (default 15).
 * - saved: Core rejects only values below 1; Platform Metabolism runs anything over 100 as 100.
 *
 * A value over the target's limit gets a warning and is sent as written, so a raised Core limit works
 * without a CLI release.
 */
export const CLT_MAX_TURNS: Readonly<Record<CltRunTarget, number>> = { ephemeral: 30, saved: 100 };

/**
 * Test cases in one spec before a warning. The org's `MaxConversationTestCases` (default 250) caps generated
 * suites and metadata deploys of saved suites. A run without saving allows 10, or 250 with the org's
 * devagentenhancement gate; the CLI can't read either, so those limits are left to the server.
 */
export const CLT_MAX_TEST_CASES = 250;

/**
 * Most test cases create-and-run saves: the worksheet row limit (`MAX_ROW_LIMIT`). 1001 cases fail with a
 * 500 and no message after more than a minute, so more than this is a spec error.
 */
export const CLT_MAX_SAVED_TEST_CASES = 1000;

/** Evaluation modes Core accepts in 264. Other values get a warning. */
const EVALUATION_MODES = ['TEXT', 'TEXT_VOICE'];
const CONTEXT_PREFIX = '$Context.';

const SPEC_FIELDS = [
  'name',
  'description',
  'testScope',
  'subjectType',
  'subjectName',
  'subjectVersion',
  'project',
  'persona',
  'maxTurns',
  'evaluationMode',
  'simulation',
  'testCases',
];
const TEST_CASE_FIELDS = ['id', 'conversationGoal', 'contextVariables', 'connections', 'scorers'];
const TURN_LEVEL_FIELDS = ['inputs', 'utterance', 'conversationHistory'];
const SCORER_FIELDS = ['name', 'expected'];
const CONTEXT_VARIABLE_FIELDS = ['name', 'value'];
const CONNECTIONS_FIELDS = ['surfaceType'];
const PROJECT_FIELDS = ['projectId', 'projectVersionId'];
const SIMULATION_FIELDS = ['enabled', 'excludedActions'];
const EXCLUDED_ACTION_FIELDS = ['subagent', 'actions'];

/** True when a parsed YAML spec is a conversation-level test spec (`testScope: CONVERSATION_LEVEL`). */
export const isCltSpec = (spec: unknown): spec is CltTestSpec =>
  isRecord(spec) && spec.testScope === 'CONVERSATION_LEVEL';

/**
 * Validate a conversation-level test spec before any API call.
 *
 * Strict about the spec's structure and non-strict about values Core owns, as `validateNgtSpec` is:
 * - Errors (thrown, first failure wins): unknown fields, so a typo can't be silently dropped; wrong
 * YAML shapes and types; missing required values; a missing `expected` on a known scorer that needs
 * one; a scorer the target accepts but scores wrongly (`agent_handoff_match` without saving); a scorer
 * missing the scorer it depends on (`agent_improvement_cta`); and, for `saved`, more than
 * `CLT_MAX_SAVED_TEST_CASES` test cases or an `expected` on a custom scorer.
 * - Warnings (lifecycle `emitWarning`): values Core may change between releases. These are unknown
 * scorers without saving, scorers not supported for this target, unknown `persona` or `evaluationMode`
 * values, `maxTurns` over the target's limit, and more than `CLT_MAX_TEST_CASES` test cases. The spec is sent
 * as written and Core decides; its error comes back through `ConversationTestRejectedError`.
 *
 * In a saved suite, a scorer name the CLI doesn't know is a custom scorer (its API name), checked by Core.
 *
 * In a saved suite, a scorer whose catalog `operations` doesn't include `ctx.operation` is an error. Today that's
 * `agent_handoff_match`, which only `create` can use: create-and-run saves the expected agent, but GET test-cases
 * doesn't return it and PATCH test-cases has no field for it (W-25303097).
 *
 * @param spec - The parsed YAML spec. On success it's narrowed to `CltTestSpec`.
 * @param ctx.target - `ephemeral` (run without saving, `cltSpecToEphemeralInput`) or `saved` (create-and-run,
 * `cltSpecToCreateAndRunInput`, and PATCH test-cases).
 * @param ctx.agentOptional - Allow a spec with neither `subjectName` nor `project`, for commands that change a
 * saved suite's test cases and don't run them. A spec that sets either is still checked.
 * @param ctx.operation - What the saved-suite command does with the spec: `create` (create-and-run) or `update`
 * (PATCH test-cases). Ignored without saving. Without it, scorers limited to some operations are rejected.
 */
export const validateCltSpec: (
  spec: unknown,
  ctx: { target: CltRunTarget; agentOptional?: boolean; operation?: CltSuiteOperation }
) => asserts spec is CltTestSpec = (spec, ctx) => {
  const raw = spec;
  if (!isRecord(raw)) {
    throw cltError('cltSpecNotObject');
  }
  if (raw.testScope !== 'CONVERSATION_LEVEL') {
    throw cltError('cltWrongTestScope', [display(raw.testScope)]);
  }
  rejectUnknownFields(raw, SPEC_FIELDS, 'the spec');

  if (!isNonBlankString(raw.name)) {
    throw cltError('cltMissingName');
  }
  rejectNonString(raw, 'description');
  rejectNonString(raw, 'subjectVersion');
  if (raw.subjectType !== undefined && raw.subjectType !== 'AGENT') {
    throw cltError('cltUnsupportedSubjectType', [display(raw.subjectType)]);
  }
  validateAgentIdentity(raw, ctx.agentOptional ?? false);
  validateSuiteSettings(raw, ctx.target);

  if (raw.testCases !== undefined && !Array.isArray(raw.testCases)) {
    throw shapeError('`testCases`', 'a list', raw.testCases, '- conversationGoal: Return an item.');
  }
  if (!Array.isArray(raw.testCases) || raw.testCases.length === 0) {
    throw cltError('cltMissingTestCases');
  }
  if (ctx.target === 'saved' && raw.testCases.length > CLT_MAX_SAVED_TEST_CASES) {
    throw cltError('cltTooManySavedTestCases', [raw.testCases.length, CLT_MAX_SAVED_TEST_CASES]);
  }
  if (raw.testCases.length > CLT_MAX_TEST_CASES) {
    if (ctx.target === 'saved') {
      cltWarning('cltLargeSavedSuite', [raw.testCases.length, CLT_MAX_TEST_CASES, CLT_MAX_TEST_CASES]);
    } else {
      cltWarning('cltTooManyTestCases', [raw.testCases.length, CLT_MAX_TEST_CASES]);
    }
  }
  raw.testCases.forEach((testCase: unknown, tcIdx) => validateTestCase(testCase, tcIdx + 1, ctx));
};

/**
 * Convert a validated CLT spec to the `conversation-tests/ephemeral-run` body (run without saving).
 *
 * Must be called after `validateCltSpec` with `target: 'ephemeral'`. `evaluationMode` isn't sent:
 * the endpoint doesn't accept it.
 *
 * @param spec - The validated spec.
 * @param agent - The resolved `agentId` and `agentVersionId` when the spec names a published agent
 * (`subjectName`). Ignored when the spec has `project`. The converter doesn't read `subjectName` or
 * `subjectVersion`; the caller resolves them to these IDs.
 */
export const cltSpecToEphemeralInput = (
  spec: CltTestSpec,
  agent?: { agentId: string; agentVersionId: string }
): EphemeralConversationTestInput => ({
  ...agentTarget(spec, agent),
  testCases: spec.testCases.map((testCase, idx) => toTestCaseInput(testCase, idx)),
  ...(spec.persona ? { persona: cltPersonaApiName(spec.persona) ?? normalizePersona(spec.persona) } : {}),
  ...(spec.maxTurns !== undefined ? { maxTurns: spec.maxTurns } : {}),
  ...simulationFields(spec.simulation),
});

/**
 * Convert a validated CLT spec to the `conversation-test-suites/create-and-run` body (save a suite, and run it
 * unless `forceRun` is false).
 *
 * Must be called after `validateCltSpec` with `target: 'saved'`. Differences from `cltSpecToEphemeralInput`:
 * - `maxTurns` is copied onto every test case (Core requires the same value on all of them).
 * - Context variable names are sent without `$Context.`, as Core stores them.
 * - A scorer the CLI doesn't know is sent as a custom scorer (`scorerType: 'Custom'`).
 * - The expected value of `topic_sequence_match`, `action_sequence_match` and `agent_handoff_match` is sent as a
 * JSON list string (`pft_checks` → `["pft_checks"]`), as the UI saves it.
 * - Test case `id`s (from a retrieved spec) aren't sent; a warning says so once.
 *
 * @param spec - The validated spec.
 * @param agent - As for `cltSpecToEphemeralInput`.
 * @param options.forceRun - `false` saves the suite without starting a run. Omitted: Core starts the run.
 */
export const cltSpecToCreateAndRunInput = (
  spec: CltTestSpec,
  agent?: { agentId: string; agentVersionId: string },
  options: { forceRun?: boolean } = {}
): CreateAndRunConversationTestSuiteInput => {
  if (spec.testCases.some((testCase) => testCase.id !== undefined)) {
    cltWarning('cltTestCaseIdsIgnored');
  }
  return {
    name: spec.name,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...agentTarget(spec, agent),
    testCases: spec.testCases.map((testCase) => toSavedTestCaseInput(testCase, spec.maxTurns)),
    ...(spec.persona ? { persona: cltPersonaApiName(spec.persona) ?? normalizePersona(spec.persona) } : {}),
    ...(spec.evaluationMode !== undefined ? { evaluationMode: spec.evaluationMode } : {}),
    ...simulationFields(spec.simulation),
    ...(options.forceRun !== undefined ? { forceRun: options.forceRun } : {}),
  };
};

/**
 * Check the options for `conversation-test-suites/generate-and-run` (AI writes the test cases, then the suite is
 * saved and run) and build its body. Checks follow `validateCltSpec` for a saved suite:
 * - Errors (thrown): a blank `name`; `numberOfTestCases` that isn't a whole number over 0; not exactly one of
 * `agent` or `project`; `agent_handoff_match` (it needs an expected agent per test case, so Core rejects it);
 * `agent_improvement_cta` without `task_resolution` or `acceptance_criteria`; a blank scorer or context variable
 * name; a bad `simulation`.
 * - Warnings: an unknown `persona` or `evaluationMode`. The value is sent as written and Core decides.
 *
 * A scorer name the CLI doesn't know is sent as written, as a custom scorer. The org's `MaxConversationTestCases`
 * (default 250) is left to Core.
 */
export const cltGenerateInput = (options: CltGenerateOptions): GenerateConversationTestSuiteInput => {
  const { agentTarget: target, scorers, contextVariables } = checkGenerateOptions(options);
  return {
    name: options.name,
    numberOfTestCases: options.numberOfTestCases,
    ...target,
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.customInstructions !== undefined ? { customInstructions: options.customInstructions } : {}),
    ...(options.language !== undefined ? { language: options.language } : {}),
    ...(scorers?.length ? { scorers } : {}),
    ...(options.persona ? { persona: cltPersonaApiName(options.persona) ?? normalizePersona(options.persona) } : {}),
    ...(options.evaluationMode !== undefined ? { evaluationMode: options.evaluationMode } : {}),
    ...(options.subagents?.length ? { subagents: options.subagents } : {}),
    ...(contextVariables?.length ? { contextVariables } : {}),
    ...simulationFields(options.simulation),
    ...(options.forceRun !== undefined ? { forceRun: options.forceRun } : {}),
  };
};

/** The checks `cltGenerateInput` makes, returning the values it had to normalize on the way. */
const checkGenerateOptions = (
  options: CltGenerateOptions
): {
  agentTarget: ConversationAgentTarget;
  scorers?: string[];
  contextVariables?: Array<{ variableName: string; variableValue: string }>;
} => {
  if (!isNonBlankString(options.name)) {
    throw cltError('cltGenerateMissingName');
  }
  const count = options.numberOfTestCases;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
    throw cltError('cltGenerateInvalidCount', [display(count)]);
  }
  const { agent, project } = options;
  if ((agent === undefined) === (project === undefined)) {
    throw cltError('cltGenerateAgentIdentity');
  }
  const scorers = options.scorers?.map((name) => generateScorerName(name));
  if (scorers) {
    checkScorerDependencies(new Set(scorers.filter(isKnownScorer)), (apiName, needs) =>
      cltError('cltGenerateMissingDependency', [apiName, needs])
    );
  }
  if (options.persona !== undefined && cltPersonaApiName(options.persona) === undefined) {
    cltWarning('cltGenerateUnknownPersona', [display(options.persona), PERSONA_LABELS]);
  }
  if (options.evaluationMode !== undefined && !EVALUATION_MODES.includes(options.evaluationMode)) {
    cltWarning('cltGenerateUnknownEvaluationMode', [display(options.evaluationMode), EVALUATION_MODES.join(', ')]);
  }
  if (options.simulation !== undefined) {
    validateSimulation(options.simulation);
  }
  const contextVariables = options.contextVariables?.map((cv) => {
    const variableName = bareContextVariableName(cv.name);
    if (variableName === undefined) {
      throw cltError('cltGenerateContextVariableMissingName');
    }
    return { variableName, variableValue: cv.value };
  });
  return {
    agentTarget: project
      ? { projectId: project.projectId, projectVersionId: project.projectVersionId }
      : { agentId: agent!.agentId, agentVersionId: agent!.agentVersionId },
    scorers,
    contextVariables,
  };
};

/** A generate-and-run scorer by API key (alias `success_criteria` → `acceptance_criteria`), or as written. */
const generateScorerName = (name: string): string => {
  if (!isNonBlankString(name)) {
    throw cltError('cltGenerateScorerMissingName');
  }
  const apiName = cltScorerApiName(name.trim());
  if (apiName && !cltScorerAllowedFor(apiName, 'saved', 'generate')) {
    throw cltError('cltGenerateScorerNotSupported', [name, operationsPhrase(apiName)]);
  }
  return apiName ?? name.trim();
};

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const validateAgentIdentity = (raw: Record<string, unknown>, agentOptional: boolean): void => {
  // A blank or non-string subjectName counts as set, so it isn't silently ignored next to `project`.
  const hasSubject = raw.subjectName !== undefined;
  const hasProject = raw.project !== undefined;
  if (agentOptional && !hasSubject && !hasProject) {
    if (raw.subjectVersion !== undefined) {
      throw cltError('cltAgentIdentity');
    }
    return;
  }
  if (hasSubject === hasProject || (hasSubject && !isNonBlankString(raw.subjectName))) {
    throw cltError('cltAgentIdentity');
  }
  if (!hasProject) {
    return;
  }
  if (!isRecord(raw.project)) {
    throw shapeError('`project`', 'a mapping', raw.project, 'project: { projectId: 1bY..., projectVersionId: 1bZ... }');
  }
  rejectUnknownFields(raw.project, PROJECT_FIELDS, '`project`');
  if (!isNonBlankString(raw.project.projectId) || !isNonBlankString(raw.project.projectVersionId)) {
    throw cltError('cltProjectIncomplete');
  }
  if (raw.subjectVersion !== undefined) {
    throw cltError('cltSubjectVersionWithProject');
  }
};

const validateSuiteSettings = (raw: Record<string, unknown>, target: CltRunTarget): void => {
  rejectNonString(raw, 'persona');
  if (typeof raw.persona === 'string' && cltPersonaApiName(raw.persona) === undefined) {
    cltWarning('cltUnknownPersona', [display(raw.persona), PERSONA_LABELS]);
  }

  rejectNonString(raw, 'evaluationMode');
  if (raw.evaluationMode !== undefined) {
    if (target === 'ephemeral') {
      cltWarning('cltEvaluationModeIgnored');
    } else if (!EVALUATION_MODES.includes(raw.evaluationMode as string)) {
      cltWarning('cltUnknownEvaluationMode', [display(raw.evaluationMode), EVALUATION_MODES.join(', ')]);
    }
  }

  if (raw.maxTurns !== undefined) {
    const turns = raw.maxTurns;
    if (typeof turns === 'string' && /^\s*\d+\s*$/.test(turns)) {
      throw cltError('cltMaxTurnsQuoted', [display(turns)]);
    }
    if (typeof turns !== 'number' || !Number.isInteger(turns) || turns < 1) {
      throw cltError('cltInvalidMaxTurns', [display(turns)]);
    }
    const max = CLT_MAX_TURNS[target];
    if (turns > max) {
      cltWarning(
        target === 'ephemeral' && turns <= CLT_MAX_TURNS.saved ? 'cltMaxTurnsSavedOnly' : 'cltMaxTurnsOverLimit',
        [turns, max, TARGET_PHRASES[target]]
      );
    }
  }

  if (raw.simulation !== undefined) {
    validateSimulation(raw.simulation);
  }
};

const validateSimulation = (simulation: unknown): void => {
  if (!isRecord(simulation)) {
    throw shapeError('`simulation`', 'a mapping', simulation, 'enabled: true');
  }
  rejectUnknownFields(simulation, SIMULATION_FIELDS, '`simulation`');
  if (simulation.enabled !== undefined && typeof simulation.enabled !== 'boolean') {
    throw cltError('cltSimulationEnabledNotBoolean', [display(simulation.enabled)]);
  }
  if (simulation.excludedActions === undefined) {
    return;
  }
  if (!Array.isArray(simulation.excludedActions)) {
    throw shapeError(
      '`simulation.excludedActions`',
      'a list',
      simulation.excludedActions,
      '- { subagent: Order_Management, actions: [Cancel_Order] }'
    );
  }
  simulation.excludedActions.forEach((entry: unknown, idx) => {
    const where = `excluded action entry ${idx + 1} in \`simulation\``;
    if (!isRecord(entry)) {
      throw shapeError(where, 'a mapping', entry, '- { subagent: Order_Management, actions: [Cancel_Order] }');
    }
    rejectUnknownFields(entry, EXCLUDED_ACTION_FIELDS, where);
    if (!isNonBlankString(entry.subagent)) {
      throw cltError('cltSimulationMissingSubagent', [idx + 1]);
    }
    const actions: unknown = entry.actions;
    if (!Array.isArray(actions) || actions.length === 0) {
      throw cltError('cltSimulationMissingActions', [idx + 1, display(entry.subagent)]);
    }
    const badAction = actions.findIndex((action) => !isNonBlankString(action));
    if (badAction !== -1) {
      throw cltError('cltSimulationInvalidAction', [badAction + 1, idx + 1, display(actions[badAction])]);
    }
  });
};

/** What a test case is checked against: the run target, and the saved-suite operation. */
type ScorerContext = { target: CltRunTarget; operation?: CltSuiteOperation };

/** The saved-suite operations a scorer is limited to, for a message: "creating a suite". */
const operationsPhrase = (apiName: KnownCltScorerName): string =>
  (CltScorerCatalog[apiName].operations ?? []).map((op) => OPERATION_PHRASES[op]).join(' or ');

const validateTestCase = (testCase: unknown, caseNumber: number, ctx: ScorerContext): void => {
  if (!isRecord(testCase)) {
    throw shapeError(`test case ${caseNumber}`, 'a mapping', testCase, '- conversationGoal: Return an item.');
  }
  const turnLevelField = TURN_LEVEL_FIELDS.find((field) => field in testCase);
  if (turnLevelField) {
    throw cltError('cltTurnLevelField', [caseNumber, turnLevelField, turnLevelField]);
  }
  rejectUnknownFields(testCase, TEST_CASE_FIELDS, `test case ${caseNumber}`);

  if (testCase.id !== undefined && !isNonBlankString(testCase.id)) {
    throw cltError('cltInvalidTestCaseId', [caseNumber, display(testCase.id)]);
  }
  if (!isNonBlankString(testCase.conversationGoal)) {
    throw cltError('cltMissingConversationGoal', [caseNumber]);
  }
  validateContextVariables(testCase.contextVariables, caseNumber);
  validateConnections(testCase.connections, caseNumber);
  validateScorers(testCase.scorers, caseNumber, ctx);
};

const validateContextVariables = (contextVariables: unknown, caseNumber: number): void => {
  if (contextVariables === undefined) {
    return;
  }
  if (!Array.isArray(contextVariables)) {
    throw shapeError(
      `\`contextVariables\` in test case ${caseNumber}`,
      'a list',
      contextVariables,
      '- { name: ChannelType, value: Web }'
    );
  }
  const seen = new Set<string>();
  contextVariables.forEach((cv: unknown, idx) => {
    const where = `context variable ${idx + 1} in test case ${caseNumber}`;
    if (!isRecord(cv)) {
      throw shapeError(where, 'a mapping', cv, '- { name: ChannelType, value: Web }');
    }
    rejectUnknownFields(cv, CONTEXT_VARIABLE_FIELDS, where);
    const bare = bareContextVariableName(cv.name);
    if (bare === undefined) {
      throw cltError('cltContextVariableMissingName', [caseNumber]);
    }
    // "ChannelType" and "$Context.ChannelType" name the same variable (Core `ConversationContextVariables`).
    if (seen.has(bare)) {
      throw cltError('cltContextVariableDuplicate', [caseNumber, display(bare)]);
    }
    seen.add(bare);
    // YAML reads unquoted numbers and booleans as non-strings (`02134` becomes 2134), so require a string.
    if (typeof cv.value !== 'string') {
      throw cltError('cltContextVariableInvalidValue', [caseNumber, display(bare), display(cv.value)]);
    }
  });
};

const validateConnections = (connections: unknown, caseNumber: number): void => {
  if (connections === undefined) {
    return;
  }
  const where = `\`connections\` in test case ${caseNumber}`;
  if (!isRecord(connections)) {
    throw shapeError(where, 'a mapping', connections, 'surfaceType: Messaging');
  }
  rejectUnknownFields(connections, CONNECTIONS_FIELDS, where);
  if (!isNonBlankString(connections.surfaceType)) {
    throw cltError('cltConnectionsMissingSurfaceType', [caseNumber]);
  }
};

const validateScorers = (scorers: unknown, caseNumber: number, { target, operation }: ScorerContext): void => {
  // Omitted or empty: Core scores with task_resolution.
  if (scorers === undefined) {
    return;
  }
  if (!Array.isArray(scorers)) {
    throw shapeError(`\`scorers\` in test case ${caseNumber}`, 'a list', scorers, '- name: task_resolution');
  }
  const known = new Set<KnownCltScorerName>();
  scorers.forEach((scorer: unknown, idx) => {
    const where = `scorer ${idx + 1} in test case ${caseNumber}`;
    if (!isRecord(scorer)) {
      throw shapeError(where, 'a mapping', scorer, '- name: task_resolution');
    }
    rejectUnknownFields(scorer, SCORER_FIELDS, where);
    if (!isNonBlankString(scorer.name)) {
      throw cltError('cltScorerMissingName', [caseNumber]);
    }
    const name = scorer.name;
    if (scorer.expected !== undefined && typeof scorer.expected !== 'string') {
      throw cltError('cltScorerExpectedNotString', [display(name), caseNumber, display(scorer.expected)]);
    }
    const apiName = cltScorerApiName(name);
    if (apiName === undefined && target === 'saved') {
      // A custom scorer: Core checks that it exists and is published, and rejects an expected value.
      if (scorer.expected !== undefined) {
        throw cltError('cltCustomScorerExpected', [name, caseNumber]);
      }
      return;
    }
    if (apiName === undefined) {
      cltWarning('cltUnknownScorer', [
        display(name),
        caseNumber,
        TARGET_PHRASES[target],
        withUiLabels(cltScorersFor(target, operation)),
      ]);
      return;
    }
    // Check availability before `expected`, so an unusable scorer isn't first told to add a value.
    const entry = CltScorerCatalog[apiName];
    if (entry.targets.length === 0) {
      throw cltError('cltScorerNotAvailable', [name, caseNumber, entry.uiLabel]);
    }
    if (entry.rejectedTargets?.includes(target)) {
      throw cltError('cltScorerRejectedTarget', [
        name,
        caseNumber,
        TARGET_PHRASES[target],
        entry.targets.map((t) => TARGET_PHRASES[t]).join(' or '),
      ]);
    }
    if (!cltScorerAllowedFor(apiName, target, operation)) {
      throw cltError('cltScorerOperationNotSupported', [name, caseNumber, operationsPhrase(apiName)]);
    }
    if (!entry.targets.includes(target)) {
      cltWarning('cltScorerWrongTarget', [
        name,
        caseNumber,
        TARGET_PHRASES[target],
        entry.targets.map((t) => TARGET_PHRASES[t]).join(' or '),
      ]);
    }
    if (entry.needsExpected && !isNonBlankString(scorer.expected)) {
      throw cltError('cltScorerMissingExpected', [name, caseNumber]);
    }
    known.add(apiName);
  });
  checkScorerDependencies(known, (apiName, needs) =>
    cltError('cltScorerMissingDependency', [apiName, caseNumber, needs])
  );
};

/** Throws `toError` for the first scorer missing every scorer in its `requiresOneOf`. */
const checkScorerDependencies = (
  known: ReadonlySet<KnownCltScorerName>,
  toError: (apiName: KnownCltScorerName, needs: string) => SfError
): void => {
  known.forEach((apiName) => {
    const requiresOneOf = CltScorerCatalog[apiName].requiresOneOf;
    if (requiresOneOf && !requiresOneOf.some((dependency) => known.has(dependency))) {
      throw toError(apiName, requiresOneOf.join(' or '));
    }
  });
};

const isKnownScorer = (name: string): name is KnownCltScorerName => isCltScorerName(name);

const rejectUnknownFields = (value: Record<string, unknown>, allowed: string[], where: string): void => {
  const unknownField = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknownField !== undefined) {
    throw cltError('cltUnknownField', [display(unknownField), where, allowed.join(', ')]);
  }
};

/** Error for a value with the wrong YAML shape, for example a bare string where a `- name: ...` entry belongs. */
const shapeError = (where: string, expected: string, value: unknown, example: string): SfError =>
  cltError('cltInvalidShape', [where, expected, describeShape(value), example]);

const describeShape = (value: unknown): string => {
  if (value === null || value === undefined) {
    return 'empty';
  }
  if (Array.isArray(value)) {
    return 'a list';
  }
  if (typeof value === 'object') {
    return 'a mapping';
  }
  return `the ${typeof value === 'string' ? 'text' : typeof value} ${display(value)}`;
};

const rejectNonString = (value: Record<string, unknown>, field: string): void => {
  if (value[field] !== undefined && typeof value[field] !== 'string') {
    throw cltError('cltFieldNotString', [field, display(value[field])]);
  }
};

// ---------------------------------------------------------------------------
// Conversion helpers
// ---------------------------------------------------------------------------

const agentTarget = (
  spec: CltTestSpec,
  agent: { agentId: string; agentVersionId: string } | undefined
): ConversationAgentTarget => {
  if (spec.project) {
    return { projectId: spec.project.projectId, projectVersionId: spec.project.projectVersionId };
  }
  if (!agent) {
    throw cltError('cltAgentNotResolved', [display(spec.subjectName)]);
  }
  return { agentId: agent.agentId, agentVersionId: agent.agentVersionId };
};

const toTestCaseInput = (testCase: CltTestCase, idx: number): ConversationTestCaseInput => ({
  number: idx + 1,
  conversationGoal: testCase.conversationGoal,
  ...(testCase.contextVariables?.length
    ? {
        contextVariables: testCase.contextVariables.map((cv) => ({
          variableName: cv.name.trim(),
          variableValue: cv.value,
        })),
      }
    : {}),
  ...(testCase.connections
    ? { connections: { surfaceConfig: { surfaceType: testCase.connections.surfaceType } } }
    : {}),
  ...(testCase.scorers?.length
    ? {
        // Known scorers are sent by API key (alias `success_criteria` → `acceptance_criteria`) and omit
        // `expected` when they take none, as the NGT converter does. An unknown scorer is sent as
        // written, with `expected`, so Core decides.
        scorers: testCase.scorers.map((scorer) => {
          const apiName = cltScorerApiName(scorer.name);
          return apiName ? toKnownScorerInput(apiName, scorer) : withExpected({ name: scorer.name }, scorer);
        }),
      }
    : {}),
});

const toSavedTestCaseInput = (testCase: CltTestCase, maxTurns: number | undefined): SavedConversationTestCaseInput => ({
  conversationGoal: testCase.conversationGoal,
  ...(maxTurns !== undefined ? { maxTurns } : {}),
  ...(testCase.contextVariables?.length
    ? {
        contextVariables: testCase.contextVariables.map((cv) => ({
          variableName: bareContextVariableName(cv.name) ?? cv.name.trim(),
          variableValue: cv.value,
        })),
      }
    : {}),
  ...(testCase.connections
    ? { connections: { surfaceConfig: { surfaceType: testCase.connections.surfaceType } } }
    : {}),
  ...(testCase.scorers?.length
    ? {
        // `validateCltSpec` rejects `expected` on a custom scorer, so none is sent.
        scorers: testCase.scorers.map((scorer) => {
          const apiName = cltScorerApiName(scorer.name);
          return apiName ? toSavedScorerInput(apiName, scorer) : { name: scorer.name, scorerType: 'Custom' };
        }),
      }
    : {}),
});

const toKnownScorerInput = (apiName: KnownCltScorerName, scorer: CltTestCaseScorer): ConversationTestScorerInput =>
  CltScorerCatalog[apiName].needsExpected ? withExpected({ name: apiName }, scorer) : { name: apiName };

const toSavedScorerInput = (apiName: KnownCltScorerName, scorer: CltTestCaseScorer): ConversationTestScorerInput => {
  const input = toKnownScorerInput(apiName, scorer);
  return input.expectedValue !== undefined
    ? { ...input, expectedValue: toSavedExpectedValue(apiName, input.expectedValue) }
    : input;
};

/**
 * A scorer's expected value as a saved suite stores it. For a scorer with `expectedList`, a JSON list string, as
 * the UI saves it: a bare `Sales_Agent` for `agent_handoff_match` fails the whole run with SVC001 (live, Dec 18).
 * Other values are returned as written. Used by create-and-run and by the saved-suite diff, so both agree.
 *
 * A list can be written as JSON (`["a","b"]`), in brackets with single quotes or none (`['a', 'b']`, `[a, b]`), or
 * as comma-separated names (`a, b`); one name becomes a one-item list. A comma inside quotes is part of the name.
 * An empty list (`[]`) stays empty: it's a valid expected value.
 *
 * @internal
 */
export const toSavedExpectedValue = (apiName: KnownCltScorerName, value: string): string =>
  CltScorerCatalog[apiName].expectedList ? JSON.stringify(parseExpectedList(value)) : value;

const parseExpectedList = (value: string): string[] => {
  const trimmed = value.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed.map((item: string) => item.trim()).filter((item) => item.length > 0);
    }
  } catch {
    // Not JSON: parsed below.
  }
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  // A quoted item, or anything up to the next comma.
  const items = inner.match(/\s*(?:'[^']*'|"[^"]*"|[^,]*)\s*(?:,|$)/g) ?? [];
  return items
    .map((item) =>
      item
        .replace(/,$/, '')
        .trim()
        .replace(/^(['"])(.*)\1$/, '$2')
        .trim()
    )
    .filter((item) => item.length > 0);
};

const withExpected = (input: ConversationTestScorerInput, scorer: CltTestCaseScorer): ConversationTestScorerInput =>
  scorer.expected !== undefined ? { ...input, expectedValue: scorer.expected } : input;

const simulationFields = (
  simulation: CltSimulation | undefined
): { enableSimulationMode?: boolean; previewConfig?: ConversationPreviewConfig } => {
  if (!simulation) {
    return {};
  }
  const { enabled, excludedActions } = simulation;
  return {
    ...(enabled !== undefined ? { enableSimulationMode: enabled } : {}),
    ...(excludedActions?.length
      ? {
          previewConfig: {
            excludedActionsFromSimulate: excludedActions.map((entry) => ({
              subagent: entry.subagent,
              actions: entry.actions.map((name) => ({ name })),
            })),
          },
        }
      : {}),
  };
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const normalizePersona = (persona: unknown): ConversationPersona => String(persona).trim().toUpperCase();

/** Strips surrounding whitespace and a leading `$Context.`. Returns undefined for a blank name. */
export const bareContextVariableName = (name: unknown): string | undefined => {
  if (!isNonBlankString(name)) {
    return undefined;
  }
  let bare = name.trim();
  if (bare.startsWith(CONTEXT_PREFIX)) {
    bare = bare.substring(CONTEXT_PREFIX.length).trim();
  }
  return bare === '' ? undefined : bare;
};

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const MAX_DISPLAY_LENGTH = 200;

/**
 * Renders a spec value for an error message. Non-strings (numbers, objects from bad YAML) are shown as JSON.
 * Control characters are escaped, so a spec can't hide terminal escape sequences in an error, and long values
 * are cut short.
 */
const display = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'undefined';
  const safe = text.replace(CONTROL_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return safe.length > MAX_DISPLAY_LENGTH ? `${safe.slice(0, MAX_DISPLAY_LENGTH)}...` : safe;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonBlankString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const cltError = (key: string, tokens: Array<string | number> = []): SfError =>
  new SfError(messages.getMessage(key, tokens), key);

const cltWarning = (key: string, tokens: Array<string | number> = []): void => {
  void Lifecycle.getInstance().emitWarning(messages.getMessage(key, tokens));
};
