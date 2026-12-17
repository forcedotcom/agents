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
import { expect } from 'chai';
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { Connection, SfError } from '@salesforce/core';
import {
  ConversationTester,
  normalizeConversationTestResults,
  parseConversationScorerResponse,
} from '../src/conversationTester';
import { MaybeMock } from '../src/maybe-mock';
import type { EphemeralConversationTestInput } from '../src/types';

const MOCKS = 'test/mocks/conversationTester';

const ephemeralInput: EphemeralConversationTestInput = {
  agentId: '0XxRZ0000000001',
  agentVersionId: '0X9RZ0000000001',
  maxTurns: 5,
  testCases: [{ number: 1, conversationGoal: 'Check the status of my order' }],
};

describe('ConversationTester', () => {
  const $$ = new TestContext();
  let testOrg: MockTestOrgData;
  let connection: Connection;

  beforeEach(async () => {
    $$.inProject(true);
    testOrg = new MockTestOrgData();
    connection = await testOrg.getConnection();
    connection.instanceUrl = 'https://mydomain.salesforce.com';
    // restore the connection sandbox so that it doesn't override the builtin mocking (MaybeMock)
    $$.SANDBOXES.CONNECTION.restore();
  });

  afterEach(() => {
    delete process.env.SF_MOCK_DIR;
  });

  const useMocks = (scenario: string): void => {
    process.env.SF_MOCK_DIR = `${MOCKS}/${scenario}`;
  };

  const expectError = async (promise: Promise<unknown>): Promise<SfError> => {
    try {
      await promise;
    } catch (e) {
      return e as SfError;
    }
    expect.fail('expected the call to throw');
  };

  describe('runEphemeral', () => {
    it('returns completed results with the JSON-string fields decoded', async () => {
      useMocks('completed');
      const results = await new ConversationTester(connection).runEphemeral(ephemeralInput);

      expect(results.status).to.equal('Completed');
      expect(results.summary).to.deep.equal({ totalNumberOfTestCases: 2, taskResolutionPassPercent: 50 });
      expect(results.testCases.map((tc) => tc.testNumber)).to.deep.equal([1, 2]);
      expect(JSON.parse(results.testCases[0].subjectResponse!)).to.deep.equal({
        status: 'COMPLETED',
        completionReason: 'GOAL_ACHIEVED',
      });
      expect(JSON.parse(results.testCases[0].testScorerResults![0].scorerResponse!)).to.include({ status: 'PASS' });
    });

    it('returns a Failed run that has test cases, so each case can be reported', async () => {
      useMocks('agentFailed');
      const results = await new ConversationTester(connection).runEphemeral(ephemeralInput);

      expect(results.status).to.equal('Failed');
      expect(results.testCases).to.have.length(1);
      expect(parseConversationScorerResponse(results.testCases[0].testScorerResults![0].scorerResponse)).to.deep.equal({
        status: 'ERROR',
        reasoning: 'The agent under test failed during the simulated conversation.',
      });
    });

    it('throws with the server message when HTTP 200 says the input was rejected', async () => {
      useMocks('rejected');
      const error = await expectError(new ConversationTester(connection).runEphemeral(ephemeralInput));

      expect(error.name).to.equal('ConversationTestRejectedError');
      expect(error.message).to.equal(
        "The conversation-level test run was rejected: 'maxTurns' must be in the range [1, 30]"
      );
      expect(error.actions).to.deep.equal(['Fix the input the message names, then run again.']);
    });

    it('throws a generic reason when a rejected run has no error message or test cases', async () => {
      useMocks('rejectedNoMessage');
      const error = await expectError(new ConversationTester(connection).runEphemeral(ephemeralInput));

      expect(error.name).to.equal('ConversationTestRejectedError');
      expect(error.message).to.equal(
        "The conversation-level test run was rejected: The server didn't return a reason."
      );
    });

    it('throws a generic reason when the response body is empty', async () => {
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves(undefined);
      const error = await expectError(new ConversationTester(connection).runEphemeral(ephemeralInput));

      expect(error.name).to.equal('ConversationTestRejectedError');
      expect(error.message).to.equal(
        "The conversation-level test run was rejected: The server didn't return a reason."
      );
    });
  });

  describe('saved-suite lifecycle', () => {
    const agentId = '0XxRZ0000000001';
    const suiteId = '1wbRZ0000000001';
    const rawHeaders = { 'X-Chatter-Entity-Encoding': 'false' };

    it('listTestSuites returns conversation-level suites with HTML entities decoded', async () => {
      useMocks('lifecycle');
      const suites = await new ConversationTester(connection).listTestSuites(agentId);
      expect(suites).to.deep.equal([
        {
          testSuiteId: suiteId,
          worksheetId: '1wsRZ0000000001',
          name: 'Orders & Returns',
          createdDate: '2026-12-01T10:00:00.000Z',
          testType: 'CONVERSATION_LEVEL',
        },
      ]);
    });

    it('listTestSuites sends the test type and asks for raw strings', async () => {
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({});
      expect(await new ConversationTester(connection).listTestSuites(agentId, 'TURN_LEVEL')).to.deep.equal([]);
      expect(request.firstCall.args).to.deep.equal([
        'GET',
        `/einstein/ai-testing/agents/${agentId}/test-suites?testType=TURN_LEVEL`,
        undefined,
        rawHeaders,
      ]);
    });

    it('getTestCases decodes an HTML-encoded payload so it can be sent back with PATCH unchanged', async () => {
      useMocks('lifecycle');
      const response = await new ConversationTester(connection).getTestCases(suiteId);
      const [testCase] = response.testCases;
      expect(testCase.conversationGoal).to.equal('Cancel my order "A-100"');
      expect(testCase.successCriteria).to.equal('The agent cancels the order & confirms it');
      expect(testCase.expectedSubagents).to.equal('["Order_Management"]');
      expect(testCase.expectedActions).to.equal('["Cancel_Order"]');
      expect(JSON.parse(testCase.expectedActions!)).to.deep.equal(['Cancel_Order']);
      expect(testCase.contextVariables).to.deep.equal([{ variableName: 'Channel', variableValue: '<web>' }]);
      // eslint-disable-next-line camelcase
      expect(testCase.connections).to.deep.equal({ surface_config: { surfaceType: 'Messaging' } });
      expect(response.scorers).to.deep.equal([
        { name: 'task_resolution', scorerType: 'OOTB' },
        { name: 'Tone_Check', scorerType: 'Custom', status: 'Draft' },
      ]);
    });

    it('getTestCases asks for raw strings and defaults missing fields', async () => {
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({});
      expect(await new ConversationTester(connection).getTestCases(suiteId)).to.deep.equal({
        testSuiteId: suiteId,
        testCases: [],
      });
      expect(request.firstCall.args).to.deep.equal([
        'GET',
        `/einstein/ai-testing/conversation-test-suites/${suiteId}/test-cases`,
        undefined,
        rawHeaders,
      ]);
    });

    it('patchTestCases sends the changes and returns per-change results', async () => {
      useMocks('patchTestCases');
      const response = await new ConversationTester(connection).patchTestCases(suiteId, [
        { changeType: 'ADD', testCase: { conversationGoal: 'Return an item' } },
        { changeType: 'UPDATE', testCaseId: '0WRRZ0000000001', testCase: { expectedActions: '["Cancel_Order"]' } },
        { changeType: 'DELETE', testCaseId: '0WRRZ0000000003' },
      ]);
      expect(response.results.map((r) => r.status)).to.deep.equal(['SUCCESS', 'FAILED', 'SUCCESS']);
      expect(response.results[0].testCaseId).to.equal('0WRRZ0000000002');
      expect(response.results[1].message).to.equal('Test suite has no Expected Actions column.');
    });

    it('patchTestCases sends the body as is', async () => {
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({});
      const changes = [
        {
          changeType: 'UPDATE' as const,
          testCaseId: '0WRRZ0000000001',
          testCase: { expectedActions: '["Cancel_Order"]', successCriteria: 'Says "done" & <confirms>' },
        },
      ];
      expect(await new ConversationTester(connection).patchTestCases(suiteId, changes)).to.deep.equal({
        results: [],
      });
      expect(request.firstCall.args).to.deep.equal([
        'PATCH',
        `/einstein/ai-testing/conversation-test-suites/${suiteId}/test-cases`,
        { changes },
        rawHeaders,
      ]);
    });

    it('patchTestCases throws without calling the server when there are no changes', async () => {
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request');
      const error = await expectError(new ConversationTester(connection).patchTestCases(suiteId, []));
      expect(error.name).to.equal('NoTestCaseChangesError');
      expect(request.called).to.equal(false);
    });

    it('deleteTestSuite returns the server status', async () => {
      useMocks('lifecycle');
      expect(await new ConversationTester(connection).deleteTestSuite(suiteId)).to.deep.equal({
        status: 'SUCCESS',
        statusMessage: `Test suite deleted successfully with Id: ${suiteId}`,
      });
    });

    it('getRunHistory returns runs with HTML entities decoded', async () => {
      useMocks('lifecycle');
      const { runs } = await new ConversationTester(connection).getRunHistory({ agentId });
      expect(runs.map((r) => r.runId)).to.deep.equal(['3A2RZ0000000002', '3A2RZ0000000001']);
      expect(runs[0].createdByName).to.equal("O'Brien");
      expect(runs[0].summary).to.include({ overallPassPercent: 100, acceptanceCriteriaPassPercent: 100 });
      expect(runs[1].statusMessage).to.equal('Agent "v1" isn\'t active');
    });

    it('getRunHistory sends only the filters that are set', async () => {
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({});
      const tester = new ConversationTester(connection);
      expect(await tester.getRunHistory({ agentId })).to.deep.equal({ runs: [] });
      await tester.getRunHistory({ agentId, agentVersionId: '0X9RZ0000000001', testSuiteId: suiteId, limit: 5 });
      expect(request.firstCall.args).to.deep.equal([
        'GET',
        `/einstein/ai-testing/run-history?agentId=${agentId}&testType=CONVERSATION_LEVEL`,
        undefined,
        rawHeaders,
      ]);
      expect(request.secondCall.args[1]).to.equal(
        `/einstein/ai-testing/run-history?agentId=${agentId}&testType=CONVERSATION_LEVEL&agentVersionId=0X9RZ0000000001&testSuiteId=${suiteId}&limit=5`
      );
    });
  });
});

describe('normalizeConversationTestResults', () => {
  it('decodes entities and leaves missing fields missing', () => {
    const normalized = normalizeConversationTestResults({
      status: 'Completed',
      testCases: [
        { testNumber: 1, subjectResponse: '{&quot;a&quot;:1}', testScorerResults: [{ scorerName: 'task_resolution' }] },
        { testNumber: 2 },
      ],
    });

    expect(normalized.testCases[0].subjectResponse).to.equal('{"a":1}');
    expect(normalized.testCases[0].testScorerResults).to.deep.equal([
      { scorerName: 'task_resolution', scorerResponse: undefined },
    ]);
    expect(normalized.testCases[1]).to.deep.equal({
      testNumber: 2,
      subjectResponse: undefined,
      testScorerResults: undefined,
    });
  });
});

describe('parseConversationScorerResponse', () => {
  it('reads top-level fields', () => {
    expect(parseConversationScorerResponse('{"status":"PASS","score":5,"reasoning":"ok"}')).to.deep.equal({
      status: 'PASS',
      score: 5,
      reasoning: 'ok',
    });
  });

  it('prefers fields under content, and falls back to explanation', () => {
    expect(
      parseConversationScorerResponse('{"status":"IGNORED","content":{"status":"FAIL","score":1.5,"explanation":"no"}}')
    ).to.deep.equal({ status: 'FAIL', score: 1.5, reasoning: 'no' });
  });

  it('does not decode HTML entities again, so literal entity text in the reasoning is kept', () => {
    expect(
      parseConversationScorerResponse('{"status":"PASS","reasoning":"Said &amp;quot;done&amp;quot;."}')
    ).to.deep.equal({
      status: 'PASS',
      reasoning: 'Said &amp;quot;done&amp;quot;.',
    });
  });

  it('parses a response that runEphemeral decoded once, when the reasoning has encoded entity text', () => {
    const [testCase] = normalizeConversationTestResults({
      status: 'Completed',
      testCases: [
        {
          testNumber: 1,
          testScorerResults: [
            {
              scorerName: 'task_resolution',
              scorerResponse:
                '{&quot;status&quot;:&quot;PASS&quot;,&quot;reasoning&quot;:&quot;Said &amp;amp;quot;done&amp;amp;quot;.&quot;}',
            },
          ],
        },
      ],
    }).testCases;
    expect(parseConversationScorerResponse(testCase.testScorerResults![0].scorerResponse)).to.deep.equal({
      status: 'PASS',
      reasoning: 'Said &amp;quot;done&amp;quot;.',
    });
  });

  it('drops fields of an unexpected type', () => {
    expect(parseConversationScorerResponse('{"status":1,"score":true,"reasoning":{}}')).to.deep.equal({});
  });

  it('returns undefined for missing, invalid or non-object responses', () => {
    expect(parseConversationScorerResponse(undefined)).to.equal(undefined);
    expect(parseConversationScorerResponse('')).to.equal(undefined);
    expect(parseConversationScorerResponse('not json')).to.equal(undefined);
    expect(parseConversationScorerResponse('[1,2]')).to.equal(undefined);
    expect(parseConversationScorerResponse('null')).to.equal(undefined);
  });
});
