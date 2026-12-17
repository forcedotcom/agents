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

import { Lifecycle, Messages } from '@salesforce/core';
import type {
  CltTestCase,
  CltTestCaseScorer,
  CltTestSpec,
  ConversationTestCaseChange,
  ConversationTestCaseChangeFields,
  ConversationTestCasesResponse,
  SavedConversationTestCase,
} from './types';
import { CltScorerCatalog, cltScorerApiName, type KnownCltScorerName } from './cltScorerCatalog';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/agents', 'cltSuite');

/**
 * Saved-suite columns that hold a scorer's per-test-case `expected` value. A saved suite has its scorers
 * at the suite level; only these three keep an expected value on each test case that the API reads and writes.
 */
const EXPECTED_VALUE_FIELDS = {
  // eslint-disable-next-line camelcase
  acceptance_criteria: 'successCriteria',
  // eslint-disable-next-line camelcase
  topic_sequence_match: 'expectedSubagents',
  // eslint-disable-next-line camelcase
  action_sequence_match: 'expectedActions',
} as const satisfies Partial<Record<KnownCltScorerName, keyof SavedConversationTestCase>>;

type ExpectedValueScorer = keyof typeof EXPECTED_VALUE_FIELDS;
type ExpectedValueField = (typeof EXPECTED_VALUE_FIELDS)[ExpectedValueScorer];

const CONTEXT_PREFIX = '$Context.';

/** One change `diffCltSpecWithSavedSuite` found, with what a preview shows about it. */
export type CltSuiteChange = {
  change: ConversationTestCaseChange;
  /** 1-based position in the spec. Undefined for a DELETE. */
  testCaseNumber?: number;
  conversationGoal: string;
  /** For an UPDATE, the spec fields that differ, such as `conversationGoal` or `scorers.acceptance_criteria`. */
  fields: string[];
};

export type CltSuiteDiff = {
  changes: CltSuiteChange[];
  /** Test cases whose `id` isn't in the saved suite. No change is made for them. */
  unknownIds: Array<{ testCaseNumber: number; id: string }>;
  /** Test cases that repeat an earlier test case's `id`. */
  duplicateIds: Array<{ testCaseNumber: number; id: string }>;
};

/**
 * Converts a saved suite's test cases to a conversation-level test spec. Each test case keeps its `id`, so
 * `diffCltSpecWithSavedSuite` can match it later.
 *
 * Each test case lists the suite's scorers, with the test case's expected value for Success Criteria,
 * Subagents Assertion and Action Assertion. A scorer that needs an expected value the test case doesn't have
 * is left out of that test case. Scorers the spec can't describe (custom scorers, and scorers whose
 * expected value the API doesn't return) and `expectedResponseFormat` values are left out with a warning;
 * they stay on the saved suite.
 *
 * @param saved - The `getTestCases` response.
 * @param options.name - The spec `name`. Defaults to the suite ID; the API doesn't return the suite's name.
 * @param options.subjectName - The published agent's API name. Omit when it isn't known; add it to the spec
 * before running it.
 */
export const savedSuiteToCltSpec = (
  saved: ConversationTestCasesResponse,
  options: { name?: string; subjectName?: string } = {}
): CltTestSpec => {
  const scorerNames = suiteScorerNames(saved);
  const testCases = saved.testCases.map((testCase) => toSpecTestCase(testCase, scorerNames));
  if (saved.testCases.some((testCase) => isNonBlank(testCase.expectedResponseFormat))) {
    warn('cltSuiteResponseFormatSkipped');
  }
  return {
    name: options.name ?? saved.testSuiteId,
    testScope: 'CONVERSATION_LEVEL',
    ...(options.subjectName ? { subjectType: 'AGENT' as const, subjectName: options.subjectName } : {}),
    testCases,
  };
};

/**
 * Compares a validated spec with a saved suite, and returns the changes that make the suite match the spec:
 * - A test case with an `id` in the suite is updated, with only the fields that differ. Unchanged test cases
 * aren't sent.
 * - A test case without an `id` is added.
 * - A saved test case whose `id` isn't in the spec is deleted.
 *
 * The fields compared are `conversationGoal`, `contextVariables`, `connections`, and the `expected` values of
 * `acceptance_criteria`, `topic_sequence_match` and `action_sequence_match`. Removing one of those scorers, or
 * a context variable, clears its value. Removing `connections` doesn't clear it. Other scorer changes can't be
 * made per test case and aren't compared.
 *
 * When `unknownIds` or `duplicateIds` isn't empty, don't apply the changes.
 */
export const diffCltSpecWithSavedSuite = (spec: CltTestSpec, saved: ConversationTestCasesResponse): CltSuiteDiff => {
  const savedById = new Map(saved.testCases.map((testCase) => [testCase.testCaseId, testCase]));
  const seen = new Set<string>();
  const changes: CltSuiteChange[] = [];
  const unknownIds: CltSuiteDiff['unknownIds'] = [];
  const duplicateIds: CltSuiteDiff['duplicateIds'] = [];

  spec.testCases.forEach((testCase, idx) => {
    const testCaseNumber = idx + 1;
    const desired = toChangeFields(testCase);
    if (testCase.id === undefined) {
      changes.push({
        change: {
          changeType: 'ADD',
          testCase: { ...withoutBlanks(desired), conversationGoal: testCase.conversationGoal },
        },
        testCaseNumber,
        conversationGoal: testCase.conversationGoal,
        fields: [],
      });
      return;
    }
    const id = testCase.id.trim();
    if (seen.has(id)) {
      duplicateIds.push({ testCaseNumber, id });
      return;
    }
    seen.add(id);
    const current = savedById.get(id);
    if (!current) {
      unknownIds.push({ testCaseNumber, id });
      return;
    }
    const { fields, testCase: updated } = changedFields(desired, current);
    if (fields.length > 0) {
      changes.push({
        change: { changeType: 'UPDATE', testCaseId: id, testCase: updated },
        testCaseNumber,
        conversationGoal: testCase.conversationGoal,
        fields,
      });
    }
  });

  saved.testCases
    .filter((testCase) => !seen.has(testCase.testCaseId))
    .forEach((testCase) =>
      changes.push({
        change: { changeType: 'DELETE', testCaseId: testCase.testCaseId },
        conversationGoal: testCase.conversationGoal,
        fields: [],
      })
    );

  return { changes, unknownIds, duplicateIds };
};

// ---------------------------------------------------------------------------
// Saved suite → spec
// ---------------------------------------------------------------------------

/**
 * The suite's scorers that a spec can describe, by API key. Before Core returned `scorers` (264), only the
 * expected-value columns show which scorers a suite has, so those and `task_resolution` are used.
 */
const suiteScorerNames = (saved: ConversationTestCasesResponse): KnownCltScorerName[] => {
  if (saved.scorers === undefined) {
    const present = (Object.keys(EXPECTED_VALUE_FIELDS) as ExpectedValueScorer[]).filter((name) =>
      saved.testCases.some((testCase) => isNonBlank(testCase[EXPECTED_VALUE_FIELDS[name]]))
    );
    return ['task_resolution', ...present];
  }

  const names: KnownCltScorerName[] = [];
  const skipped: string[] = [];
  saved.scorers.forEach((scorer) => {
    const apiName = scorer.scorerType === 'OOTB' ? cltScorerApiName(scorer.name) : undefined;
    const describable =
      apiName !== undefined && (!CltScorerCatalog[apiName].needsExpected || apiName in EXPECTED_VALUE_FIELDS);
    if (apiName && describable) {
      if (!names.includes(apiName)) names.push(apiName);
    } else {
      skipped.push(scorer.name);
    }
  });
  if (skipped.length > 0) {
    warn('cltSuiteScorersSkipped', [skipped.join(', ')]);
  }
  return names;
};

const toSpecTestCase = (testCase: SavedConversationTestCase, scorerNames: KnownCltScorerName[]): CltTestCase => {
  const scorers = scorerNames.flatMap((name): CltTestCaseScorer[] => {
    if (!(name in EXPECTED_VALUE_FIELDS)) {
      return [{ name }];
    }
    const expected = testCase[EXPECTED_VALUE_FIELDS[name as ExpectedValueScorer]];
    return isNonBlank(expected) ? [{ name, expected }] : [];
  });
  const surfaceType = testCase.connections?.surface_config?.surfaceType;
  return {
    id: testCase.testCaseId,
    conversationGoal: testCase.conversationGoal,
    ...(testCase.contextVariables?.length
      ? {
          contextVariables: testCase.contextVariables.map((cv) => ({
            name: cv.variableName,
            value: cv.variableValue ?? '',
          })),
        }
      : {}),
    ...(isNonBlank(surfaceType) ? { connections: { surfaceType } } : {}),
    ...(scorers.length ? { scorers } : {}),
  };
};

// ---------------------------------------------------------------------------
// Spec → changes
// ---------------------------------------------------------------------------

/** The PATCH fields a spec test case describes. Expected values are `''` when the spec has no such scorer. */
const toChangeFields = (
  testCase: CltTestCase
): Required<Pick<ConversationTestCaseChangeFields, 'conversationGoal' | ExpectedValueField | 'contextVariables'>> &
  Pick<ConversationTestCaseChangeFields, 'connections'> => {
  const expected = (field: ExpectedValueField): string =>
    testCase.scorers?.find((scorer) => {
      const apiName = cltScorerApiName(scorer.name);
      return (
        apiName !== undefined &&
        apiName in EXPECTED_VALUE_FIELDS &&
        EXPECTED_VALUE_FIELDS[apiName as ExpectedValueScorer] === field
      );
    })?.expected ?? '';
  return {
    conversationGoal: testCase.conversationGoal,
    successCriteria: expected('successCriteria'),
    expectedSubagents: expected('expectedSubagents'),
    expectedActions: expected('expectedActions'),
    contextVariables: (testCase.contextVariables ?? []).map((cv) => ({
      variableName: bareName(cv.name),
      variableValue: cv.value,
    })),
    ...(testCase.connections
      ? // eslint-disable-next-line camelcase
        { connections: { surface_config: { surfaceType: testCase.connections.surfaceType } } }
      : {}),
  };
};

/** Drops blank expected values and an empty context variable list, which an ADD doesn't need to send. */
const withoutBlanks = (fields: ReturnType<typeof toChangeFields>): ConversationTestCaseChangeFields => {
  const { successCriteria, expectedSubagents, expectedActions, contextVariables, ...rest } = fields;
  return {
    ...rest,
    ...(successCriteria ? { successCriteria } : {}),
    ...(expectedSubagents ? { expectedSubagents } : {}),
    ...(expectedActions ? { expectedActions } : {}),
    ...(contextVariables.length ? { contextVariables } : {}),
  };
};

const changedFields = (
  desired: ReturnType<typeof toChangeFields>,
  current: SavedConversationTestCase
): { fields: string[]; testCase: ConversationTestCaseChangeFields } => {
  const fields: string[] = [];
  const testCase: ConversationTestCaseChangeFields = {};

  if (desired.conversationGoal !== current.conversationGoal) {
    fields.push('conversationGoal');
    testCase.conversationGoal = desired.conversationGoal;
  }

  (Object.entries(EXPECTED_VALUE_FIELDS) as Array<[ExpectedValueScorer, ExpectedValueField]>).forEach(
    ([scorer, field]) => {
      if (desired[field] !== (current[field] ?? '')) {
        fields.push(`scorers.${scorer}`);
        testCase[field] = desired[field];
      }
    }
  );

  // A context variable that's only in the suite is cleared: PATCH skips variables it isn't sent.
  const currentVariables = new Map(
    (current.contextVariables ?? []).map((cv) => [bareName(cv.variableName), cv.variableValue ?? ''])
  );
  const desiredNames = new Set(desired.contextVariables.map((cv) => cv.variableName));
  const variables = [
    ...desired.contextVariables.filter((cv) => currentVariables.get(cv.variableName) !== cv.variableValue),
    ...[...currentVariables.entries()]
      .filter(([name, value]) => !desiredNames.has(name) && value !== '')
      .map(([variableName]) => ({ variableName, variableValue: '' })),
  ];
  if (variables.length > 0) {
    fields.push('contextVariables');
    testCase.contextVariables = variables;
  }

  const surfaceType = desired.connections?.surface_config.surfaceType;
  if (surfaceType !== undefined && surfaceType !== (current.connections?.surface_config?.surfaceType ?? '')) {
    fields.push('connections');
    testCase.connections = desired.connections;
  }

  return { fields, testCase };
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const bareName = (name: string): string => {
  const trimmed = name.trim();
  return trimmed.startsWith(CONTEXT_PREFIX) ? trimmed.substring(CONTEXT_PREFIX.length).trim() : trimmed;
};

const isNonBlank = (value: string | undefined): value is string => value !== undefined && value.trim() !== '';

const warn = (key: string, tokens: string[] = []): void => {
  void Lifecycle.getInstance().emitWarning(messages.getMessage(key, tokens));
};
