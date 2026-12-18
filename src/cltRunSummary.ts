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

import { type KnownCltScorerName, cltScorerForResultLabel } from './cltScorerCatalog';
import { parseConversationScorerResponse } from './conversationTester';
import type { CltTestSpec, ConversationTestCaseResult, ConversationTestResultsResponse } from './types';

/**
 * What a scorer returned:
 * - `scored`: a verdict (`verdict` is PASS, FAIL or ERROR).
 * - `suggestion`: text with no pass or fail (`agent_improvement_cta`). `explanation` has the text.
 * - `comparison`: the expected and actual values, with no verdict. Subagent, Action and Agent Handoff Evaluation
 * return only `{ actualValue, expectedValue }` per test case (live on 264-patch, Dec 17–18). Core works out their
 * pass rate only for the run summary, and doesn't publish the rule, so the CLI doesn't decide pass or fail per
 * test case. `expected` and `actual` have the values.
 * - `no-result`: nothing yet (the run is in progress) or nothing at all (the run failed; when one scorer fails,
 * none of the scorers has a result).
 */
export type CltScorerOutcome = 'scored' | 'no-result' | 'suggestion' | 'comparison';

/** Verdict of a scored scorer, upper-cased. Core sends `Pass` and `PASS`; anything but a pass or fail is `ERROR`. */
export type CltScorerVerdict = 'PASS' | 'FAIL' | 'ERROR';

/** One scorer's result in `summarizeConversationRunResults`. */
export type CltScorerSummary = {
  /** The scorer's API key, such as `acceptance_criteria`. Undefined for a custom scorer or a label the CLI doesn't know. */
  key?: KnownCltScorerName;
  /** The `scorerName` in the results, such as "Success Criteria Evaluation". */
  label: string;
  outcome: CltScorerOutcome;
  /** Set when `outcome` is `scored`. */
  verdict?: CltScorerVerdict;
  score?: number | string;
  /** The scorer's reasoning, or the suggestion text. */
  explanation?: string;
  /** Set when `outcome` is `comparison`: the expected value, as Core wrote it. */
  expected?: string;
  /** Set when `outcome` is `comparison`: what the agent did, as Core wrote it. */
  actual?: string;
};

/**
 * A test case's overall result, worst first: `error` (a scorer returned an error), `failed` (a scorer failed),
 * `no-result` (a scorer has no result, or nothing was scored), `passed` (every scored scorer passed).
 * Suggestions and comparisons don't count.
 */
export type CltTestCaseOutcome = 'error' | 'failed' | 'no-result' | 'passed';

/** One test case in `summarizeConversationRunResults`. */
export type CltTestCaseSummary = {
  /** The test case's 1-based position in the suite. */
  testNumber: number;
  /** From the results' test data set, or the spec's test case with the same number. */
  conversationGoal?: string;
  outcome: CltTestCaseOutcome;
  scorers: CltScorerSummary[];
};

/** A saved-suite run's results, ready to print. See `summarizeConversationRunResults`. */
export type CltRunSummary = {
  /** The run's status, for example `SUCCESS`, `IN_PROGRESS` or `FAILED`. */
  status: string;
  /** Why the run failed, when Core says. */
  error?: { errorCode?: string; errorMessage?: string; retryable?: boolean };
  testCases: CltTestCaseSummary[];
  /** Test cases by outcome, for the exit code. */
  counts: { passed: number; failed: number; errors: number; noResult: number };
};

/** `testDataSet` name of the conversation goal in saved-suite results. */
const GOAL_DATA_SET_NAME = 'Scenario';

const SUGGESTION_SCORERS: ReadonlySet<KnownCltScorerName> = new Set(['agent_improvement_cta']);

const OUTCOME_ORDER: readonly CltTestCaseOutcome[] = ['error', 'failed', 'no-result', 'passed'];

/**
 * Summarize a saved-suite run's results (`ConversationTester.getRunResults`) for printing and the exit code.
 *
 * Test cases are matched to the spec by `testNumber`, not `testCaseId`: `testCaseId` is the run's copy of the
 * test case, not the suite's. The goal comes from the results' test data set (`includeTestDataSet`) and falls
 * back to the spec.
 *
 * Works on any run status: an in-progress or failed run lists its test cases with `no-result` scorers.
 *
 * @param results - Results with plain JSON strings, as `getRunResults` returns them.
 * @param options.spec - The spec the suite was created from, for the goals when the results don't have them.
 */
export const summarizeConversationRunResults = (
  results: ConversationTestResultsResponse,
  options: { spec?: CltTestSpec } = {}
): CltRunSummary => {
  const testCases = [...results.testCases]
    .sort((a, b) => a.testNumber - b.testNumber)
    .map((testCase) => summarizeTestCase(testCase, options.spec));
  const count = (outcome: CltTestCaseOutcome): number => testCases.filter((tc) => tc.outcome === outcome).length;
  return {
    status: results.status,
    ...(results.errorRepresentation ? { error: results.errorRepresentation } : {}),
    testCases,
    counts: { passed: count('passed'), failed: count('failed'), errors: count('error'), noResult: count('no-result') },
  };
};

const summarizeTestCase = (testCase: ConversationTestCaseResult, spec: CltTestSpec | undefined): CltTestCaseSummary => {
  const scorers = (testCase.testScorerResults ?? []).map((scorer) =>
    summarizeScorer(scorer.scorerName, scorer.scorerResponse)
  );
  const conversationGoal =
    testCase.testDataSet?.find((entry) => entry.name === GOAL_DATA_SET_NAME)?.value ??
    spec?.testCases[testCase.testNumber - 1]?.conversationGoal;
  return {
    testNumber: testCase.testNumber,
    ...(conversationGoal !== undefined ? { conversationGoal } : {}),
    outcome: testCaseOutcome(scorers),
    scorers,
  };
};

const summarizeScorer = (label: string, scorerResponse: string | undefined): CltScorerSummary => {
  const key = cltScorerForResultLabel(label);
  const base = { ...(key ? { key } : {}), label };
  if (!scorerResponse) {
    return { ...base, outcome: 'no-result' };
  }
  const raw = parseObject(scorerResponse);
  // Agent Improvement Suggestions: `{ value, evaluationType, computeStatus }`, with no verdict. On its own it
  // says "Skipped: Task Resolution or Acceptance Criteria Required".
  const suggestion = raw && suggestionText(raw);
  if ((key && SUGGESTION_SCORERS.has(key)) || suggestion !== undefined) {
    return suggestion === undefined
      ? { ...base, outcome: 'no-result' }
      : { ...base, outcome: 'suggestion', explanation: suggestion };
  }
  // Subagent, Action and Agent Handoff Evaluation: `{ actualValue, expectedValue }`, with no verdict.
  if (
    raw &&
    raw.status === undefined &&
    (typeof raw.actualValue === 'string' || typeof raw.expectedValue === 'string')
  ) {
    return {
      ...base,
      outcome: 'comparison',
      ...(typeof raw.expectedValue === 'string' ? { expected: raw.expectedValue } : {}),
      ...(typeof raw.actualValue === 'string' ? { actual: raw.actualValue } : {}),
    };
  }
  const parsed = parseConversationScorerResponse(scorerResponse);
  const details = {
    ...(parsed?.score !== undefined ? { score: parsed.score } : {}),
    ...(parsed?.reasoning !== undefined ? { explanation: parsed.reasoning } : {}),
  };
  if (parsed?.status === undefined) {
    return { ...base, outcome: 'no-result', ...details };
  }
  return { ...base, outcome: 'scored', verdict: toVerdict(parsed.status), ...details };
};

const toVerdict = (status: string): CltScorerVerdict => {
  const upper = status.trim().toUpperCase();
  if (upper === 'PASS' || upper === 'PASSED') return 'PASS';
  if (upper === 'FAIL' || upper === 'FAILED') return 'FAIL';
  return 'ERROR';
};

const testCaseOutcome = (scorers: CltScorerSummary[]): CltTestCaseOutcome => {
  const outcomes = scorers
    .filter((scorer) => scorer.outcome !== 'suggestion' && scorer.outcome !== 'comparison')
    .map((scorer): CltTestCaseOutcome => {
      if (scorer.outcome === 'no-result') return 'no-result';
      if (scorer.verdict === 'PASS') return 'passed';
      return scorer.verdict === 'FAIL' ? 'failed' : 'error';
    });
  if (outcomes.length === 0) {
    return 'no-result';
  }
  return OUTCOME_ORDER.find((outcome) => outcomes.includes(outcome)) ?? 'passed';
};

/** The scorer response as a JSON object, or undefined when it isn't one. */
const parseObject = (scorerResponse: string): Record<string, unknown> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(scorerResponse);
  } catch {
    return undefined;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
};

/** The `value` text of a suggestion scorer's completed response, or undefined when it isn't one. */
const suggestionText = (response: Record<string, unknown>): string | undefined => {
  const { value, evaluationType, computeStatus } = response;
  const isSuggestion = typeof evaluationType === 'string' && evaluationType.endsWith('agent_improvement_cta');
  if (!isSuggestion || typeof value !== 'string' || (computeStatus !== undefined && computeStatus !== 'COMPLETED')) {
    return undefined;
  }
  return value;
};
