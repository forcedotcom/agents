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
import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import { summarizeConversationRunResults, type CltTestSpec, type ConversationTestResultsResponse } from '../src';

const MOCKS = 'test/mocks/conversationTester';
const RESULTS_FILE = 'einstein_ai-testing_runs_3A2RZ0000000001_results.json';

const mock = (scenario: string): ConversationTestResultsResponse =>
  JSON.parse(readFileSync(`${MOCKS}/${scenario}/${RESULTS_FILE}`, 'utf8')) as ConversationTestResultsResponse;

const oneCase = (scorers: Array<{ scorerName: string; scorerResponse?: string }>): ConversationTestResultsResponse => ({
  status: 'SUCCESS',
  testCases: [{ testNumber: 1, testScorerResults: scorers }],
});

const spec: CltTestSpec = {
  name: 'Returns',
  testScope: 'CONVERSATION_LEVEL',
  subjectName: 'Returns_Agent',
  testCases: [{ conversationGoal: 'Greet the agent.' }, { conversationGoal: 'Ask for an email.' }],
};

describe('summarizeConversationRunResults', () => {
  it('summarizes a successful run in test number order, with verdicts and the suggestion', () => {
    const summary = summarizeConversationRunResults(mock('runSucceeded'));

    expect(summary.status).to.equal('SUCCESS');
    expect(summary).to.not.have.property('error');
    expect(summary.counts).to.deep.equal({ passed: 1, failed: 1, errors: 0, noResult: 0 });
    expect(summary.testCases.map((tc) => [tc.testNumber, tc.outcome])).to.deep.equal([
      [1, 'passed'],
      [2, 'failed'],
    ]);
    expect(summary.testCases[0].conversationGoal).to.equal('Greet the agent and ask what it can help with.');
    expect(summary.testCases[0].scorers).to.deep.equal([
      {
        key: 'task_resolution',
        label: 'Task Resolution Evaluation',
        outcome: 'scored',
        verdict: 'PASS',
        score: 5,
        explanation: 'The agent\'s reply "How can I help?" met the user\'s goal.',
      },
      {
        key: 'acceptance_criteria',
        label: 'Success Criteria Evaluation',
        outcome: 'scored',
        verdict: 'PASS',
        score: 1,
        explanation: '1/1 criteria passed (aggregate 1.0/1).',
      },
      {
        key: 'agent_improvement_cta',
        label: 'Agent Improvement Suggestions Evaluation',
        outcome: 'suggestion',
        explanation:
          "The agent's closing reply didn't offer a next step. Suggest a related task before ending the conversation.",
      },
    ]);
    expect(summary.testCases[1].scorers.map((scorer) => scorer.verdict)).to.deep.equal(['FAIL', 'FAIL', undefined]);
    // Action Evaluation returns the two values and no verdict (live shape); the CLI doesn't compare them.
    expect(summary.testCases[1].scorers[2]).to.deep.equal({
      key: 'action_sequence_match',
      label: 'Action Evaluation',
      outcome: 'comparison',
      expected: "['Draft_Email']",
      actual: "['draft_email']",
    });
  });

  it('lists an in-progress run with no-result scorers, and takes goals from the spec by test number', () => {
    const summary = summarizeConversationRunResults(mock('runInProgress'), { spec });

    expect(summary.status).to.equal('IN_PROGRESS');
    expect(summary.counts).to.deep.equal({ passed: 0, failed: 0, errors: 0, noResult: 2 });
    expect(summary.testCases.map((tc) => tc.conversationGoal)).to.deep.equal(['Greet the agent.', 'Ask for an email.']);
    expect(summary.testCases[0].scorers).to.deep.equal([
      { key: 'task_resolution', label: 'Task Resolution Evaluation', outcome: 'no-result' },
      { key: 'acceptance_criteria', label: 'Success Criteria Evaluation', outcome: 'no-result' },
    ]);
  });

  it('lists a FAILED run with its error and no-result scorers', () => {
    const summary = summarizeConversationRunResults(mock('savedRunFailed'));

    expect(summary.status).to.equal('FAILED');
    expect(summary.error?.errorCode).to.equal('SVC001');
    expect(summary.counts.noResult).to.equal(summary.testCases.length);
    expect(summary.testCases[0].scorers.map((scorer) => [scorer.key, scorer.outcome])).to.deep.equal([
      ['agent_handoff_match', 'no-result'],
      ['task_resolution', 'no-result'],
    ]);
  });

  it('shows the suggestion scorer skipped on its own as a suggestion, and the case as no-result', () => {
    const summary = summarizeConversationRunResults(
      oneCase([
        {
          scorerName: 'Agent Improvement Suggestions Evaluation',
          scorerResponse: JSON.stringify({
            value: 'Skipped: Task Resolution or Acceptance Criteria Required',
            evaluationType: 'evaluator.agent_improvement_cta',
            computeStatus: 'COMPLETED',
          }),
        },
      ])
    );
    expect(summary.testCases[0].outcome).to.equal('no-result');
    expect(summary.testCases[0].scorers[0]).to.deep.include({
      outcome: 'suggestion',
      explanation: 'Skipped: Task Resolution or Acceptance Criteria Required',
    });
  });

  it('counts an ERROR verdict as an error, ahead of a failure', () => {
    const summary = summarizeConversationRunResults(
      oneCase([
        { scorerName: 'Task Resolution Evaluation', scorerResponse: '{"status":"FAIL","score":0}' },
        { scorerName: 'Action Evaluation', scorerResponse: '{"status":"ERROR","reasoning":"The agent failed."}' },
      ])
    );
    expect(summary.testCases[0].outcome).to.equal('error');
    expect(summary.testCases[0].scorers[1]).to.deep.equal({
      key: 'action_sequence_match',
      label: 'Action Evaluation',
      outcome: 'scored',
      verdict: 'ERROR',
      explanation: 'The agent failed.',
    });
    expect(summary.counts).to.deep.equal({ passed: 0, failed: 0, errors: 1, noResult: 0 });
  });

  it('keeps a custom scorer without a key, and treats a response with no status as no result', () => {
    const summary = summarizeConversationRunResults(
      oneCase([
        { scorerName: 'Billing Tone', scorerResponse: '{"status":"Pass","score":1}' },
        { scorerName: 'Task Resolution Evaluation', scorerResponse: 'not json' },
      ])
    );
    expect(summary.testCases[0].scorers).to.deep.equal([
      { label: 'Billing Tone', outcome: 'scored', verdict: 'PASS', score: 1 },
      { key: 'task_resolution', label: 'Task Resolution Evaluation', outcome: 'no-result' },
    ]);
    expect(summary.testCases[0].outcome).to.equal('no-result');
  });

  it('reports Agent Handoff Evaluation as a comparison', () => {
    const summary = summarizeConversationRunResults(
      oneCase([
        {
          scorerName: 'Agent Handoff Evaluation',
          scorerResponse:
            '{"actualValue":"[\'Sales_Assistant_AEA\', \'Sales_Assistant_AEA\']","expectedValue":"[\'Sales_Assistant_AEA\']"}',
        },
      ])
    );
    expect(summary.testCases[0].scorers[0]).to.deep.equal({
      key: 'agent_handoff_match',
      label: 'Agent Handoff Evaluation',
      outcome: 'comparison',
      expected: "['Sales_Assistant_AEA']",
      actual: "['Sales_Assistant_AEA', 'Sales_Assistant_AEA']",
    });
  });

  it('leaves a comparison out of the outcome, and a case with only comparisons has no result', () => {
    const comparison = {
      scorerName: 'Subagent Evaluation',
      scorerResponse: '{"actualValue":"[pft_checks]","expectedValue":"[PFT_SOMA_Sub]"}',
    };
    const passed = summarizeConversationRunResults(
      oneCase([{ scorerName: 'Task Resolution Evaluation', scorerResponse: '{"status":"Pass"}' }, comparison])
    );
    expect(passed.testCases[0].outcome).to.equal('passed');
    expect(passed.testCases[0].scorers[1]).to.deep.include({
      key: 'topic_sequence_match',
      outcome: 'comparison',
      expected: '[PFT_SOMA_Sub]',
      actual: '[pft_checks]',
    });
    expect(summarizeConversationRunResults(oneCase([comparison])).testCases[0].outcome).to.equal('no-result');
  });

  it('treats a test case without scorers as no result', () => {
    const summary = summarizeConversationRunResults({ status: 'SUCCESS', testCases: [{ testNumber: 1 }] });
    expect(summary.testCases[0]).to.deep.equal({ testNumber: 1, outcome: 'no-result', scorers: [] });
  });
});
