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

import { Connection, Lifecycle, Messages, PollingClient, StatusResult } from '@salesforce/core';
import { Duration, env } from '@salesforce/kit';
import { MaybeMock } from './maybe-mock';
import { CtxLogger } from './ctxLogger';
import { decodeHtmlEntities, getHttpStatusCode } from './utils';
import type {
  AiTestSuiteListResponse,
  AiTestSuiteSummary,
  ConversationScorerOutcome,
  ConversationRunStatus,
  ConversationRunStatusResponse,
  ConversationSuiteRunResponse,
  ConversationTestCaseChange,
  ConversationTestCasesResponse,
  ConversationTestResultsResponse,
  CreateAndRunConversationTestSuiteInput,
  DeleteTestSuiteResponse,
  EphemeralConversationTestInput,
  GenerateConversationTestSuiteInput,
  PatchConversationTestCasesResponse,
  RunHistoryQuery,
  RunHistoryResponse,
  RunTestSuiteInput,
} from './types';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/agents', 'conversationTester');

let logger: CtxLogger;
const getLogger = (): CtxLogger => {
  if (!logger) {
    logger = CtxLogger.child('ConversationTester');
  }
  return logger;
};

const BASE_URL = '/einstein/ai-testing';

/**
 * Connect HTML-encodes output strings by default (`"` comes back as `&quot;`). This header turns that off, so a
 * test case read with GET can be sent back with PATCH unchanged.
 */
const RAW_OUTPUT_HEADERS = { 'X-Chatter-Entity-Encoding': 'false' };

const FINAL_RUN_STATUSES: readonly ConversationRunStatus[] = ['SUCCESS', 'FAILED', 'TERMINATED'];

/**
 * HTTP status of a Connect error. jsforce doesn't keep the status, only Connect's `errorCode` (as the error's
 * `name`), so the codes Core returns from the saved-suite endpoints are mapped back.
 */
const CONNECT_ERROR_STATUS: Readonly<Record<string, number>> = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  INTERNAL_SERVER_ERROR: 500,
};

/**
 * Core's saved-suite errors have no specific error codes, so they're told apart by HTTP status and message.
 * Core words them in English only. A message that no longer matches falls through to the next rule: a 400
 * becomes `ConversationTestRejectedError` with Core's message, and anything else is thrown as is.
 */
const SUITE_NOT_FOUND_MESSAGE = /Test suite not found/i;
const RUN_IN_PROGRESS_MESSAGE = /run may already be in progress/i;
const AGENT_VERSION_REQUIRED_MESSAGE = "'agentId' and 'agentVersionId' must both be provided together";
/**
 * `runs/{runId}` and `runs/{runId}/results` answer an unknown run ID with a 500 whose message is a null-pointer
 * error ("... because \"runJob\" is null"), not a 404.
 */
const UNKNOWN_RUN_MESSAGE = /"(?:runJob|aiTestSuiteRunJob)" is null/;

/** Lifecycle event emitted on each poll by `pollRun`, with the run ID and its status. */
export const CONVERSATION_RUN_POLLING_EVENT = 'CONVERSATION_TEST_RUN_POLLING_EVENT';

/**
 * A client for conversation-level tests (Testing Center). Build the request body with
 * `cltSpecToEphemeralInput`.
 *
 * **Example**
 *
 * Run without saving (synchronous):
 *
 * `const results = await new ConversationTester(connection).runEphemeral(cltSpecToEphemeralInput(spec, agent));`
 *
 * Edit a saved suite's test cases:
 *
 * `const { testCases } = await tester.getTestCases(suiteId);`
 * `await tester.patchTestCases(suiteId, [{ changeType: 'UPDATE', testCaseId, testCase: { expectedActions: '["Cancel_Order"]' } }]);`
 */
export class ConversationTester {
  private maybeMock: MaybeMock;

  public constructor(connection: Connection) {
    this.maybeMock = new MaybeMock(connection);
  }

  /**
   * Runs conversation tests without saving a suite, and waits for the results.
   *
   * The endpoint reports rejected input as HTTP 200 with `status: "Failed"` and no test cases;
   * that case, and an empty response body, throw `ConversationTestRejected` with the server's message. A `Failed` run that
   * has test cases (for example, the agent failed mid-conversation) is returned so the caller
   * can report each case.
   *
   * @param input - The request body, usually from `cltSpecToEphemeralInput`.
   * @returns The run results, with HTML entities decoded in the JSON-string fields.
   */
  public async runEphemeral(input: EphemeralConversationTestInput): Promise<ConversationTestResultsResponse> {
    const url = `${BASE_URL}/conversation-tests/ephemeral-run`;
    const response = await this.maybeMock.request<ConversationTestResultsResponse>('POST', url, input);
    const testCases = response?.testCases ?? [];

    if (!response || (response.status?.toLowerCase() === 'failed' && testCases.length === 0)) {
      const errorCode = response?.errorRepresentation?.errorCode;
      const errorMessage = response?.errorRepresentation?.errorMessage;
      getLogger().debug('Ephemeral conversation test run rejected', { errorCode, errorMessage });
      throw messages.createError('conversationTestRejected', [errorMessage ?? messages.getMessage('noServerMessage')]);
    }

    return normalizeConversationTestResults({ ...response, testCases });
  }

  /**
   * Lists an agent's saved conversation-level test suites. An unknown agent returns an empty list, not an error.
   *
   * @param agentId - A `BotDefinition` (0Xx) or `AiAuthoringBundleDefinition` (1bY) ID; suites saved under either are returned.
   */
  public async listTestSuites(agentId: string): Promise<AiTestSuiteSummary[]> {
    const url = `${BASE_URL}/agents/${encodeURIComponent(agentId)}/test-suites?testType=CONVERSATION_LEVEL`;
    const response = await this.maybeMock.request<AiTestSuiteListResponse>('GET', url, undefined, RAW_OUTPUT_HEADERS);
    return response?.testSuites ?? [];
  }

  /**
   * Gets a saved conversation-level suite's test cases and scorers. The server's error (for example, the suite
   * isn't found or isn't conversation-level) is thrown as is.
   *
   * Asks the server for raw strings, so the values can be sent back with `patchTestCases` unchanged.
   */
  public async getTestCases(testSuiteId: string): Promise<ConversationTestCasesResponse> {
    const url = `${BASE_URL}/conversation-test-suites/${encodeURIComponent(testSuiteId)}/test-cases`;
    const response = await this.maybeMock.request<ConversationTestCasesResponse>(
      'GET',
      url,
      undefined,
      RAW_OUTPUT_HEADERS
    );
    return {
      ...response,
      testSuiteId: response?.testSuiteId ?? testSuiteId,
      testCases: response?.testCases ?? [],
    };
  }

  /**
   * Adds, updates and deletes a saved suite's test cases in one request. A validation error rejects the whole
   * request; after that, a change that fails is returned with `status: "FAILED"` and the rest are still applied.
   *
   * @returns One result per change, in request order.
   */
  public async patchTestCases(
    testSuiteId: string,
    changes: ConversationTestCaseChange[]
  ): Promise<PatchConversationTestCasesResponse> {
    if (changes.length === 0) {
      throw messages.createError('noTestCaseChanges');
    }
    const url = `${BASE_URL}/conversation-test-suites/${encodeURIComponent(testSuiteId)}/test-cases`;
    const response = await this.maybeMock.request<PatchConversationTestCasesResponse>(
      'PATCH',
      url,
      { changes },
      RAW_OUTPUT_HEADERS
    );
    return { ...response, results: response?.results ?? [] };
  }

  /** Deletes a saved test suite. The server doesn't check the suite's test type. */
  public async deleteTestSuite(testSuiteId: string): Promise<DeleteTestSuiteResponse> {
    const url = `${BASE_URL}/test-suites/${encodeURIComponent(testSuiteId)}`;
    return this.maybeMock.request<DeleteTestSuiteResponse>('DELETE', url);
  }

  /**
   * Saves a conversation-level suite and starts a run, unless `forceRun` is false. Build the body with
   * `cltSpecToCreateAndRunInput`. A rejected body throws `ConversationTestRejectedError` with Core's message
   * (see `classifyRunError`); nothing is saved.
   *
   * @returns The new suite's ID and the run ID (`runId` is null when the run wasn't started).
   */
  public async createAndRun(input: CreateAndRunConversationTestSuiteInput): Promise<ConversationSuiteRunResponse> {
    const url = `${BASE_URL}/conversation-test-suites/create-and-run`;
    return withRunErrors({}, () =>
      this.maybeMock.request<ConversationSuiteRunResponse>('POST', url, input, RAW_OUTPUT_HEADERS)
    );
  }

  /**
   * Generates test cases with AI, saves them as a suite and starts a run, unless `forceRun` is false.
   *
   * If the suite is saved but the run can't start, Core still returns `status: "SUCCESS"`, without a `runId`;
   * `statusMessage` says why. That isn't an error; check `runId` before polling. Build the body with
   * `cltGenerateInput`. Errors are classified as for `createAndRun`.
   */
  public async generateAndRun(input: GenerateConversationTestSuiteInput): Promise<ConversationSuiteRunResponse> {
    const url = `${BASE_URL}/conversation-test-suites/generate-and-run`;
    return withRunErrors({}, () =>
      this.maybeMock.request<ConversationSuiteRunResponse>('POST', url, input, RAW_OUTPUT_HEADERS)
    );
  }

  /**
   * Starts a run of a saved suite. Throws `ConversationSuiteNotFoundError` for an unknown suite,
   * `ConversationRunInProgressError` when a run is already going (or the suite has nothing to run), and
   * `ConversationAgentVersionRequiredError` for `agentId` without `agentVersionId`.
   */
  public async runTestSuite(input: RunTestSuiteInput): Promise<ConversationSuiteRunResponse> {
    const url = `${BASE_URL}/test-suites/run`;
    return withRunErrors({ testSuiteId: input.testSuiteId }, () =>
      this.maybeMock.request<ConversationSuiteRunResponse>('POST', url, input, RAW_OUTPUT_HEADERS)
    );
  }

  /** Gets a saved-suite run's status. An unknown run ID throws `ConversationRunNotFoundError`. */
  public async getRunStatus(runId: string): Promise<ConversationRunStatusResponse> {
    const url = `${BASE_URL}/runs/${encodeURIComponent(runId)}`;
    return withRunErrors({ runId }, () =>
      this.maybeMock.request<ConversationRunStatusResponse>('GET', url, undefined, RAW_OUTPUT_HEADERS)
    );
  }

  /**
   * Gets a saved-suite run's results. Test cases are listed while the run is in progress (scorers without a
   * `scorerResponse` haven't finished) and after it fails (when one scorer fails, none of the scorers has a
   * result). Match them to the suite by `testNumber`; `testCaseId` is the run's copy.
   *
   * Asks the server for raw strings, so `subjectResponse` and `scorerResponse` are plain JSON strings. An unknown
   * run ID throws `ConversationRunNotFoundError`.
   *
   * @param options.includeTestDataSet - Also return each test case's inputs (`testDataSet`).
   */
  public async getRunResults(
    runId: string,
    options: { includeTestDataSet?: boolean } = {}
  ): Promise<ConversationTestResultsResponse> {
    const query = options.includeTestDataSet ? '?includeTestDataSet=true' : '';
    const url = `${BASE_URL}/runs/${encodeURIComponent(runId)}/results${query}`;
    const response = await withRunErrors({ runId }, () =>
      this.maybeMock.request<ConversationTestResultsResponse>('GET', url, undefined, RAW_OUTPUT_HEADERS)
    );
    return { ...response, testCases: response?.testCases ?? [] };
  }

  /**
   * Polls a saved-suite run until it's SUCCESS, FAILED or TERMINATED, emitting `CONVERSATION_RUN_POLLING_EVENT`
   * with `{ runId, status }` on each poll. Set `SF_AGENT_TEST_POLLING_FREQUENCY_MS` to change the interval
   * (default 5 seconds).
   *
   * @returns The final status. Get the results with `getRunResults`.
   * @throws The polling client's timeout error (`PollingClientTimeout`) when `timeout` passes first; the run keeps
   * going on the server.
   */
  public async pollRun(
    runId: string,
    { timeout = Duration.minutes(10) }: { timeout?: Duration } = {}
  ): Promise<ConversationRunStatusResponse> {
    const frequency = env.getNumber('SF_AGENT_TEST_POLLING_FREQUENCY_MS', 5000);
    const lifecycle = Lifecycle.getInstance();
    const client = await PollingClient.create({
      poll: async (): Promise<StatusResult> => {
        const status = await this.getRunStatus(runId);
        await lifecycle.emit(CONVERSATION_RUN_POLLING_EVENT, { runId, status: status.status });
        return FINAL_RUN_STATUSES.includes(status.status) ? { completed: true, payload: status } : { completed: false };
      },
      frequency: Duration.milliseconds(frequency),
      timeout,
    });
    return client.subscribe<ConversationRunStatusResponse>();
  }

  /** Lists an agent's recent conversation-level runs, newest first (20 at most). */
  public async getRunHistory(query: RunHistoryQuery): Promise<RunHistoryResponse> {
    const params = new URLSearchParams({ agentId: query.agentId, testType: 'CONVERSATION_LEVEL' });
    if (query.agentVersionId) params.set('agentVersionId', query.agentVersionId);
    if (query.testSuiteId) params.set('testSuiteId', query.testSuiteId);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    const url = `${BASE_URL}/run-history?${params.toString()}`;
    const response = await this.maybeMock.request<RunHistoryResponse>('GET', url, undefined, RAW_OUTPUT_HEADERS);
    return { ...response, runs: response?.runs ?? [] };
  }
}

/** IDs a saved-suite request is about, for error messages. */
type RunErrorContext = { testSuiteId?: string; runId?: string };

/** Runs a saved-suite request, turning Core's errors into the CLI's errors with `classifyRunError`. */
async function withRunErrors<T>(ctx: RunErrorContext, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    throw classifyRunError(error, ctx);
  }
}

/**
 * Turns an error from a saved-suite endpoint (create-and-run, generate-and-run, test-suites/run, runs/{runId}
 * and its results) into an error that says what to do. Core has no specific error codes, so this matches on
 * HTTP status and message:
 * - 404 "Test suite not found": `ConversationSuiteNotFoundError`.
 * - 400 "A run may already be in progress": `ConversationRunInProgressError`.
 * - 400 "'agentId' and 'agentVersionId' must both be provided together": `ConversationAgentVersionRequiredError`.
 * - 500 "\"runJob\" is null" (an unknown run ID): `ConversationRunNotFoundError`.
 * - Any other 400 (for example "Custom scorer 'X' doesn't exist."): `ConversationTestRejectedError` with Core's
 * message.
 *
 * Other errors (auth, network, other 5xx) are returned as is. The original error is kept as the `cause`.
 */
export function classifyRunError(error: unknown, ctx: RunErrorContext = {}): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  const status = getHttpStatusCode(error) ?? CONNECT_ERROR_STATUS[error.name];
  const message = error.message;
  const classified = (key: string, tokens: string[] = [], actionTokens: string[] = []): Error => {
    getLogger().debug('Saved conversation test request failed', { key, status, message, ...ctx });
    return messages.createError(key, tokens, actionTokens, error);
  };

  if (status === 404 && SUITE_NOT_FOUND_MESSAGE.test(message)) {
    return classified('conversationSuiteNotFound', [ctx.testSuiteId ?? suiteIdFrom(message)]);
  }
  if (status === 500 && UNKNOWN_RUN_MESSAGE.test(message)) {
    return classified('conversationRunNotFound', [ctx.runId ?? '']);
  }
  if (status !== 400) {
    return error;
  }
  if (RUN_IN_PROGRESS_MESSAGE.test(message)) {
    const suiteId = ctx.testSuiteId ?? '';
    return classified('conversationRunInProgress', [suiteId], [suiteId]);
  }
  if (message.includes(AGENT_VERSION_REQUIRED_MESSAGE)) {
    return classified('conversationAgentVersionRequired');
  }
  return classified('conversationTestRejected', [message || messages.getMessage('noServerMessage')]);
}

/** The ID at the end of "Test suite not found for workbook: 1W4...", or the whole message when there's none. */
const suiteIdFrom = (message: string): string => /:\s*(\S+)\s*$/.exec(message)?.[1] ?? message;

/** Decodes HTML entities in the JSON-string `subjectResponse` and `scorerResponse` fields. */
export function normalizeConversationTestResults(
  results: ConversationTestResultsResponse
): ConversationTestResultsResponse {
  return {
    ...results,
    testCases: results.testCases.map((tc) => ({
      ...tc,
      subjectResponse: tc.subjectResponse === undefined ? undefined : decodeHtmlEntities(tc.subjectResponse),
      testScorerResults: tc.testScorerResults?.map((scorer) => ({
        ...scorer,
        scorerResponse: scorer.scorerResponse === undefined ? undefined : decodeHtmlEntities(scorer.scorerResponse),
      })),
    })),
  };
}

/**
 * Reads a scorer's outcome from its JSON-string `scorerResponse`. Task Resolution puts the
 * fields either at the top level or under `content`; both are read. Values are passed through
 * as sent (for example `score` may be an integer or a decimal).
 *
 * Expects a `scorerResponse` that's already decoded, as returned by `runEphemeral` or
 * `normalizeConversationTestResults`. It isn't decoded again, so literal entity text in the
 * reasoning (for example `&amp;quot;`) is kept.
 *
 * @returns The outcome, or `undefined` when the response is missing or isn't a JSON object.
 */
export function parseConversationScorerResponse(scorerResponse?: string): ConversationScorerOutcome | undefined {
  if (!scorerResponse) return undefined;
  const parsed = parseJson(scorerResponse);
  if (!isRecord(parsed)) return undefined;
  const content = isRecord(parsed.content) ? parsed.content : {};
  const pick = (key: string): unknown => content[key] ?? parsed[key];
  const status = pick('status');
  const score = pick('score');
  const reasoning = pick('reasoning') ?? pick('explanation');
  return {
    ...(typeof status === 'string' ? { status } : {}),
    ...(typeof score === 'number' || typeof score === 'string' ? { score } : {}),
    ...(typeof reasoning === 'string' ? { reasoning } : {}),
  };
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
