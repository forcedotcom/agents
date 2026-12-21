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
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { Connection, Lifecycle, SfError } from '@salesforce/core';
import { Duration } from '@salesforce/kit';
import {
  CONVERSATION_RUN_POLLING_EVENT,
  ConversationTester,
  normalizeConversationTestResults,
  parseConversationScorerResponse,
} from '../src/conversationTester';
import { MaybeMock } from '../src/maybe-mock';
import type { EphemeralConversationTestInput } from '../src/types';

const MOCKS = 'test/mocks/conversationTester';

/**
 * The error jsforce throws for a Connect error body (`[{ errorCode, message }]`): `HttpApiError`, named after the
 * error code, with no HTTP status.
 */
const connectError = (scenario: string, file: string): Error => {
  const [body] = JSON.parse(readFileSync(`${MOCKS}/${scenario}/${file}`, 'utf8')) as Array<{
    errorCode: string;
    message: string;
  }>;
  return Object.assign(new Error(body.message), { name: body.errorCode, errorCode: body.errorCode, data: body });
};
const RUN_FILE = 'einstein_ai-testing_test-suites_run.json';
const CREATE_FILE = 'einstein_ai-testing_conversation-test-suites_create-and-run.json';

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

    it('listTestSuites returns the conversation-level suites', async () => {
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

    it('listTestSuites asks for conversation-level suites as raw strings', async () => {
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({});
      expect(await new ConversationTester(connection).listTestSuites(agentId)).to.deep.equal([]);
      expect(request.firstCall.args).to.deep.equal([
        'GET',
        `/einstein/ai-testing/agents/${agentId}/test-suites?testType=CONVERSATION_LEVEL`,
        undefined,
        rawHeaders,
      ]);
    });

    it('getTestCases returns raw strings, keeping literal entity text, so they can be sent back with PATCH unchanged', async () => {
      useMocks('lifecycle');
      const response = await new ConversationTester(connection).getTestCases(suiteId);
      const [testCase] = response.testCases;
      expect(testCase.conversationGoal).to.equal('Cancel my order "A-100"');
      expect(testCase.successCriteria).to.equal('The agent replies with the literal text &amp; and confirms');
      expect(testCase.expectedSubagents).to.equal('["Order_Management"]');
      expect(testCase.expectedActions).to.equal('["Cancel_Order"]');
      expect(JSON.parse(testCase.expectedActions!)).to.deep.equal(['Cancel_Order']);
      expect(testCase.contextVariables).to.deep.equal([{ variableName: 'Channel', variableValue: '<web>' }]);
      expect(testCase.connections).to.deep.equal({ surfaceConfig: { surfaceType: 'Messaging' } });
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

    it('getRunHistory returns the runs', async () => {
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

  describe('saved-suite runs', () => {
    const runId = '3A2RZ0000000001';
    const suiteId = '1W4RZ0000000001';
    const rawHeaders = { 'X-Chatter-Entity-Encoding': 'false' };
    const agent = { agentId: '0XxRZ0000000001', agentVersionId: '0X9RZ0000000001' };

    it('createAndRun, generateAndRun and runTestSuite POST the body as is, asking for raw strings', async () => {
      const started = { status: 'SUCCESS', testSuiteId: suiteId, runId };
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves(started);
      const tester = new ConversationTester(connection);
      const create = { ...agent, name: 'Returns', testCases: [{ conversationGoal: 'Return an item.', maxTurns: 5 }] };
      const generate = { ...agent, name: 'Generated', numberOfTestCases: 3, scorers: ['task_resolution'] };

      expect(await tester.createAndRun(create)).to.deep.equal(started);
      expect(await tester.generateAndRun(generate)).to.deep.equal(started);
      expect(await tester.runTestSuite({ testSuiteId: suiteId })).to.deep.equal(started);
      expect(request.args).to.deep.equal([
        ['POST', '/einstein/ai-testing/conversation-test-suites/create-and-run', create, rawHeaders],
        ['POST', '/einstein/ai-testing/conversation-test-suites/generate-and-run', generate, rawHeaders],
        ['POST', '/einstein/ai-testing/test-suites/run', { testSuiteId: suiteId }, rawHeaders],
      ]);
    });

    it('getRunResults asks for raw strings and the test data set', async () => {
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({ status: 'IN_PROGRESS' });
      expect(await new ConversationTester(connection).getRunResults(runId, { includeTestDataSet: true })).to.deep.equal(
        { status: 'IN_PROGRESS', testCases: [] }
      );
      expect(request.firstCall.args).to.deep.equal([
        'GET',
        `/einstein/ai-testing/runs/${runId}/results?includeTestDataSet=true`,
        undefined,
        rawHeaders,
      ]);
    });

    it('getRunResults returns a FAILED run with its test cases and scorers without results', async () => {
      useMocks('savedRunFailed');
      const results = await new ConversationTester(connection).getRunResults(runId);
      expect(results.status).to.equal('FAILED');
      expect(results.errorRepresentation?.errorCode).to.equal('SVC001');
      expect(results.testCases[0].testNumber).to.equal(1);
      expect(results.testCases[0].testDataSet).to.deep.include({ name: 'Expected Agent', value: 'pft_checks' });
      expect(results.testCases[0].testScorerResults).to.deep.equal([
        { scorerName: 'Agent Handoff Evaluation' },
        { scorerName: 'Task Resolution Evaluation' },
      ]);
    });

    it("turns Core's error for an unknown run into ConversationRunNotFoundError", async () => {
      const npe = new SfError(
        'Cannot invoke "ai.workbench.shared.models.AITestSuiteRunJob.getStatus()" because "runJob" is null',
        'INTERNAL_SERVER_ERROR'
      );
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(npe);
      const tester = new ConversationTester(connection);

      const statusError = await expectError(tester.getRunStatus(runId));
      expect(statusError.name).to.equal('ConversationRunNotFoundError');
      expect(statusError.message).to.include(runId);
      expect((await expectError(tester.getRunResults(runId))).name).to.equal('ConversationRunNotFoundError');
    });

    it('passes other run errors through', async () => {
      const error = new SfError('Session expired or invalid', 'INVALID_SESSION_ID');
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(error);
      expect(await expectError(new ConversationTester(connection).getRunStatus(runId))).to.equal(error);
    });

    it('pollRun polls until the run is final and emits each status', async () => {
      process.env.SF_AGENT_TEST_POLLING_FREQUENCY_MS = '1';
      const statuses = [{ status: 'CREATED' }, { status: 'IN_PROGRESS' }, { status: 'FAILED', endTime: 'z' }];
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request');
      statuses.forEach((status, idx) => request.onCall(idx).resolves(status));
      const events: unknown[] = [];
      Lifecycle.getInstance().on(CONVERSATION_RUN_POLLING_EVENT, async (event) => {
        events.push(event);
      });
      try {
        expect(await new ConversationTester(connection).pollRun(runId)).to.deep.equal(statuses[2]);
      } finally {
        delete process.env.SF_AGENT_TEST_POLLING_FREQUENCY_MS;
        Lifecycle.getInstance().removeAllListeners(CONVERSATION_RUN_POLLING_EVENT);
      }
      expect(request.callCount).to.equal(3);
      expect(request.firstCall.args).to.deep.equal([
        'GET',
        `/einstein/ai-testing/runs/${runId}`,
        undefined,
        rawHeaders,
      ]);
      expect(events).to.deep.equal([
        { runId, status: 'CREATED' },
        { runId, status: 'IN_PROGRESS' },
        { runId, status: 'FAILED' },
      ]);
    });

    describe('pollRun', () => {
      beforeEach(() => {
        process.env.SF_AGENT_TEST_POLLING_FREQUENCY_MS = '1';
      });
      afterEach(() => {
        delete process.env.SF_AGENT_TEST_POLLING_FREQUENCY_MS;
      });
      const serverError = (): Error => Object.assign(new Error('Something broke'), { name: 'INTERNAL_SERVER_ERROR' });

      it('stops on any status other than NEW, CREATED or IN_PROGRESS, in any case', async () => {
        const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request');
        request.onCall(0).resolves({ status: 'new' });
        request.onCall(1).resolves({ status: 'In_Progress' });
        request.onCall(2).resolves({ status: 'CANCELLED' });
        expect(await new ConversationTester(connection).pollRun(runId)).to.deep.equal({ status: 'CANCELLED' });
        expect(request.callCount).to.equal(3);
      });

      it('retries a 5xx or a network error up to 2 times in a row', async () => {
        const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request');
        request.onCall(0).rejects(serverError());
        request.onCall(1).rejects(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
        request.onCall(2).resolves({ status: 'IN_PROGRESS' });
        request.onCall(3).rejects(serverError());
        request.onCall(4).resolves({ status: 'SUCCESS' });
        expect(await new ConversationTester(connection).pollRun(runId)).to.deep.equal({ status: 'SUCCESS' });
        expect(request.callCount).to.equal(5);
      });

      it('throws ConversationRunStatusFailedError after 2 retries, and at once for an error that is not transient', async () => {
        const cause = serverError();
        const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(cause);
        const error = await expectError(new ConversationTester(connection).pollRun(runId));
        expect(error.name).to.equal('ConversationRunStatusFailedError');
        expect(error.message).to.include(runId).and.include('after 3 tries');
        expect(error.cause).to.equal(cause);
        expect(request.callCount).to.equal(3);

        // PollingClient retries errors with this text until the timeout; pollRun's cap still holds.
        request.reset();
        request.rejects(new Error('socket hang up'));
        expect((await expectError(new ConversationTester(connection).pollRun(runId))).name).to.equal(
          'ConversationRunStatusFailedError'
        );
        expect(request.callCount).to.equal(3);

        const npe = Object.assign(new Error('Cannot invoke "x" because "runJob" is null'), {
          name: 'INTERNAL_SERVER_ERROR',
        });
        request.reset();
        request.rejects(npe);
        expect((await expectError(new ConversationTester(connection).pollRun(runId))).name).to.equal(
          'ConversationRunNotFoundError'
        );
        expect(request.callCount).to.equal(1);
      });

      it('throws the polling timeout when the run is still going', async () => {
        $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({ status: 'IN_PROGRESS' });
        const error = await expectError(
          new ConversationTester(connection).pollRun(runId, { timeout: Duration.milliseconds(20) })
        );
        expect(error.name).to.equal('PollingClientTimeout');
      });
    });

    it('createAndRun returns the new suite and run IDs', async () => {
      useMocks('createAndRun');
      const response = await new ConversationTester(connection).createAndRun({
        ...agent,
        name: 'Returns',
        testCases: [{ conversationGoal: 'Return an item.' }],
      });
      expect(response).to.deep.include({ status: 'SUCCESS', testSuiteId: suiteId, runId });
    });

    it('generateAndRun returns a saved suite without a run, not an error', async () => {
      useMocks('generateNoRun');
      const response = await new ConversationTester(connection).generateAndRun({
        ...agent,
        name: 'Generated',
        numberOfTestCases: 1,
        forceRun: false,
      });
      expect(response.testSuiteId).to.equal(suiteId);
      expect(response).to.not.have.property('runId');
      expect(response.statusMessage).to.include('Test run was not started');
    });

    it('getRunResults lists an in-progress run with its scorers and no results', async () => {
      useMocks('runInProgress');
      const results = await new ConversationTester(connection).getRunResults(runId);
      expect(results.status).to.equal('IN_PROGRESS');
      expect(results.testCases.map((tc) => tc.testNumber)).to.deep.equal([1, 2]);
      expect(results.testCases[0].testScorerResults?.every((scorer) => scorer.scorerResponse === undefined)).to.be.true;
    });
  });

  describe('saved-suite run errors', () => {
    const suiteId = '1W4RZ0000000001';
    const runId = '3A2RZ0000000001';

    it('runTestSuite turns a 404 for the suite into ConversationSuiteNotFoundError with the suite ID', async () => {
      const cause = connectError('suiteNotFound', RUN_FILE);
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(cause);
      const error = await expectError(new ConversationTester(connection).runTestSuite({ testSuiteId: suiteId }));
      expect(error.name).to.equal('ConversationSuiteNotFoundError');
      expect(error.message).to.include(suiteId);
      expect(error.actions?.join('\n')).to.include('agent test conversation list');
      expect(error.cause).to.equal(cause);
    });

    it('takes the suite ID from the message when the caller has none', async () => {
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(connectError('suiteNotFound', RUN_FILE));
      const error = await expectError(
        new ConversationTester(connection).createAndRun({ agentId: 'a', agentVersionId: 'v', name: 'n', testCases: [] })
      );
      expect(error.name).to.equal('ConversationSuiteNotFoundError');
      expect(error.message).to.include('1W4RZ0000000009');
    });

    it('leaves the suite ID out of a run-in-progress error from createAndRun, which has none yet', async () => {
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(connectError('runAlreadyInProgress', RUN_FILE));
      const error = await expectError(
        new ConversationTester(connection).createAndRun({ agentId: 'a', agentVersionId: 'v', name: 'n', testCases: [] })
      );
      expect(error.name).to.equal('ConversationRunInProgressNewSuiteError');
      expect(error.message).to.not.include('suite .');
      expect(error.actions?.join('\n')).to.not.match(/--suite-id\s*$/m);
    });

    it('runTestSuite turns a 400 for a run in progress into ConversationRunInProgressError', async () => {
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(connectError('runAlreadyInProgress', RUN_FILE));
      const error = await expectError(new ConversationTester(connection).runTestSuite({ testSuiteId: suiteId }));
      expect(error.name).to.equal('ConversationRunInProgressError');
      expect(error.message).to.include(suiteId);
      expect(error.actions?.join('\n')).to.include(`retrieve --suite-id ${suiteId}`);
    });

    it('runTestSuite turns an agent without its version into ConversationAgentVersionRequiredError', async () => {
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(connectError('agentVersionRequired', RUN_FILE));
      const error = await expectError(
        new ConversationTester(connection).runTestSuite({ testSuiteId: suiteId, agentId: '0XxRZ0000000001' })
      );
      expect(error.name).to.equal('ConversationAgentVersionRequiredError');
    });

    it("createAndRun and generateAndRun turn other 400s into ConversationTestRejectedError with Core's message", async () => {
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(connectError('customScorerRejected', CREATE_FILE));
      const tester = new ConversationTester(connection);
      const input = { agentId: 'a', agentVersionId: 'v', name: 'n' };
      for (const promise of [
        tester.createAndRun({ ...input, testCases: [{ conversationGoal: 'g' }] }),
        tester.generateAndRun({ ...input, numberOfTestCases: 1 }),
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await expectError(promise);
        expect(error.name).to.equal('ConversationTestRejectedError');
        expect(error.message).to.include("Custom scorer 'No_Such_Custom' doesn't exist.");
      }
    });

    it('reads the HTTP status when the error has one', async () => {
      const cause = Object.assign(new Error('Test suite not found for workbook: x'), { statusCode: 404 });
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(cause);
      const error = await expectError(new ConversationTester(connection).runTestSuite({ testSuiteId: suiteId }));
      expect(error.name).to.equal('ConversationSuiteNotFoundError');
    });

    it('passes through a message that only looks like a known one when the status differs, and other 5xx errors', async () => {
      const notFound = Object.assign(new Error('Test suite not found for workbook: x'), { name: 'BAD_REQUEST' });
      const serverError = Object.assign(new Error('Something broke'), { name: 'INTERNAL_SERVER_ERROR' });
      const request = $$.SANDBOX.stub(MaybeMock.prototype, 'request');
      request.onFirstCall().rejects(notFound).onSecondCall().rejects(serverError).onThirdCall().rejects('not an error');
      const tester = new ConversationTester(connection);
      expect((await expectError(tester.runTestSuite({ testSuiteId: suiteId }))).name).to.equal(
        'ConversationTestRejectedError'
      );
      expect(await expectError(tester.getRunStatus(runId))).to.equal(serverError);
      expect((await expectError(tester.getRunStatus(runId))).name).to.equal('not an error');
    });

    it('passes a 400 from getRunStatus and getRunResults through, since they submit nothing', async () => {
      const badId = Object.assign(new Error('Invalid id: 3A2'), { name: 'BAD_REQUEST' });
      $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(badId);
      const tester = new ConversationTester(connection);
      expect(await expectError(tester.getRunStatus('3A2'))).to.equal(badId);
      expect(await expectError(tester.getRunResults('3A2'))).to.equal(badId);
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
