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
import { existsSync, readdirSync, statSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { Connection, Lifecycle, SfdcUrl, SfError, SfProject } from '@salesforce/core';
import { AvailableDefinition, NamedUserJwtResponse, type PlannerResponse, PreviewMetadata } from './types';
import { CtxLogger } from './ctxLogger';

export const metric = ['completeness', 'coherence', 'conciseness', 'output_latency_milliseconds'] as const;

/**
 * The minimum org API version that supports the `AiAgentDefinition` /
 * `AiAgentDefinitionVersion` metadata types. Orgs below this version are
 * retrieved as the legacy `Bot` / `GenAiPlanner` / `GenAiPlugin` metadata.
 *
 * TODO: remove this version gate and the legacy retrieval fallback once the old
 * metadata types are retired (v68/264) and every supported org has the feature
 * enabled — at that point always retrieve the new types (TD-0333078).
 */
export const AI_AGENT_DEFINITION_MIN_API_VERSION = 68;

/**
 * Whether the org behind the given connection supports retrieving agents as the
 * simplified `AiAgentDefinition` / `AiAgentDefinitionVersion` metadata types.
 *
 * Note: this keys off the connection's API version only. The server also gates
 * the feature behind a flag; an org at/above the min API version with the flag
 * still off would resolve the new types to nothing.
 *
 * @param connection the connection whose API version determines the format
 * @returns true if the new metadata format should be used
 */
export const supportsAiAgentDefinition = (connection: Connection): boolean => {
  const apiVersion = Number.parseInt(connection.getApiVersion(), 10);
  return !Number.isNaN(apiVersion) && apiVersion >= AI_AGENT_DEFINITION_MIN_API_VERSION;
};

/**
 * Sanitize a filename by removing or replacing illegal characters.
 * This ensures the filename is valid across different operating systems.
 *
 * @param filename - The filename to sanitize
 * @returns A sanitized filename safe for use across operating systems
 */
export const sanitizeFilename = (filename: string): string => {
  if (!filename) return '';
  // Replace colons from ISO timestamps with underscores
  const sanitized = filename.replace(/:/g, '_');
  // Replace other potentially problematic characters
  return sanitized.replace(/[<>:"\\|?*]/g, '_');
};

/**
 * Clean a string by replacing HTML entities with their respective characters.
 *
 * @param str - The string to clean.
 * @returns The cleaned string with all HTML entities replaced with their respective characters.
 */
export const decodeHtmlEntities = (str: string = ''): string => {
  const entities: { [key: string]: string } = {
    '&quot;': '"',
    '&#92;': '\\',
    '&apos;': "'",
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&#39;': "'",
    '&deg;': '°',
    '&nbsp;': ' ',
    '&ndash;': '–',
    '&mdash;': '—',
    '&rsquo;': "'",
    '&lsquo;': "'",
    '&ldquo;': '"',
    '&rdquo;': '"',
    '&hellip;': '…',
    '&trade;': '™',
    '&copy;': '©',
    '&reg;': '®',
    '&euro;': '€',
    '&pound;': '£',
    '&yen;': '¥',
    '&cent;': '¢',
    '&times;': '×',
    '&divide;': '÷',
    '&plusmn;': '±',
    '&micro;': 'µ',
    '&para;': '¶',
    '&sect;': '§',
    '&bull;': '•',
    '&middot;': '·',
  };

  return str.replace(/&[a-zA-Z0-9#]+;/g, (entity) => entities[entity] || entity);
};

/**
 * Escape a value so it can be placed between single quotes in a SOQL string literal.
 *
 * The escape character in SOQL is the backslash: `\'` is a single quote and `\\` is a backslash
 * (SOQL and SOSL Reference, "Quoted String Escape Sequences"). Doubling the quote, as ANSI SQL
 * does, is not a SOQL escape. Backslashes are escaped in the same pass so that a value that
 * already contains `\` cannot cancel the escape added in front of a quote, and so that a value
 * ending in `\` cannot escape the closing quote.
 *
 * `%` and `_` are left alone on purpose: SOQL only accepts them escaped inside LIKE expressions.
 *
 * @param value - The text to place inside a quoted SOQL literal.
 * @returns The escaped text, without the surrounding quotes.
 */
export const escapeSoqlString = (value: string): string => value.replace(/[\\']/g, '\\$&');

/**
 * Find the authoring bundle directory for a given bot name by recursively searching from a starting directory or directories.
 *
 * @param dirOrDirs - The directory or array of directories to start searching from
 * @param botName - The name of the bot to find the authoring bundle directory for
 * @returns The path to the authoring bundle directory if found, undefined otherwise
 */
export const findAuthoringBundle = (dirOrDirs: string | string[], botName: string): string | undefined => {
  // If it's an array of directories, search in each one
  if (Array.isArray(dirOrDirs)) {
    for (const dir of dirOrDirs) {
      const found = findAuthoringBundle(dir, botName);
      if (found) return found;
    }
    return undefined;
  }

  // Single directory search logic
  const dir = dirOrDirs;
  try {
    const files: string[] = readdirSync(dir);

    // If we find aiAuthoringBundles dir, check for the expected directory structure
    if (files.includes('aiAuthoringBundles')) {
      const expectedPath = path.join(dir, 'aiAuthoringBundles', botName);
      const statResult = statSync(expectedPath, { throwIfNoEntry: false });
      if (statResult?.isDirectory()) {
        return expectedPath;
      }
    }

    // Otherwise keep searching directories
    for (const file of files) {
      const filePath = path.join(dir, file);
      const statResult = statSync(filePath, { throwIfNoEntry: false });
      if (statResult?.isDirectory()) {
        const found = findAuthoringBundle(filePath, botName);
        if (found) return found;
      }
    }
  } catch {
    // Directory doesn't exist or can't be read
    return undefined;
  }
  return undefined;
};

/**
 * Find all local agent files matching the pattern aiAuthoringBundles/<name>/<name>.agent
 * Only descends into aiAuthoringBundles to check direct children (no full tree walk under it).
 *
 * @param dir - The directory to start searching from
 * @returns Array of paths to agent files
 */
export const findLocalAgents = (dir: string): string[] => {
  const results: string[] = [];

  try {
    const files = readdirSync(dir);

    for (const file of files) {
      const filePath = path.join(dir, file);
      const statResult = statSync(filePath, { throwIfNoEntry: false });

      if (!statResult?.isDirectory()) continue;

      if (file === 'aiAuthoringBundles') {
        const bundlePath = filePath;
        const children = readdirSync(bundlePath);
        for (const name of children) {
          const agentDir = path.join(bundlePath, name);
          const agentFile = path.join(agentDir, `${name}.agent`);
          const fileStat = statSync(agentFile, { throwIfNoEntry: false });
          if (fileStat?.isFile()) {
            results.push(agentFile);
          }
        }
      } else {
        results.push(...findLocalAgents(filePath));
      }
    }
  } catch {
    // Directory doesn't exist or can't be read
    return [];
  }

  return results;
};
// Client ID of the connected app `sf org login web` uses by default (DEFAULT_CONNECTED_APP_INFO in @salesforce/core).
const DEFAULT_CLI_CLIENT_ID = 'PlatformCLI';

const NAMED_USER_TOKEN_ERROR_PREFIX = 'Error obtaining API token';

// Longest server-provided value (error, error_description, message) echoed in an error message.
const MAX_ECHOED_VALUE_LENGTH = 200;

// Matches the small HTML page that redirects to the login page, which the login-protected nameduser endpoint
// returns with a 200 when it doesn't accept the sid.
const LOGIN_PAGE_PATTERN = /<html|<script|ec=30[12]/i;

const REAUTHORIZE_ACTION = 'Authorize the org again with "sf org login web --alias <alias>" and retry.';

const AGENTFORCE_ACCESS_ACTIONS = [
  'Check that Agentforce is enabled in the org and that your user has a permission set that grants access to Agentforce.',
  REAUTHORIZE_ACTION,
];

/**
 * Builds the actions for when the org didn't accept the CLI's access token as a browser session. The
 * /agentforce/bootstrap/nameduser endpoint mints the named-user JWT from a UI session, so it only works when the
 * access token is usable as a `sid`.
 *
 * @param clientId client ID of the connected app or external client app the org was authorized with, if any
 */
const getSessionRejectedActions = (clientId?: string): string[] => {
  const sessionSettings =
    'Check that the org\'s session settings (for example "Lock sessions to the IP address from which they originated" or a required high-assurance session) don\'t reject the access token as a browser session.';
  if (clientId && clientId !== DEFAULT_CLI_CLIENT_ID) {
    return [
      `This org was authorized with your own connected app or external client app (client ID ${clientId}). Ensure it grants access to the SFAP APIs by providing these scopes, then authorize the org again:`,
      '   * Access chatbot services (chatbot_api)',
      '   * Access the Salesforce API Platform (sfap_api)',
      '   * Manage user data via Web browsers (web)',
      sessionSettings,
      'Or authorize the org with "sf org login web --alias <alias>", which uses the default CLI connected app, and retry.',
    ];
  }
  return [
    `${sessionSettings} These are org settings, so authorizing again with the same connected app doesn't change them.`,
    `If the access token was revoked or has expired: ${REAUTHORIZE_ACTION}`,
  ];
};

const truncate = (raw: string): string => {
  const value = raw.replace(/\s+/g, ' ').trim();
  return value.length > MAX_ECHOED_VALUE_LENGTH ? `${value.slice(0, MAX_ECHOED_VALUE_LENGTH)}...` : value;
};

/**
 * Lists the non-secret parts of an unexpected nameduser response: its field names, and the (truncated) values of
 * the standard error fields. Never includes token values.
 */
const describeNamedUserResponse = (response: Record<string, unknown>): string => {
  const details = ['error', 'error_description', 'message']
    .filter((key) => typeof response[key] === 'string' && response[key] !== '')
    .map((key) => `${key}: ${truncate(response[key] as string)}`);
  const fields = Object.keys(response);
  details.push(fields.length ? `response fields: ${fields.join(', ')}` : 'response has no fields');
  return details.join('; ');
};

const namedUserTokenError = (message: string, actions: string[]): SfError =>
  SfError.create({
    name: 'ApiAccessError',
    message: `${NAMED_USER_TOKEN_ERROR_PREFIX}: ${message}`,
    actions,
  });

/**
 * Returns the named-user JWT from a /agentforce/bootstrap/nameduser response, or throws an ApiAccessError that
 * explains what the org returned instead.
 */
const getNamedUserToken = (response: unknown, url: string, clientId?: string): string => {
  if (!response || (typeof response === 'string' && response.trim() === '')) {
    throw namedUserTokenError('empty response.', [REAUTHORIZE_ACTION]);
  }

  // jsforce returns a non-JSON body as a string. Neither the login page nor any other body is included in the error.
  if (typeof response === 'string') {
    throw LOGIN_PAGE_PATTERN.test(response)
      ? namedUserTokenError(
          `the org returned a login page instead of a token, so it didn't accept the CLI's session for ${url}. This usually means the access token can't be used as a browser session.`,
          getSessionRejectedActions(clientId)
        )
      : namedUserTokenError(`unexpected non-JSON response from ${url}.`, [REAUTHORIZE_ACTION]);
  }

  if (typeof response !== 'object' || Array.isArray(response)) {
    throw namedUserTokenError(`unexpected response from ${url}.`, [REAUTHORIZE_ACTION]);
  }

  // Validate the response contains a valid access token
  const { access_token: token } = response as NamedUserJwtResponse;
  if (!token || typeof token !== 'string' || token.trim() === '') {
    throw namedUserTokenError(
      `invalid or missing access token (${describeNamedUserResponse(response as Record<string, unknown>)}).`,
      getSessionRejectedActions(clientId)
    );
  }

  // Validate token format is JWT (three parts separated by dots)
  if (token.split('.').length !== 3) {
    throw namedUserTokenError('access token does not have valid JWT format.', [REAUTHORIZE_ACTION]);
  }

  return token;
};

const DPOP_NOT_SUPPORTED_ACTIONS = [
  'If the app the org was authorized with allows logins without DPoP, authorize the org again without DPoP and retry.',
  "If the app requires DPoP, agent features can't be used with this org yet.",
];

/**
 * Takes a connection and upgrades it to a named-user JWT connection for SFAP calls.
 *
 * A DPoP-bound session can't get a named-user JWT: /agentforce/bootstrap/nameduser accepts the access token only as
 * a `sid` browser-session cookie, and refuses a DPoP-bound token that way. So a DPoP-bound session fails here, after
 * any refresh (which can change the token type) and before the nameduser request is sent. Remove that check once the
 * org can issue an SFAP token for a DPoP-bound session.
 *
 * @param {Connection} connection original Connection
 * @returns {Promise<Connection>} upgraded connection
 * @throws {SfError} `DpopSessionNotSupported` if the connection's auth is DPoP-bound.
 * @throws {SfError} `ApiAccessError` if refreshing the connection fails, if the connection has no instance URL or
 * access token, if the nameduser request fails, or if its response has no valid JWT.
 */
export const useNamedUserJwt = async (connection: Connection): Promise<Connection> => {
  // If the connection has a refresh token, refresh the connection to ensure we have the
  // latest, valid access token.
  if (connection.getAuthInfoFields().refreshToken) {
    try {
      await connection.refreshAuth();
    } catch (error) {
      throw SfError.create({
        name: 'ApiAccessError',
        message: 'Error refreshing connection',
        cause: error,
      });
    }
  }

  // Read after the refresh: a refresh saves the token type the server returns, which changes if the app's DPoP
  // setting did. Auth saved before DPoP support has no tokenType; only an explicit DPoP is refused.
  const authFields = connection.getAuthInfoFields();
  if (authFields.tokenType === 'DPoP') {
    const error = SfError.create({
      name: 'DpopSessionNotSupported',
      message: `${NAMED_USER_TOKEN_ERROR_PREFIX}: agent features don't support DPoP-bound logins yet. The org can't issue the API token they need for a DPoP-bound session.`,
      actions: DPOP_NOT_SUPPORTED_ACTIONS,
    });
    CtxLogger.child('NamedUserJwt').debug(
      'Refusing named-user JWT request for a DPoP-bound session; nameduser accepts only cookie sessions',
      { clientId: authFields.clientId }
    );
    await emitTelemetry('agent_named_user_jwt_dpop_unsupported', error);
    throw error;
  }

  const { accessToken, instanceUrl } = connection.getConnectionOptions();
  if (!instanceUrl) {
    throw SfError.create({
      name: 'ApiAccessError',
      message: 'Missing Instance URL for org connection',
    });
  }
  if (!accessToken) {
    throw SfError.create({
      name: 'ApiAccessError',
      message: 'Missing Access Token for org connection',
    });
  }

  const url = `${instanceUrl}/agentforce/bootstrap/nameduser`;
  // For the nameduser endpoint request to work we need to delete the access token
  delete connection.accessToken;
  let response: unknown;
  try {
    response = await connection.request<NamedUserJwtResponse | string>(
      {
        method: 'GET',
        url,
        headers: {
          'Content-Type': 'application/json',
          Cookie: `sid=${accessToken}`,
        },
      },
      { retry: { maxRetries: 3 } }
    );
  } catch (error) {
    // Wrap it, keeping the server's message (e.g. a 4xx from the endpoint) and any actions a lower layer set
    const causeMessage = error instanceof Error ? truncate(error.message) : undefined;
    throw SfError.create({
      name: 'ApiAccessError',
      message: causeMessage ? `${NAMED_USER_TOKEN_ERROR_PREFIX}: ${causeMessage}` : NAMED_USER_TOKEN_ERROR_PREFIX,
      cause: error,
      actions: error instanceof SfError && error.actions?.length ? error.actions : AGENTFORCE_ACCESS_ACTIONS,
    });
  }

  connection.accessToken = getNamedUserToken(response, url, authFields.clientId);
  return connection;
};

// ====================================================
//               Transcript Utilities
// ====================================================

export type TranscriptRole = 'user' | 'agent';

export type TranscriptEntry = {
  timestamp: string;
  agentId: string; // botId for published agents, developerName for .agent files
  sessionId: string;
  role: TranscriptRole;
  text?: string;
  reason?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  raw?: any;
};

export type TurnIndexEntry = {
  turn: number;
  timestamp: string;
  role: TranscriptRole;
  summary: string;
  summaryTruncated: boolean;
  multiModal: string | null;
  traceFile: string | null;
  planId: string | null;
  reason?: string;
};

export type TurnIndex = {
  version: string;
  sessionId: string;
  agentId: string;
  created: string;
  turns: TurnIndexEntry[];
};

const resolveProjectLocalSfdx = async (): Promise<string | undefined> => {
  try {
    const project = await SfProject.resolve();
    return path.join(project.getPath(), '.sfdx');
  } catch {
    return undefined;
  }
};

/**
 * returns a path, and ensures it's created, to the agents history directory
 *
 * Initialize session directory
 * Session directory structure:
 * .sfdx/agents/<agentId>/sessions/<sessionId>/
 * ├── transcript.jsonl    # All transcript entries (one per line)
 * ├── turn-index.json     # Turn-trace correlation index
 * ├── traces/             # Individual trace files
 * │   ├── <planId1>.json
 * │   └── <planId2>.json
 * └── metadata.json       # Session metadata (start time, end time, planIds, etc.)
 *
 * @param {string} agentId gotten from Agent.getAgentIdForStorage()
 * @param {string} sessionId the preview's start call .SessionId
 * @returns {Promise<string>} path to where history/metadata/transcripts are stored inside of local .sfdx
 */
export const getHistoryDir = async (agentId: string, sessionId: string): Promise<string> => {
  const agentIndexDir = await getAgentIndexDir(agentId);
  const dir = path.join(agentIndexDir, 'sessions', sessionId);
  await mkdir(dir, { recursive: true });
  return dir;
};

/**
 * Get the path to the agent index directory.  Create the directory if it doesn't exist.
 *
 * .sfdx/agents/<agentId>/   <-- returns this directory path
 * ├── index.md            # Session index file
 * │── sessions/           # Session directories
 * │   ├── <sessionId1>/   # Session 1 directory
 * │   └── <sessionId2>/   # Session 2 directory
 *
 * @param {string} agentId
 * @returns {Promise<string>} path to the agent index directory
 */
export const getAgentIndexDir = async (agentId: string): Promise<string> => {
  const base = (await resolveProjectLocalSfdx()) ?? path.join(process.cwd(), '.sfdx');
  const dir = path.join(base, 'agents', agentId);
  await mkdir(dir, { recursive: true });
  return dir;
};

/**
 * Append a transcript entry to the transcript.jsonl transcript file
 *
 * @param {TranscriptEntry} entry to save
 * @param {string} sessionDir the preview's start call .SessionId
 * @returns {Promise<void>}
 */
export const appendTranscriptToHistory = async (entry: TranscriptEntry, sessionDir: string): Promise<void> => {
  const transcriptPath = path.join(sessionDir, 'transcript.jsonl');
  const line = `${JSON.stringify(entry)}\n`;
  await appendFile(transcriptPath, line, 'utf-8');
};

/**
 * writes a trace to <plan-id>.json in history directory
 *
 * @param {string} planId
 * @param {PlannerResponse | undefined} trace
 * @param {string} historyDir
 * @returns {Promise<void>}
 */
export const writeTraceToHistory = async (
  planId: string,
  trace: PlannerResponse | undefined,
  historyDir: string
): Promise<void> => {
  const tracesDir = path.join(historyDir, 'traces');
  await mkdir(tracesDir, { recursive: true });
  const tracePath = path.join(tracesDir, `${planId}.json`);
  await writeFile(tracePath, JSON.stringify(trace ?? {}, null, 2), 'utf-8');
};

export type TraceFileInfo = {
  planId: string;
  path: string;
  size: number;
  mtime: Date;
};

/**
 * List trace files for a given agent session.
 *
 * Returns one entry per .json file in the session's traces/ directory.
 * File path is absolute. Returns an empty array if the traces directory does not exist.
 */
export const listSessionTraces = async (agentId: string, sessionId: string): Promise<TraceFileInfo[]> => {
  const historyDir = await getHistoryDir(agentId, sessionId);
  const tracesDir = path.join(historyDir, 'traces');
  try {
    const files = await readdir(tracesDir);
    return await Promise.all(
      files
        .filter((f) => f.endsWith('.json'))
        .map(async (f) => {
          const filePath = path.join(tracesDir, f);
          const s = await stat(filePath);
          return { planId: path.basename(f, '.json'), path: filePath, size: s.size, mtime: s.mtime };
        })
    );
  } catch {
    return [];
  }
};

/**
 * Read a single trace file by planId. Returns null if the file does not exist or cannot be parsed.
 */
export const readSessionTrace = async (
  agentId: string,
  sessionId: string,
  planId: string
): Promise<PlannerResponse | null> => {
  const historyDir = await getHistoryDir(agentId, sessionId);
  const tracePath = path.join(historyDir, 'traces', `${planId}.json`);
  try {
    const raw = await readFile(tracePath, 'utf-8');
    return JSON.parse(raw) as PlannerResponse;
  } catch {
    return null;
  }
};

/**
 * Read the turn-index.json for a session. Returns null if not found.
 */
export const readTurnIndex = async (agentId: string, sessionId: string): Promise<TurnIndex | null> => {
  const historyDir = await getHistoryDir(agentId, sessionId);
  const turnIndexPath = path.join(historyDir, 'turn-index.json');
  try {
    const raw = await readFile(turnIndexPath, 'utf-8');
    return JSON.parse(raw) as TurnIndex;
  } catch {
    return null;
  }
};

/**
 * Write or append a session line to .sfdx/agents/<agentId>/index.md.
 * If the file does not exist, creates it with a header and the session line.
 * If it exists, appends the new session line.
 */
export const logSessionToIndex = async (
  agentDir: string,
  options: { sessionId: string; startTime: string; simulated: boolean; agentId: string }
): Promise<void> => {
  const indexPath = path.join(agentDir, 'index.md');
  const modeLabel = options.simulated ? 'simulated' : 'live';
  const sessionLine = `- **${options.startTime}** | \`${options.sessionId}\` | ${modeLabel}`;

  if (!existsSync(indexPath)) {
    const initialContent = `# ${options.agentId} - Sessions\n\n${sessionLine}\n`;
    await writeFile(indexPath, initialContent, 'utf-8');
  } else {
    await appendFile(indexPath, `${sessionLine}\n`, 'utf-8');
  }
};

/**
 * Helper function to create a summary with truncation
 */
function createSummary(text: string | undefined, multiModal: string | null): { summary: string; truncated: boolean } {
  const MAX_SUMMARY_LENGTH = 100;

  if (multiModal) {
    return { summary: `[${multiModal}]`, truncated: false };
  }

  if (!text) {
    return { summary: '', truncated: false };
  }

  if (text.length <= MAX_SUMMARY_LENGTH) {
    return { summary: text, truncated: false };
  }

  return {
    summary: text.substring(0, MAX_SUMMARY_LENGTH) + '...',
    truncated: true,
  };
}

/**
 * In-memory buffer for session history to minimize file I/O during conversation
 */
export class SessionHistoryBuffer {
  private turnEntries: TurnIndexEntry[] = [];
  private planIds: Set<string> = new Set();

  public constructor(
    private readonly sessionDir: string,
    private readonly sessionId: string,
    private readonly agentId: string,
    private readonly created: string,
    private readonly mockMode?: 'Mock' | 'Live Test'
  ) {}

  /**
   * Create a SessionHistoryBuffer from existing session data on disk
   * Used when resuming an existing session
   */
  public static async fromDisk(
    sessionDir: string,
    sessionId: string,
    agentId: string
  ): Promise<{ buffer: SessionHistoryBuffer; turnCount: number }> {
    // Read existing metadata and turn-index files
    const metadataPath = path.join(sessionDir, 'metadata.json');
    const turnIndexPath = path.join(sessionDir, 'turn-index.json');

    let metadata: PreviewMetadata | null = null;
    let turnIndex: TurnIndex | null = null;

    try {
      const metadataContent = await readFile(metadataPath, 'utf-8');
      metadata = JSON.parse(metadataContent) as PreviewMetadata;
    } catch {
      // Metadata doesn't exist yet - that's ok for a new session
    }

    try {
      const turnIndexContent = await readFile(turnIndexPath, 'utf-8');
      turnIndex = JSON.parse(turnIndexContent) as TurnIndex;
    } catch {
      // Turn index doesn't exist yet - that's ok for a new session
    }

    // Create buffer with metadata
    const buffer = new SessionHistoryBuffer(
      sessionDir,
      sessionId,
      agentId,
      metadata?.startTime ?? new Date().toISOString(),
      metadata?.mockMode
    );

    // Load existing turns and planIds into buffer
    if (turnIndex?.turns) {
      turnIndex.turns.forEach((turn) => buffer.addTurn(turn));
    }
    if (metadata?.planIds) {
      metadata.planIds.forEach((planId) => buffer.addPlanId(planId));
    }

    // Return buffer and current turn count
    const turnCount = turnIndex?.turns.length ?? 0;
    return { buffer, turnCount };
  }

  /**
   * Add a turn to the buffer (no file I/O)
   */
  public addTurn(entry: TurnIndexEntry): void {
    this.turnEntries.push(entry);
  }

  /**
   * Add a planId to the buffer (no file I/O)
   */
  public addPlanId(planId: string): void {
    this.planIds.add(planId);
  }

  /**
   * Update an existing turn with trace info (no file I/O)
   */
  public updateTurnWithTrace(turnNumber: number, planId: string): void {
    const turn = this.turnEntries.find((t) => t.turn === turnNumber);
    if (turn) {
      turn.traceFile = `traces/${planId}.json`;
      turn.planId = planId;
    }
  }

  /**
   * Flush all buffered data to disk
   * Called at session start (to create initial files), after each turn (to keep real-time), and at session end (to finalize)
   */
  public async flush(endTime?: string): Promise<void> {
    const turnIndexPath = path.join(this.sessionDir, 'turn-index.json');
    const metadataPath = path.join(this.sessionDir, 'metadata.json');

    const turnIndex: TurnIndex = {
      version: '1.0',
      sessionId: this.sessionId,
      agentId: this.agentId,
      created: this.created,
      turns: this.turnEntries,
    };

    const metadata: PreviewMetadata = {
      sessionId: this.sessionId,
      agentId: this.agentId,
      startTime: this.created,
      planIds: Array.from(this.planIds),
    };

    if (endTime) {
      metadata.endTime = endTime;
    }
    if (this.mockMode) {
      metadata.mockMode = this.mockMode;
    }

    // Write both files in parallel
    await Promise.all([
      writeFile(turnIndexPath, JSON.stringify(turnIndex, null, 2), 'utf-8'),
      writeFile(metadataPath, JSON.stringify(metadata, null, 2), 'utf-8'),
    ]);
  }
}

/**
 * Log a turn to history using buffer (fast, no read-modify-write)
 *
 * @param {TranscriptEntry} entry the transcript entry to log
 * @param {number} turnNumber the turn number (1-based)
 * @param {string} sessionDir path to the session directory
 * @param {SessionHistoryBuffer} buffer buffer for batched writes
 * @returns {Promise<void>}
 */
export const logTurnToHistory = async (
  entry: TranscriptEntry,
  turnNumber: number,
  sessionDir: string,
  buffer: SessionHistoryBuffer
): Promise<void> => {
  // Always append to transcript immediately (fast append-only operation)
  await appendTranscriptToHistory(entry, sessionDir);

  // Add turn to in-memory buffer (no I/O)
  const { summary, truncated } = createSummary(entry.text, null);
  buffer.addTurn({
    turn: turnNumber,
    timestamp: entry.timestamp,
    role: entry.role,
    summary,
    summaryTruncated: truncated,
    multiModal: null,
    traceFile: null,
    planId: null,
    reason: entry.reason,
  });
};

/**
 * Extract HTTP status code from API errors. Supports:
 * - ERROR_HTTP_404 / ERROR_HTTP_500 style (name, errorCode, or data.errorCode)
 * - Numeric statusCode on error, cause, or response
 */
export function getHttpStatusCode(err: unknown): number | undefined {
  return getHttpStatusCodeInternal(err, new Set());
}

/**
 * Best-effort telemetry — never let a telemetry failure mask the real result or error. When an
 * `error` is supplied (failure events), the low-cardinality cause dimensions a responder can
 * slice by (HTTP status, error class) are attached; telemetry is the only signal present at the
 * default log level, so a bare count could not distinguish an auth wall from a 5xx from a 404.
 */
export async function emitTelemetry(eventName: string, error?: unknown): Promise<void> {
  try {
    await Lifecycle.getInstance().emitTelemetry({
      eventName,
      ...(error !== undefined && { statusCode: getHttpStatusCode(error) ?? null, errName: SfError.wrap(error).name }),
    });
  } catch {
    // telemetry is best-effort
  }
}

/**
 * Internal implementation with circular reference tracking
 */
function getHttpStatusCodeInternal(err: unknown, visited: Set<unknown>): number | undefined {
  // Prevent infinite recursion from circular references
  if (visited.has(err)) {
    return undefined;
  }
  visited.add(err);

  const e = err as {
    name?: string;
    errorCode?: string;
    data?: { errorCode?: string };
    statusCode?: number;
    cause?: unknown;
    response?: { statusCode?: number };
  };
  const codeStr = e?.name ?? e?.errorCode ?? e?.data?.errorCode;
  if (typeof codeStr === 'string') {
    const match = /ERROR_HTTP_(\d+)/i.exec(codeStr);
    if (match) {
      return Number.parseInt(match[1], 10);
    }
  }
  return e?.statusCode ?? getHttpStatusCodeInternal(e?.cause, visited) ?? e?.response?.statusCode;
}

export type RequestInfo = {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
};

// Internal SFAP gateways. They only accept connections from inside the Salesforce network, so they're
// tried only for orgs on internal instances (test, dev, perf, stage). Customer orgs use api.salesforce.com.
const INTERNAL_API_ENDPOINTS = ['test.', 'dev.', 'perf.', 'stage.'];

const isInternalOrg = (connection: Connection): boolean => {
  try {
    return new SfdcUrl(connection.instanceUrl).isInternalUrl();
  } catch {
    return false;
  }
};

/**
 * The fallback gateway prefixes to try after api.salesforce.com. SF_AGENT_API_ENDPOINTS (comma-separated,
 * e.g. "stage.,test.") overrides the default for any org, for internal orgs whose domain isn't recognized
 * as internal (for example stage orgs on a customer-style domain). It applies to every org, not just
 * internal ones, except GovCloud orgs, which use their own hosts. Set it to "none" to never fall back.
 */
const getFallbackEndpoints = (connection: Connection): string[] => {
  const override = process.env.SF_AGENT_API_ENDPOINTS?.trim();
  if (override) {
    return override
      .split(',')
      .map((e) => e.trim().replace(/api\.salesforce\.com$/, '').replace(/\.?$/, '.'))
      .filter((e) => e !== '.' && e !== 'none.');
  }
  return isInternalOrg(connection) ? INTERNAL_API_ENDPOINTS : [];
};

const NETWORK_ERROR_CODES =
  /^(UND_ERR_(CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT|BODY_TIMEOUT)|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)/;

/**
 * True when the error means no HTTP response was received (DNS failure, refused/reset/timed-out connection),
 * as opposed to an HTTP error from the server. Walks `cause` up to 5 levels.
 */
const isNetworkError = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const e = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typeof e.code === 'string' && NETWORK_ERROR_CODES.test(e.code)) return true;
    if (e.name === 'TypeError' && e.message === 'fetch failed') return true;
    current = e.cause;
  }
  return false;
};

const getRequestPath = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.replace(/^https:\/\/[^/]+/, '').split('?')[0];
  }
};

type GovCloudEnvironment = 'dev' | 'stage' | 'prod';

// GovCloud SFAP hosts by environment. An org is served from either the .mil or the .com host of its
// environment; the other one returns 404. There is no dev.api.gov.salesforce.mil.
const GOVCLOUD_API_HOSTS: Record<GovCloudEnvironment, string[]> = {
  dev: ['dev.api.gov.salesforce.com'],
  stage: ['stage.api.gov.salesforce.mil', 'stage.api.gov.salesforce.com'],
  prod: ['api.gov.salesforce.mil', 'api.gov.salesforce.com'],
};
// SFAP routes GovCloud requests on this header and returns 404 without it. Every GovCloud falcon
// instance runs in us-gov-east-1.
const GOVCLOUD_SFAP_REGION = 'us-gov-east-1';
// A GovCloud falcon instance name, e.g. aws-giastage1-usgoveast1.
const GOVCLOUD_FALCON_INSTANCE_PATTERN = /\baws-gia(dev|stage|prod)\d+-usgoveast1\b/;

/**
 * Finds the GovCloud environment an org runs in from its JWT's sfap_rh (SFAP routing hints) claim.
 * Each hint names the falcon instance serving a service for the org, e.g.
 * bot-svc-api:aws-giastage1-usgoveast1/uengage1. The first GovCloud hint wins: an org's GovCloud hints all
 * name instances in its one environment, and the environment is all the host choice needs.
 * Returns undefined for orgs outside GovCloud.
 */
const getGovCloudFalconInstance = (
  jwt: string | undefined
): { environment: GovCloudEnvironment; falconInstance: string } | undefined => {
  try {
    const claims = JSON.parse(Buffer.from(jwt?.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
    const match = typeof claims.sfap_rh === 'string' ? GOVCLOUD_FALCON_INSTANCE_PATTERN.exec(claims.sfap_rh) : null;
    return match ? { environment: match[1] as GovCloudEnvironment, falconInstance: match[0] } : undefined;
  } catch {
    // Not a JWT (e.g. a plain access token): not a GovCloud org as far as we can tell.
    return undefined;
  }
};

/**
 * Makes an API request with automatic endpoint fallback.
 * Tries api.salesforce.com first. For orgs on internal instances only, then tries test., dev., perf., and
 * stage.api.salesforce.com on 404. A fallback host that can't be reached is skipped, so its connection
 * error never hides the 404 from api.salesforce.com.
 *
 * GovCloud orgs, identified by the sfap_rh claim of the connection's JWT, are sent to the GovCloud
 * hosts of their environment instead, with the x-salesforce-region header SFAP routes them on.
 *
 * @param connection - The Salesforce connection
 * @param requestInfo - The request information (url, method, headers, body, etc.)
 * @param options - Optional retry/timeout options
 * @returns The API response
 * @throws SfError if all endpoints return 404 or are unreachable, or immediately on other errors
 */
export async function requestWithEndpointFallback<T>(
  connection: Connection,
  requestInfo: RequestInfo,
  options?: { retry?: { maxRetries?: number } }
): Promise<T> {
  const logger = CtxLogger.child('AgentApiRequest');
  const govCloud = getGovCloudFalconInstance(connection.accessToken ?? undefined);
  let hosts: string[];
  let request = requestInfo;
  if (govCloud) {
    hosts = GOVCLOUD_API_HOSTS[govCloud.environment];
    request = { ...requestInfo, headers: { 'x-salesforce-region': GOVCLOUD_SFAP_REGION, ...requestInfo.headers } };
    logger.debug('Org JWT routes to a GovCloud falcon instance; using GovCloud Agent API hosts', {
      falconInstance: govCloud.falconInstance,
      hosts,
    });
  } else {
    hosts = ['', ...getFallbackEndpoints(connection)].map((endpoint) => `${endpoint}api.salesforce.com`);
  }
  const attemptedEndpoints: string[] = [];
  const unreachableEndpoints: string[] = [];

  let notFoundError: unknown;

  for (const [index, host] of hosts.entries()) {
    const isFallback = index > 0;
    // Replace the domain with the host variant
    const modifiedUrl = request.url.replace(
      /https:\/\/(?:test\.|dev\.|stage\.)?api\.salesforce\.com/,
      `https://${host}`
    );
    attemptedEndpoints.push(host);

    try {
      // eslint-disable-next-line no-await-in-loop
      return await connection.request<T>(
        {
          ...request,
          url: modifiedUrl,
        },
        // Fallback hosts get no retries: an unreachable host should be skipped quickly
        isFallback ? { ...options, retry: { ...options?.retry, maxRetries: 0 } } : options
      );
    } catch (error) {
      const statusCode = getHttpStatusCode(error);
      logger.debug('Agent API request failed for endpoint', {
        url: modifiedUrl,
        statusCode: statusCode ?? 'unknown',
      });
      if (statusCode === 404) {
        notFoundError ??= error;
        continue; // Try next endpoint
      }
      if (isFallback && statusCode === undefined && isNetworkError(error)) {
        // A fallback host we couldn't reach (connect timeout, DNS failure). Skip it rather than
        // replacing the 404 from api.salesforce.com with a bare "fetch failed".
        unreachableEndpoints.push(host);
        continue;
      }
      // Any other error is the real answer from the server, throw immediately
      throw error;
    }
  }

  logger.debug('All Agent API endpoints returned 404 or were unreachable', {
    attemptedEndpoints,
    unreachableEndpoints,
  });
  const username = connection.getUsername() ?? '';
  const requestPath = getRequestPath(requestInfo.url);
  const actions = [
    'Make sure Agentforce is enabled in Setup and the org is licensed for it. Scratch orgs need the Einstein1AIPlatform feature in their definition file.',
    `Make sure the user '${username}' has the necessary permissions and authorization to use Agentforce.`,
  ];
  if (requestPath.includes('/authoring/agents')) {
    actions.push(
      "'sf agent validate authoring-bundle' can pass on an org that can't publish: publishing calls a different Agent API endpoint, which may require additional Agentforce entitlements on the org."
    );
  }
  // Shown for every non-GovCloud org: a stage org on a customer-style domain gets no fallback chain by default.
  // SF_AGENT_API_ENDPOINTS doesn't apply to GovCloud orgs, so don't suggest it there.
  if (!govCloud) {
    actions.push(
      'Confirm which SFAP gateway the org uses (Setup > GatewayHawkingInfo). To try specific gateways, set SF_AGENT_API_ENDPOINTS, for example "stage.,test.".'
    );
  }
  const notFoundHosts = attemptedEndpoints.filter((host) => !unreachableEndpoints.includes(host));
  const unreachable = unreachableEndpoints.length ? ` Couldn't connect to ${unreachableEndpoints.join(', ')}.` : '';
  throw SfError.create({
    name: 'AgentApiNotFound',
    message: `Unable to access the Salesforce Agent APIs: ${
      requestInfo.method
    } ${requestPath} returned 404 (Not Found) from ${notFoundHosts.join(', ')}.${unreachable}`,
    actions,
    data: { attemptedEndpoints, unreachableEndpoints },
    cause: notFoundError,
  });
}

/**
 * Record a trace for a turn using buffer (fast, minimal I/O)
 *
 * @param {string} historyDir path to the session directory
 * @param {number} turnNumber the turn number that generated this trace
 * @param {string} planId the plan ID for this trace
 * @param {PlannerResponse | undefined} trace the trace data to write
 * @param {SessionHistoryBuffer} buffer buffer for batched updates
 * @returns {Promise<void>}
 */
export const recordTraceForTurn = async (
  historyDir: string,
  turnNumber: number,
  planId: string,
  trace: PlannerResponse | undefined,
  buffer: SessionHistoryBuffer
): Promise<void> => {
  // Write the trace file immediately (one-time write)
  const tracesDir = path.join(historyDir, 'traces');
  const tracePath = path.join(tracesDir, `${planId}.json`);
  await mkdir(tracesDir, { recursive: true });
  await writeFile(tracePath, JSON.stringify(trace ?? {}, null, 2), 'utf-8');

  // Update in memory (no I/O)
  buffer.updateTurnWithTrace(turnNumber, planId);
  buffer.addPlanId(planId);
};

/**
 * Find the most recent session ID for an agent by checking metadata.json startTime
 *
 * @param agentId gotten from Agent.getAgentIdForStorage()
 * @returns The most recent sessionId, or undefined if no sessions found
 */
const findMostRecentSessionId = async (agentId: string): Promise<string | undefined> => {
  const base = (await resolveProjectLocalSfdx()) ?? path.join(process.cwd(), '.sfdx');
  const sessionsDir = path.join(base, 'agents', agentId, 'sessions');

  try {
    const sessionDirs = await readdir(sessionsDir);
    if (sessionDirs.length === 0) {
      return undefined;
    }

    // Get all sessions with their metadata to find the most recent
    const sessionPromises = sessionDirs.map(async (sessionId) => {
      const sessionPath = path.join(sessionsDir, sessionId);
      const metadataPath = path.join(sessionPath, 'metadata.json');

      try {
        const metadataData = await readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(metadataData) as PreviewMetadata;
        const statResult = await stat(sessionPath);

        return {
          sessionId,
          startTime: metadata.startTime ? new Date(metadata.startTime).getTime() : statResult.mtimeMs,
          mtime: statResult.mtimeMs,
        };
      } catch {
        // If metadata doesn't exist or can't be read, use directory modification time
        try {
          const statResult = await stat(sessionPath);
          return {
            sessionId,
            startTime: statResult.mtimeMs,
            mtime: statResult.mtimeMs,
          };
        } catch {
          return null;
        }
      }
    });

    const sessions = (await Promise.all(sessionPromises)).filter(
      (s): s is { sessionId: string; startTime: number; mtime: number } => s !== null
    );

    if (sessions.length === 0) {
      return undefined;
    }

    // Sort by startTime (most recent first), fallback to mtime
    sessions.sort((a, b) => b.startTime - a.startTime);
    return sessions[0].sessionId;
  } catch {
    // Sessions directory doesn't exist or can't be read
    return undefined;
  }
};

/**
 * Get all history data for a session including metadata, transcript, and traces
 *
 * @param agentId gotten from Agent.getAgentIdForStorage()
 * @param sessionId optional - the preview sessions' ID, gotten originally from /start .SessionId. If not provided, returns the most recent conversation
 * @returns Object containing parsed metadata, transcript entries, and traces
 */
export const getAllHistory = async (
  agentId: string,
  sessionId: string | undefined
): Promise<{
  metadata: PreviewMetadata | null;
  transcript: TranscriptEntry[];
  traces: PlannerResponse[];
}> => {
  // If sessionId is not provided, find the most recent session
  let actualSessionId = sessionId;
  if (!actualSessionId) {
    actualSessionId = await findMostRecentSessionId(agentId);
    if (!actualSessionId) {
      throw SfError.create({
        name: 'NoSessionFound',
        message: `No sessions found for agent ${agentId}`,
      });
    }
  }

  const historyDir = await getHistoryDir(agentId, actualSessionId);
  const result: {
    metadata: PreviewMetadata | null;
    transcript: TranscriptEntry[];
    traces: PlannerResponse[];
  } = {
    metadata: null,
    transcript: [],
    traces: [],
  };

  // Read metadata.json
  try {
    const metadataPath = path.join(historyDir, 'metadata.json');
    const metadataData = await readFile(metadataPath, 'utf-8');
    result.metadata = JSON.parse(metadataData) as PreviewMetadata;
  } catch {
    // Metadata file doesn't exist or can't be read - leave as null
  }

  // Read transcript.jsonl
  try {
    const transcriptPath = path.join(historyDir, 'transcript.jsonl');
    const transcriptData = await readFile(transcriptPath, 'utf-8');
    result.transcript = transcriptData
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as TranscriptEntry);
  } catch {
    // Transcript file doesn't exist or can't be read - leave as empty array
  }

  // Read all trace files from traces/ directory
  try {
    const tracesDir = path.join(historyDir, 'traces');
    const files = await readdir(tracesDir);
    const tracePromises = files
      .filter((file) => file.endsWith('.json'))
      .map(async (file) => {
        const tracePath = path.join(tracesDir, file);
        const traceData = await readFile(tracePath, 'utf-8');
        return JSON.parse(traceData) as PlannerResponse;
      });
    result.traces = await Promise.all(tracePromises);
  } catch {
    // Traces directory doesn't exist or can't be read - leave as empty array
  }

  return result;
};

/**
 * Read and parse the last conversation's transcript entries from JSON.
 *
 * @param agentId gotten from Agent.getAgentIdForStorage()
 * @param sessionId the preview sessions' ID, gotten originally from /start .SessionId
 * @returns Array of TranscriptEntry in file order (chronological append order).
 */
export const readTranscriptEntries = async (agentId: string, sessionId: string): Promise<TranscriptEntry[]> => {
  const filePath = await getHistoryDir(agentId, sessionId);
  try {
    const data = await readFile(filePath, 'utf-8');
    return data
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as TranscriptEntry);
  } catch {
    return [];
  }
};

// ====================================================
//         Agent Test Runner Detection
// ====================================================

export type TestRunnerType = 'agentforce-studio' | 'testing-center';

const TESTING_CENTER_PREFIX = '4KB';
const AGENTFORCE_STUDIO_PREFIX = '3A2';

/** Detects the test runner from a run ID's Salesforce ID prefix (`3A2` = Agentforce Studio, `4KB` = Testing Center). */
export function detectTestRunnerFromId(runId: string): TestRunnerType | undefined {
  if (runId.startsWith(AGENTFORCE_STUDIO_PREFIX)) return 'agentforce-studio';
  if (runId.startsWith(TESTING_CENTER_PREFIX)) return 'testing-center';
  return undefined;
}

/**
 * Determines which test runner to use based on available metadata types in the org.
 *
 * This function checks for the presence of:
 * - `AiEvaluationDefinition` (Testing Center)
 * - `AiTestingDefinition` (Agentforce Studio)
 *
 * If a test definition with the same name exists in both metadata types, an error is thrown
 * to prevent ambiguity.
 *
 * @param connection - The Salesforce connection
 * @param testDefinitionName - Optional test definition name to check for conflicts
 * @returns 'agentforce-studio' if only Agentforce Studio metadata exists, 'testing-center' if only Testing Center metadata exists
 * @throws {SfError} if both metadata types exist with the same test definition name
 * @throws {SfError} if neither metadata type exists
 *
 * @example
 * ```typescript
 * const runnerType = await determineTestRunner(connection, 'MyTestSuite');
 * if (runnerType === 'agentforce-studio') {
 *   const tester = new AgentforceStudioTester(connection);
 * } else {
 *   const tester = new AgentTester(connection);
 * }
 * ```
 */
export async function determineTestRunner(
  connection: Connection,
  testDefinitionName?: string
): Promise<TestRunnerType> {
  // Query both metadata types in parallel
  const [tcDefs, asDefs] = await Promise.all([
    connection.metadata.list({ type: 'AiEvaluationDefinition' }).catch(() => [] as AvailableDefinition[]),
    connection.metadata.list({ type: 'AiTestingDefinition' }).catch(() => [] as AvailableDefinition[]),
  ]);

  // If a specific test name is provided, check for conflicts
  if (testDefinitionName && tcDefs.length > 0 && asDefs.length > 0) {
    const tcNames = new Set(tcDefs.map((def) => def.fullName));
    const asNames = new Set(asDefs.map((def) => def.fullName));

    if (tcNames.has(testDefinitionName) && asNames.has(testDefinitionName)) {
      throw SfError.create({
        name: 'AmbiguousTestDefinition',
        message: `'${testDefinitionName}' exists in both Testing Center (AiEvaluationDefinition) and Agentforce Studio (AiTestingDefinition).`,
      });
    }

    if (tcNames.has(testDefinitionName)) {
      return 'testing-center';
    }

    if (asNames.has(testDefinitionName)) {
      return 'agentforce-studio';
    }
  }

  if (tcDefs.length > 0 && asDefs.length === 0) {
    return 'testing-center';
  }

  if (asDefs.length > 0 && tcDefs.length === 0) {
    return 'agentforce-studio';
  }

  // Neither exists
  throw SfError.create({
    name: 'NoTestDefinitionsFound',
    message:
      'No test definitions found in the org. Expected either AiEvaluationDefinition (Testing Center) or AiTestingDefinition (Agentforce Studio) metadata.',
  });
}

// ====================================================
//               Preview Session Store
// ====================================================

const SESSION_META_FILE = 'session-meta.json';
const SESSION_INDEX_FILE = 'index.json';

export type SessionType = 'simulated' | 'live' | 'published';
export type PreviewSessionMeta = { displayName?: string; timestamp?: string; sessionType?: SessionType };
type PreviewSessionIndex = Array<{
  sessionId: string;
  displayName?: string;
  timestamp?: string;
  sessionType?: SessionType;
}>;

async function readPreviewSessionIndex(indexPath: string): Promise<PreviewSessionIndex> {
  try {
    const raw = await readFile(indexPath, 'utf-8');
    return JSON.parse(raw) as PreviewSessionIndex;
  } catch {
    return [];
  }
}

/**
 * Atomically read-modify-write the preview sessions index.
 * Writes to a temp file then renames to avoid partial writes and reduce
 * the window for concurrent-write races (last writer wins, no silent drops).
 * Propagates errors so callers are aware of index failures.
 */
async function updatePreviewSessionIndex(
  indexPath: string,
  updater: (index: PreviewSessionIndex) => PreviewSessionIndex
): Promise<void> {
  const index = await readPreviewSessionIndex(indexPath);
  const updated = updater(index);
  const tmpPath = `${indexPath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(updated, null, 2), 'utf-8');
  await rename(tmpPath, indexPath);
}

/**
 * Save a marker so send/end can validate that the session was started for this agent.
 * Caller must have started the session (agent has sessionId set). Uses agent.getHistoryDir() for the path.
 * Pass displayName (authoring bundle name or production agent API name) so "agent preview sessions" can show it.
 */
export async function createPreviewSessionCache(
  agent: { getHistoryDir: () => Promise<string> },
  options?: { displayName?: string; sessionType?: SessionType }
): Promise<void> {
  const historyDir = await agent.getHistoryDir();
  const metaPath = path.join(historyDir, SESSION_META_FILE);
  const meta: PreviewSessionMeta = {
    displayName: options?.displayName,
    timestamp: new Date().toISOString(),
    sessionType: options?.sessionType,
  };
  await writeFile(metaPath, JSON.stringify(meta), 'utf-8');

  // Update the sessions index for ordered browsing
  const sessionId = path.basename(historyDir);
  const sessionsDir = path.dirname(historyDir);
  const indexPath = path.join(sessionsDir, SESSION_INDEX_FILE);
  await updatePreviewSessionIndex(indexPath, (index) => {
    if (!index.some((e) => e.sessionId === sessionId)) {
      index.push({
        sessionId,
        displayName: meta.displayName,
        timestamp: meta.timestamp,
        sessionType: meta.sessionType,
      });
    }
    return index;
  });
}

/**
 * Validate that the session was started for this agent (marker file exists in agent's history dir for current sessionId).
 * Caller must set sessionId on the agent (agent.setSessionId) before calling.
 * Throws SfError if the session marker is not found.
 */
export async function validatePreviewSession(agent: { getHistoryDir: () => Promise<string> }): Promise<void> {
  const historyDir = await agent.getHistoryDir();
  const metaPath = path.join(historyDir, SESSION_META_FILE);
  try {
    await readFile(metaPath, 'utf-8');
  } catch (error) {
    throw SfError.create({
      message: 'No preview session found for this session ID. Run "sf agent preview start" first.',
      name: 'PreviewSessionNotFound',
      cause: error,
    });
  }
}

/**
 * Remove the session marker so this session is no longer considered "active" for send/end without --session-id.
 * Call after ending the session. Caller must set sessionId on the agent before calling.
 */
export async function removePreviewSessionCache(agent: { getHistoryDir: () => Promise<string> }): Promise<void> {
  const historyDir = await agent.getHistoryDir();
  const metaPath = path.join(historyDir, SESSION_META_FILE);
  try {
    await unlink(metaPath);
  } catch {
    // already removed or never created
  }

  // Remove entry from the sessions index
  const sessionId = path.basename(historyDir);
  const sessionsDir = path.dirname(historyDir);
  const indexPath = path.join(sessionsDir, SESSION_INDEX_FILE);
  await updatePreviewSessionIndex(indexPath, (index) => index.filter((e) => e.sessionId !== sessionId));
}

/**
 * List session IDs that have a cache marker (started via "agent preview start") for this agent.
 * Uses project path and agent's storage ID to find .sfdx/agents/<agentId>/sessions/<sessionId>/session-meta.json.
 */
export async function getCachedPreviewSessionIds(
  project: SfProject,
  agent: { getAgentIdForStorage: () => string | Promise<string> }
): Promise<string[]> {
  const agentId = await agent.getAgentIdForStorage();
  const base = path.join(project.getPath(), '.sfdx');
  const sessionsDir = path.join(base, 'agents', agentId, 'sessions');
  const sessionIds: string[] = [];
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    const hasMarker = await Promise.all(
      dirs.map(async (name) => {
        try {
          await readFile(path.join(sessionsDir, name, SESSION_META_FILE), 'utf-8');
          return true;
        } catch {
          return false;
        }
      })
    );
    dirs.forEach((name, i) => {
      if (hasMarker[i]) sessionIds.push(name);
    });
  } catch {
    // sessions dir missing or unreadable
  }
  return sessionIds;
}

/**
 * Return the single "current" session ID when safe: exactly one cached session for this agent.
 * Returns undefined when there are zero or multiple sessions (caller should require --session-id).
 */
export async function getCurrentPreviewSessionId(
  project: SfProject,
  agent: { getAgentIdForStorage: () => string | Promise<string> }
): Promise<string | undefined> {
  const ids = await getCachedPreviewSessionIds(project, agent);
  return ids.length === 1 ? ids[0] : undefined;
}

export type CachedPreviewSessionInfo = { sessionId: string; timestamp?: string; sessionType?: SessionType };
export type CachedPreviewSessionEntry = {
  agentId: string;
  displayName?: string;
  sessions: CachedPreviewSessionInfo[];
};

/**
 * List all cached preview sessions in the project, grouped by agent ID.
 * displayName (when present in session-meta.json) is the authoring bundle name or production agent API name for display.
 * Use this to show users which sessions exist so they can end or clean up.
 */
export async function listCachedPreviewSessions(project: SfProject): Promise<CachedPreviewSessionEntry[]> {
  const base = path.join(project.getPath(), '.sfdx', 'agents');
  const result: CachedPreviewSessionEntry[] = [];
  try {
    const agentDirs = await readdir(base, { withFileTypes: true });
    const entries = await Promise.all(
      agentDirs
        .filter((ent) => ent.isDirectory())
        .map(async (ent) => {
          const agentId = ent.name;
          const sessionsDir = path.join(base, agentId, 'sessions');
          let sessions: CachedPreviewSessionInfo[] = [];
          let displayName: string | undefined;
          try {
            // Prefer the index for ordered, metadata-rich results
            const index = await readPreviewSessionIndex(path.join(sessionsDir, SESSION_INDEX_FILE));
            if (index.length > 0) {
              // Verify each indexed session still has its marker file (guard against manual cleanup)
              const verified = await Promise.all(
                index.map(async (entry) => {
                  try {
                    await readFile(path.join(sessionsDir, entry.sessionId, SESSION_META_FILE), 'utf-8');
                    return entry;
                  } catch {
                    return null;
                  }
                })
              );
              sessions = verified
                .filter((e): e is PreviewSessionIndex[number] => e !== null)
                .map(({ sessionId, timestamp, sessionType }) => ({ sessionId, timestamp, sessionType }));
              displayName = index.find((e) => e.displayName !== undefined)?.displayName;
            } else {
              // Fallback: scan directories (no index yet, e.g. sessions started before this feature)
              const sessionDirs = await readdir(sessionsDir, { withFileTypes: true });
              const sessionInfos = await Promise.all(
                sessionDirs
                  .filter((s) => s.isDirectory())
                  .map(async (s): Promise<(CachedPreviewSessionInfo & { displayName?: string }) | null> => {
                    try {
                      const raw = await readFile(path.join(sessionsDir, s.name, SESSION_META_FILE), 'utf-8');
                      const meta = JSON.parse(raw) as PreviewSessionMeta;
                      return {
                        sessionId: s.name,
                        timestamp: meta.timestamp,
                        sessionType: meta.sessionType,
                        displayName: meta.displayName,
                      };
                    } catch {
                      return null;
                    }
                  })
              );
              const validSessions = sessionInfos.filter(
                (s): s is CachedPreviewSessionInfo & { displayName?: string } => s !== null
              );
              sessions = validSessions.map(({ sessionId, timestamp, sessionType }) => ({
                sessionId,
                timestamp,
                sessionType,
              }));
              displayName = validSessions[0]?.displayName;
            }
          } catch {
            // no sessions dir or unreadable
          }
          return { agentId, displayName, sessions };
        })
    );
    result.push(...entries.filter((e) => e.sessions.length > 0));
  } catch {
    // no agents dir or unreadable
  }
  return result;
}
