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

import type { SavedConversationTestCase } from './types';

/**
 * Where a CLT spec is headed. Limits and the allowed scorers differ:
 * - `ephemeral`: `conversation-tests/ephemeral-run`, run without saving.
 * - `saved`: `conversation-test-suites/create-and-run`, saved as a suite and then run.
 *
 * Add a value here for a new endpoint (for example generate-and-run), then add it to `targets` on each
 * scorer it supports.
 */
export type CltRunTarget = 'ephemeral' | 'saved';

/**
 * What a saved-suite command does with a spec: `create` a suite (create-and-run), `update` a saved suite's test
 * cases (PATCH test-cases) or `generate` test cases (generate-and-run). A scorer's `operations` limits it to some.
 */
export type CltSuiteOperation = 'create' | 'update' | 'generate';

/**
 * Scorer name in a conversation-level test (CLT) spec.
 *
 * The `(string & NonNullable<unknown>)` branch keeps this open, as `NgtScorerName` does: a scorer from a
 * newer Core release type-checks and is sent as written. `validateCltSpec` warns about names it doesn't
 * know, and Core is the gate.
 */
export type CltScorerName = KnownCltScorerName | (string & NonNullable<unknown>);

/**
 * Scorers the CLI knows for conversation-level tests (CLT), keyed by the API key the CLI sends.
 * A spec uses the API key, so a scorer copied from a Connect API payload works as is. `aliases` lists
 * other names a spec can use: the UI's name in snake case, such as `success_criteria` for
 * `acceptance_criteria`. Aliases are case-sensitive, like the API keys.
 *
 * Matches the Testing Center wizard rather than everything Core's create-and-run accepts: the server
 * list is `SFEvaluationServiceUtilImpl.getAllSelectableMetrics()` (Aura `getAllAvailableMetrics`), and the
 * wizard keeps the conversation-only evaluations plus `conversationAssertions()` for CONVERSATION_LEVEL.
 * Create-and-run also accepts the turn-level quality scorers (coherence, latency, ...), but the UI never
 * offers them for CLT, so the CLI warns about them.
 *
 * - `needsExpected` is Core's `requiresReferenceColumn()` (the scorer is rejected without `expectedValue`).
 * - `targets` lists the endpoints that score it correctly (see `CltRunTarget`). An empty list means
 * the scorer is in the wizard but no endpoint scores it correctly yet, so the CLI rejects it everywhere.
 * A scorer whose `targets` don't include the run's target gets a warning.
 * - `uiLabel` is the wizard label, so users can map what they see in the UI to the YAML key.
 *
 * Org gates still apply on the server: `acceptance_criteria` needs
 * `com.salesforce.agentforce.testing.center.acceptanceCriteria`, and `displayed_actions_assertion` needs
 * scoring for CLT enabled. The CLI can't read gates, so a closed gate surfaces as Core's error.
 *
 * `agent_handoff_match` (SOMA: the expected sub-agent) is rejected when running without saving: ephemeral-run
 * reads a `handoffAgent` field that Platform Metabolism never writes, so the verdict is always a quietly wrong
 * Fail. Create-and-run stores the expected agent and scores it (sent as a JSON list, `["Sales_Agent"]`; a bare name
 * fails the run with SVC001), so its `operations` is `create`: GET and PATCH test-cases can't read or set it
 * (W-25303097), and generate-and-run rejects it in Core.
 *
 * `agent_improvement_cta` returns suggestion text, not a verdict, and Core skips it unless the test case also
 * has `task_resolution` or `acceptance_criteria` (`requiresOneOf`).
 *
 * No Connect API returns this list today; update it when the wizard's CLT scorer list changes.
 */
export type KnownCltScorerName =
  | 'task_resolution'
  | 'acceptance_criteria'
  | 'topic_sequence_match'
  | 'action_sequence_match'
  | 'agent_handoff_match'
  | 'displayed_actions_assertion'
  | 'agent_improvement_cta';

/** Catalog row describing a single CLT scorer. */
export type CltScorerEntry = {
  /** Other names a spec can use for this scorer, such as the UI's name. Accepted without a warning. */
  aliases?: readonly string[];
  needsExpected: boolean;
  /** Endpoints that score it correctly. Empty: not available from the CLI yet. */
  targets: readonly CltRunTarget[];
  /** Endpoints that accept it but score it wrongly, so the CLI rejects it there. */
  rejectedTargets?: readonly CltRunTarget[];
  /** Saved-suite commands that can use it (see `CltSuiteOperation`). Undefined: all of them. */
  operations?: readonly CltSuiteOperation[];
  /**
   * The expected value is a list of names. Saved suites store it as a JSON list string, `["Sales_Agent"]`, as the
   * UI saves it, and the CLI converts the spec's value to that form.
   */
  expectedList?: boolean;
  /** Core skips the scorer unless the same test case also has one of these. */
  requiresOneOf?: readonly KnownCltScorerName[];
  /** Label shown in the Testing Center wizard. */
  uiLabel: string;
  /**
   * `scorerName` labels in saved-suite run results (`runs/{runId}/results`), newest first. Core renamed some
   * between releases, so every known label is kept.
   */
  resultLabels: readonly string[];
};

/* eslint-disable camelcase */
export const CltScorerCatalog: Readonly<Record<KnownCltScorerName, CltScorerEntry>> = {
  task_resolution: {
    needsExpected: false,
    targets: ['ephemeral', 'saved'],
    uiLabel: 'Task Resolution',
    resultLabels: ['Task Resolution Evaluation'],
  },
  acceptance_criteria: {
    aliases: ['success_criteria'],
    needsExpected: true,
    targets: ['ephemeral', 'saved'],
    uiLabel: 'Success Criteria',
    resultLabels: ['Success Criteria Evaluation', 'Acceptance Criteria Evaluation'],
  },
  topic_sequence_match: {
    aliases: ['subagents_assertion'],
    needsExpected: true,
    targets: ['ephemeral', 'saved'],
    expectedList: true,
    uiLabel: 'Subagents Assertion',
    // Saved-suite results have only { actualValue, expectedValue }, no verdict yet (W-25385699).
    resultLabels: ['Subagent Evaluation', 'Topic Evaluation'],
  },
  action_sequence_match: {
    aliases: ['action_assertion'],
    needsExpected: true,
    targets: ['ephemeral', 'saved'],
    expectedList: true,
    uiLabel: 'Action Assertion',
    // Label checked live on 264-patch (Dec 17). Results have only { actualValue, expectedValue }, no verdict yet
    // (W-25385699).
    resultLabels: ['Action Evaluation'],
  },
  agent_handoff_match: {
    needsExpected: true,
    targets: ['saved'],
    rejectedTargets: ['ephemeral'],
    operations: ['create'],
    expectedList: true,
    uiLabel: 'Agent Handoff',
    // Results have only { actualValue, expectedValue }, no verdict yet (live, Dec 18; W-25385699).
    resultLabels: ['Agent Handoff Evaluation'],
  },
  displayed_actions_assertion: {
    needsExpected: true,
    targets: ['saved'],
    uiLabel: 'Displayed Actions',
    resultLabels: ['Response Format Assertion', 'Displayed Actions Evaluation'],
  },
  agent_improvement_cta: {
    needsExpected: false,
    targets: ['saved'],
    requiresOneOf: ['task_resolution', 'acceptance_criteria'],
    uiLabel: 'Agent Improvement Suggestions',
    resultLabels: ['Agent Improvement Suggestions Evaluation'],
  },
} as const;
/* eslint-enable camelcase */

/**
 * Saved-suite test case fields that hold a scorer's per-test-case `expected` value. A saved suite has its scorers
 * at the suite level; only these three keep an expected value on each test case that GET and PATCH test-cases
 * read and write. The expected agent of `agent_handoff_match` isn't one of them (W-25303097).
 */
export const EXPECTED_VALUE_FIELDS = {
  // eslint-disable-next-line camelcase
  acceptance_criteria: 'successCriteria',
  // eslint-disable-next-line camelcase
  topic_sequence_match: 'expectedSubagents',
  // eslint-disable-next-line camelcase
  action_sequence_match: 'expectedActions',
} as const satisfies Partial<Record<KnownCltScorerName, keyof SavedConversationTestCase>>;

/** True when `s` is a key of `CltScorerCatalog` (an API key, not an alias such as `success_criteria`). */
export const isCltScorerName = (s: string): s is KnownCltScorerName =>
  Object.prototype.hasOwnProperty.call(CltScorerCatalog, s);

/**
 * The API key for a scorer name written in a spec: the API key (`acceptance_criteria`) or one of its
 * aliases (`success_criteria`, the UI's name). Returns undefined for a name the CLI doesn't know.
 */
export const cltScorerApiName = (name: string): KnownCltScorerName | undefined => {
  if (isCltScorerName(name)) {
    return name;
  }
  return (Object.keys(CltScorerCatalog) as KnownCltScorerName[]).find((key) =>
    CltScorerCatalog[key].aliases?.includes(name)
  );
};

/**
 * Scorer names that `target` scores correctly, in catalog order. For `saved`, a scorer limited to some
 * `operations` is listed only when `operation` is one of them.
 */
export const cltScorersFor = (target: CltRunTarget, operation?: CltSuiteOperation): KnownCltScorerName[] =>
  (Object.keys(CltScorerCatalog) as KnownCltScorerName[]).filter(
    (name) => CltScorerCatalog[name].targets.includes(target) && cltScorerAllowedFor(name, target, operation)
  );

/** False when `name` is limited to saved-suite `operations` and `operation` isn't one of them. */
export const cltScorerAllowedFor = (
  name: KnownCltScorerName,
  target: CltRunTarget,
  operation: CltSuiteOperation | undefined
): boolean => {
  const { operations } = CltScorerCatalog[name];
  return target !== 'saved' || !operations || (operation !== undefined && operations.includes(operation));
};

/**
 * The API key for a `scorerName` in saved-suite run results, such as `acceptance_criteria` for
 * "Success Criteria Evaluation". Returns undefined for a label the CLI doesn't know (a custom scorer, or a
 * scorer from a newer Core release).
 */
export const cltScorerForResultLabel = (label: string): KnownCltScorerName | undefined =>
  (Object.keys(CltScorerCatalog) as KnownCltScorerName[]).find((key) =>
    CltScorerCatalog[key].resultLabels.includes(label)
  );
