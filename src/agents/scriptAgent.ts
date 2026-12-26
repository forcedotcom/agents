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
import fs, { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Lifecycle, SfError, SfProject } from '@salesforce/core';
import {
  AgentJson,
  type AgentPreviewEndResponse,
  AgentPreviewInterface,
  type AgentPreviewSendResponse,
  type AgentPreviewStartOptions,
  type AgentPreviewStartResponse,
  AgentScriptContent,
  type CompileAgentScriptResponse,
  COMPILATION_API_EXIT_CODES,
  ExtendedAgentJobSpec,
  PlannerResponse,
  PreviewMetadata,
  PublishAgent,
  PublishOptions,
  ScriptAgentOptions,
} from '../types';
import {
  logSessionToIndex,
  getHttpStatusCode,
  requestWithEndpointFallback,
  findAuthoringBundle,
  getHistoryDir,
  TranscriptEntry,
  getAllHistory,
  getAgentIndexDir,
  logTurnToHistory,
  recordTraceForTurn,
  SessionHistoryBuffer,
} from '../utils';
import { getDebugLog } from '../apexUtils';
import { generateAgentScript } from '../templates/agentScriptTemplate';
import { applyStringReplacementsToAgent } from '../stringReplacements';
import { ScriptAgentPublisher } from './scriptAgentPublisher';
import { AgentBase } from './agentBase';

export class ScriptAgent extends AgentBase {
  public preview: AgentPreviewInterface & {
    setMockMode: (mockMode: 'Mock' | 'Live Test') => void;
  };
  private mockMode: 'Mock' | 'Live Test' = 'Mock';
  private agentScriptContent: AgentScriptContent;
  private agentJson: AgentJson | undefined;
  private readonly apiBase: string;
  private readonly aabDirectory: string;
  private readonly metaContent: string;
  private readonly agentFilePath: string;
  public constructor(private options: ScriptAgentOptions) {
    super(options.connection);
    this.apiBase = 'https://api.salesforce.com/einstein/ai-agent';

    // Find the AAB directory using the project
    const projectDirs = options.project.getPackageDirectories();
    const searchDirs = projectDirs.map((pkgDir) => pkgDir.fullPath);
    const foundDirectory = findAuthoringBundle(searchDirs, options.aabName);

    if (!foundDirectory) {
      throw SfError.create({
        name: 'AABNotFound',
        message: `Cannot find an authoring bundle named '${
          options.aabName
        }' in the project. Searched in: ${searchDirs.join(', ')}`,
      });
    }

    this.aabDirectory = foundDirectory;

    // Set initial name from AAB name (will be updated when agent is compiled)
    this.name = options.aabName;

    // Load the .agent file
    this.agentFilePath = join(this.aabDirectory, `${options.aabName}.agent`);
    this.agentScriptContent = fs.readFileSync(this.agentFilePath, 'utf-8');

    // Load and validate the bundle-meta.xml file
    const bundleMetaPath = join(this.aabDirectory, `${options.aabName}.bundle-meta.xml`);
    if (!existsSync(bundleMetaPath)) {
      throw SfError.create({
        name: 'BundleMetaNotFound',
        message: `Cannot find bundle-meta.xml file for '${options.aabName}' at ${bundleMetaPath}`,
      });
    }
    this.metaContent = fs.readFileSync(bundleMetaPath, 'utf-8');

    if (options.agentJson) {
      this.agentJson = options.agentJson;
      this.name = options.agentJson.globalConfiguration?.label?.trim() || options.aabName;
    }

    this.preview = {
      start: (
        mockModeOrOptions?: 'Mock' | 'Live Test' | AgentPreviewStartOptions,
        apexDebugging?: boolean,
        startOptions?: AgentPreviewStartOptions
      ): Promise<AgentPreviewStartResponse> => {
        if (typeof mockModeOrOptions === 'object' && mockModeOrOptions !== null) {
          return this.startPreview(undefined, undefined, mockModeOrOptions);
        }
        return this.startPreview(mockModeOrOptions, apexDebugging, startOptions);
      },
      send: (message: string): Promise<AgentPreviewSendResponse> => this.sendMessage(message),
      getAllTraces: (): Promise<PlannerResponse[]> => this.getAllTracesFromDisc(),
      end: (): Promise<AgentPreviewEndResponse> => this.endSession(),
      saveSession: (outputDir: string): Promise<string> => this.saveSessionTo(outputDir),
      setMockMode: (mockMode: 'Mock' | 'Live Test'): void => this.setMockMode(mockMode),
      setApexDebugging: (apexDebugging: boolean): void => this.setApexDebugging(apexDebugging),
    } as AgentPreviewInterface & { setMockMode: (mockMode: 'Mock' | 'Live Test') => void };
  }

  /**
   * Creates an AiAuthoringBundle directory, .script file, and -meta.xml file
   *
   * @returns Promise<void>
   * @beta
   * @param options {
   * project: SfProject;
   * bundleApiName: string;
   * outputDir?: string;
   * agentSpec?: ExtendedAgentJobSpec;
   *}
   */
  public static async createAuthoringBundle(options: {
    project: SfProject;
    bundleApiName: string;
    outputDir?: string;
    agentSpec?: ExtendedAgentJobSpec;
  }): Promise<void> {
    // this will eventually be done via AI in the org, but for now, we're hardcoding a valid .agent file boilerplate response

    const agentScript = generateAgentScript(options.bundleApiName, options.agentSpec);

    // Get default output directory if not specified
    const targetOutputDir = join(
      options.outputDir ?? join(options.project.getDefaultPackage().fullPath, 'main', 'default'),
      'aiAuthoringBundles',
      options.bundleApiName
    );
    mkdirSync(targetOutputDir, { recursive: true });

    // Generate file paths
    const agentPath = join(targetOutputDir, `${options.bundleApiName}.agent`);
    const metaXmlPath = join(targetOutputDir, `${options.bundleApiName}.bundle-meta.xml`);

    // Write Agent file
    await writeFile(agentPath, agentScript);

    // Write meta.xml file
    const metaXml = `<?xml version="1.0" encoding="UTF-8"?>
<AiAuthoringBundle xmlns="http://soap.sforce.com/2006/04/metadata">
  <bundleType>AGENT</bundleType>
</AiAuthoringBundle>`;
    await writeFile(metaXmlPath, metaXml);
  }

  public async refreshContent(): Promise<void> {
    this.agentScriptContent = await fs.promises.readFile(this.agentFilePath, 'utf-8');
    await this.compile();
  }

  public async getTrace(planId: string): Promise<PlannerResponse> {
    return requestWithEndpointFallback<PlannerResponse>(await this.getJwtConnection(), {
      method: 'GET',
      url: `${this.apiBase}/v1.1/preview/sessions/${this.sessionId!}/plans/${planId}`,
      headers: {
        'x-client-name': 'afdx',
      },
    });
  }

  /**
   * Compiles AgentScript returning agent JSON when successful, otherwise the compile errors are returned.
   *
   * @returns Promise<CompileAgentScriptResponse> The raw API response
   * @beta
   */
  public async compile(): Promise<CompileAgentScriptResponse> {
    const url = `${this.apiBase}/v1.1/authoring/scripts`;

    const compileData = {
      assets: [
        {
          type: 'AFScript',
          name: 'AFScript',
          content: this.agentScriptContent,
        },
      ],
      afScriptVersion: '2.0.0',
    };

    const headers = {
      'x-client-name': 'afdx',
      'content-type': 'application/json',
    };

    try {
      const response = await requestWithEndpointFallback<CompileAgentScriptResponse>(
        await this.getJwtConnection(),
        {
          method: 'POST',
          url,
          headers,
          body: JSON.stringify(compileData),
        },
        { retry: { maxRetries: 3 } }
      );
      if (response.status === 'success') {
        this.agentJson = response.compiledArtifact;

        // Set the display name from agentJson label, or fallback to AAB name
        this.name = this.agentJson.globalConfiguration.label || this.options.aabName;
      }

      return response;
    } catch (error) {
      // Check if it's a 404 from our fallback function
      const sfError = error as SfError;
      if (sfError.name === 'AgentApiNotFound') {
        sfError.exitCode = COMPILATION_API_EXIT_CODES.NOT_FOUND;
        throw sfError;
      }
      // Handle 500 errors specially
      const statusCode = getHttpStatusCode(error);
      const wrapped = SfError.wrap(error);
      if (statusCode === 500) {
        wrapped.exitCode = COMPILATION_API_EXIT_CODES.SERVER_ERROR;
      }
      throw wrapped;
    }
  }
  /**
   * Publish an AgentJson representation to the org
   *
   * @beta
   * @param skipMetadataRetrieve Whether to skip retrieving the agent metadata from the org
   * @param options.sourceType Where the agent came from ("Bot" for a converted Einstein Bot). Sent on the first publish only.
   * @returns {Promise<PublishAgent>} The publish response
   */
  public async publish(skipMetadataRetrieve?: boolean, options?: PublishOptions): Promise<PublishAgent> {
    // Apply string replacements before compiling for publish
    const originalContent = this.agentScriptContent;
    try {
      const replacementResult = await applyStringReplacementsToAgent(
        this.agentFilePath,
        this.agentScriptContent,
        this.options.project
      );

      // Temporarily replace content with the result of string replacements
      this.agentScriptContent = replacementResult.content;

      // Log replacements if any were made
      if (replacementResult.replacementsMade > 0) {
        void Lifecycle.getInstance().emit('agents:string-replacements-applied', {
          replacements: replacementResult.replacements,
        });
      }

      const compileResult = await this.compile();

      if (compileResult.status === 'failure') {
        this.agentJson = undefined;

        const { errors } = compileResult;

        const message =
          errors
            .map(
              (error) =>
                `${error.errorType}: ${error.description} [Ln ${error.lineStart}, Col ${error.colStart}]`
            )
            .join('\n') || 'Agent compilation failed.';

        const error = SfError.create({
          name: 'CompileAgentScriptError',
          message,
          data: { errors },
        });

        error.exitCode = 1;
        throw error;
      }
    } finally {
      // Always restore original content after compilation
      this.agentScriptContent = originalContent;
    }

    const publisher = new ScriptAgentPublisher(
      this.options.connection,
      this.options.project,
      this.agentJson!,
      skipMetadataRetrieve,
      options
    );
    return publisher.publishAgentJson();
  }

  public getHistoryFromDisc(sessionId?: string): Promise<{
    metadata: PreviewMetadata | null;
    transcript: TranscriptEntry[];
    traces: PlannerResponse[];
  }> {
    // Use provided sessionId, or fall back to this.sessionId, or let getAllHistory find the most recent
    const actualSessionId = sessionId ?? this.sessionId;

    return getAllHistory(this.getAgentIdForStorage(), actualSessionId);
  }

  /**
   * Ending is not required
   * this will save all the transcripts to disc
   *
   * @returns `AgentPreviewEndResponse`
   */
  public async endSession(): Promise<AgentPreviewEndResponse> {
    if (!this.sessionId) {
      return Promise.resolve({ messages: [], _links: [] } as unknown as AgentPreviewEndResponse);
    }

    if (this.historyDir && this.historyBuffer) {
      const endTime = new Date().toISOString();
      const endEntry = {
        timestamp: endTime,
        agentId: this.getAgentIdForStorage(),
        sessionId: this.sessionId,
        role: 'agent' as const,
        reason: 'UserRequest',
        raw: [],
      };
      await logTurnToHistory(endEntry, ++this.turnCounter, this.historyDir, this.historyBuffer);

      // Flush all buffered data to disk (turn-index.json and metadata.json)
      await this.historyBuffer.flush(endTime);
    }

    // Clear session data for next session
    this.sessionId = undefined;
    this.historyDir = undefined;
    this.historyBuffer = undefined;
    this.planIds = new Set<string>();

    return Promise.resolve({ messages: [], _links: [] } as unknown as AgentPreviewEndResponse);
  }

  public getAgentIdForStorage(): string {
    return this.options.aabName;
  }

  protected canApexDebug(): boolean {
    return this.mockMode === 'Live Test';
  }

  protected async handleApexDebuggingSetup(): Promise<void> {
    // ScriptAgent doesn't need trace flag setup for Apex debugging
    // Apex debugging is handled differently for script agents
    // Reference this to satisfy linter
    void this;
    return Promise.resolve();
  }

  protected async sendMessage(message: string): Promise<AgentPreviewSendResponse> {
    if (!this.sessionId) {
      throw SfError.create({ name: 'noSessionId', message: 'Agent not started, please call .start() first' });
    }

    // Auto-resume session if historyBuffer is not initialized but sessionId is set
    if (!this.historyBuffer) {
      await this.resumeSession(this.sessionId);
      // Double-check that resumeSession succeeded
      if (!this.historyBuffer) {
        throw SfError.create({ name: 'noHistoryBuffer', message: 'Failed to resume session' });
      }
    }

    const url = `${this.apiBase}/v1.1/preview/sessions/${this.sessionId}/messages`;

    const body = {
      message: {
        sequenceId: Date.now(),
        type: 'Text',
        text: message,
      },
      variables: [],
    };

    try {
      const start = Date.now();

      // Handle Apex debugging setup if needed
      if (this.apexDebugging && this.canApexDebug()) {
        await this.handleApexDebuggingSetup();
      }

      const agentId = this.getAgentIdForStorage();

      // Ensure session directory exists
      this.historyDir ??= await getHistoryDir(agentId, this.sessionId);

      await logTurnToHistory(
        {
          timestamp: new Date().toISOString(),
          agentId,
          sessionId: this.sessionId,
          role: 'user' as const,
          text: message,
        },
        ++this.turnCounter,
        this.historyDir,
        this.historyBuffer
      );

      const response = await requestWithEndpointFallback<AgentPreviewSendResponse>(await this.getJwtConnection(), {
        method: 'POST',
        url,
        body: JSON.stringify(body),
        headers: {
          'x-client-name': 'afdx',
        },
      });

      const planId = response.messages.at(0)!.planId;
      this.planIds.add(planId);

      const agentTurn = ++this.turnCounter;
      await logTurnToHistory(
        {
          timestamp: new Date().toISOString(),
          agentId,
          sessionId: this.sessionId,
          role: 'agent' as const,
          text: response.messages.at(0)?.message,
          raw: response.messages,
        },
        agentTurn,
        this.historyDir,
        this.historyBuffer
      );

      // Fetch and write trace immediately if available
      if (planId) {
        const trace = await this.getTrace(planId);
        await recordTraceForTurn(this.historyDir, agentTurn, planId, trace, this.historyBuffer);
      }

      // Flush buffer to keep turn-index.json and metadata.json up to date
      await this.historyBuffer.flush();

      if (this.apexDebugging && this.canApexDebug()) {
        const apexLog = await getDebugLog(await this.getStandardConnection(), start, Date.now());
        if (apexLog) {
          response.apexDebugLog = apexLog;
        }
      }

      return response;
    } catch (err) {
      throw SfError.wrap(err);
    }
  }

  private setMockMode(mockMode: 'Mock' | 'Live Test'): void {
    this.mockMode = mockMode;
  }

  private async startPreview(
    mockMode?: 'Mock' | 'Live Test',
    apexDebugging?: boolean,
    options?: AgentPreviewStartOptions
  ): Promise<AgentPreviewStartResponse> {
    if (!this.agentJson) {
      void Lifecycle.getInstance().emit('agents:compiling', {});
      await this.compile();
    }

    if (!this.agentJson) {
      throw SfError.create({ message: 'error compiling', name: 'unable to start preview' });
    }

    // Use the provided mockMode parameter if given, otherwise keep the previously set one
    if (mockMode !== undefined) {
      this.mockMode = mockMode;
    }
    if (apexDebugging !== undefined) {
      this.apexDebugging = apexDebugging;
    }

    // send bypassUser=false when the compiledAgent.globalConfiguration.defaultAgentUser is INVALID
    const standardConn = await this.getStandardConnection();
    // A compiled authoring bundle may omit defaultAgentUser, so it can be undefined here;
    // treat an absent user as INVALID (bypassUser=false) rather than dereferencing it.
    // Escape single quotes so a defaultAgentUser carrying one cannot break out of the SOQL
    // string literal (CWE-89). Mirrors the repo's canonical pattern in agentEvalRunner.ts.
    const escapedDefaultAgentUser = this.agentJson.globalConfiguration.defaultAgentUser?.replace(/'/g, "''");
    let bypassUser =
      escapedDefaultAgentUser !== undefined &&
      (
        await standardConn.query<{ Id: string }>(
          `SELECT Id FROM USER WHERE username='${escapedDefaultAgentUser}'`
        )
      ).totalSize === 1;

    if (bypassUser && this.agentJson.globalConfiguration.agentType === 'AgentforceEmployeeAgent') {
      // another situation which bypassUser = false, is when previewing an agent script, with a valid default_agent_user, and it's an AgentforceEmployeeAgent type
      bypassUser = false;
    }

    const agentDefinition = this.agentJson;
    agentDefinition.agentVersion.developerName = this.metaContent.match(/<target>.*(v\d+)<\/target>/)?.at(1) ?? 'v0';

    const body = {
      agentDefinition,
      enableSimulationMode: this.mockMode === 'Mock',
      externalSessionKey: randomUUID(),
      instanceConfig: {
        endpoint: this.options.connection.instanceUrl,
      },
      variables: options?.contextVariables ?? [],
      parameters: {},
      streamingCapabilities: {
        chunkTypes: ['Text', 'LightningChunk'],
      },
      richContentCapabilities: {},
      bypassUser,
      executionHistory: [],
      conversationContext: [],
    };

    try {
      void Lifecycle.getInstance().emit('agents:simulation-starting', {});

      let response: AgentPreviewStartResponse;
      try {
        response = await requestWithEndpointFallback<AgentPreviewStartResponse>(
          await this.getJwtConnection(),
          {
            method: 'POST',
            url: `${this.apiBase}/v1.1/preview/sessions`,
            headers: {
              'x-attributed-client': 'no-builder', // <- removes markdown from responses
              'x-client-name': 'afdx',
            },
            body: JSON.stringify(body),
          },
          { retry: { maxRetries: 3 } }
        );
      } catch (error) {
        // If it's not a 404, add custom error handling
        const err = SfError.wrap(error);
        const stackToCheck = (err.cause as Error)?.stack ?? err.stack;
        if (this.mockMode === 'Live Test' && stackToCheck?.includes('Internal Error')) {
          err.message =
            "ensure the 'default_agent_user' set, is valid, and has the required permission sets assigned ['AgentforceServiceAgentBase', 'AgentforceServiceAgentUser', 'EinsteinGPTPromptTemplateUser']";
        }
        throw err;
      }
      this.sessionId = response.sessionId;
      const agentIdForStorage = this.options.aabName;

      // Initialize session directory and write initial data
      // Session directory structure:
      // .sfdx/agents/<agentId>/sessions/<sessionId>/
      // ├── transcript.jsonl    # All transcript entries (one per line)
      // ├── traces/             # Individual trace files
      // │   ├── <planId1>.json
      // │   └── <planId2>.json
      // └── metadata.json       # Session metadata (start time, end time, planIds, etc.)
      this.historyDir = await getHistoryDir(agentIdForStorage, response.sessionId);
      const startTime = new Date().toISOString();

      // Initialize history buffer (no file I/O yet)
      this.historyBuffer = new SessionHistoryBuffer(
        this.historyDir,
        response.sessionId,
        agentIdForStorage,
        startTime,
        this.mockMode
      );
      this.turnCounter = 0;

      // Write initial agent messages immediately
      const initialEntry = {
        timestamp: startTime,
        agentId: agentIdForStorage,
        sessionId: response.sessionId,
        role: 'agent' as const,
        text: response.messages.map((m) => m.message).join('\n'),
        raw: response.messages,
      };
      await logTurnToHistory(initialEntry, ++this.turnCounter, this.historyDir, this.historyBuffer);

      // Write turn-index.json and metadata.json immediately so they exist after session start
      await this.historyBuffer.flush();

      const agentDir = await getAgentIndexDir(agentIdForStorage);
      await logSessionToIndex(agentDir, {
        sessionId: response.sessionId,
        startTime,
        simulated: this.mockMode === 'Mock',
        agentId: agentIdForStorage,
      });

      return response;
    } catch (err) {
      throw SfError.wrap(err);
    }
  }
}
