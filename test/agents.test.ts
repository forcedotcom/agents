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
import { join } from 'node:path';
import fs from 'node:fs/promises';
import { expect } from 'chai';
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { Connection, SfError, SfProject } from '@salesforce/core';
import { ComponentSet, ComponentSetBuilder, MetadataApiRetrieve } from '@salesforce/source-deploy-retrieve';
import sinon from 'sinon';
import { Agent, decodeResponse } from '../src/agent';
import type { AgentCreateConfig, DraftAgentTopics, ExtendedAgentJobSpec } from '../src/types';
import { AgentSource, COMPILATION_API_EXIT_CODES } from '../src/types';
import { ScriptAgent } from '../src';
import { ScriptAgentPublisher } from '../src/agents/scriptAgentPublisher';
import { ConnectionManager, setManagerForTesting } from '../src/connectionManager';
import { compileAgentScriptResponseFailure, compileAgentScriptResponseSuccess } from './testData';

function createMockConnectionManager(conn: Connection): ConnectionManager {
  return {
    jwtConnection: conn,
    standardConnection: conn,
    getJwtConnection: () => conn,
    getStandardConnection: () => conn,
    inspectJwt: () => ({
      isValid: true,
      hasRequiredFields: true,
      missingFields: [],
      isExpired: false,
    }),
  } as unknown as ConnectionManager;
}

describe('Agents', () => {
  const $$ = new TestContext();
  let testOrg: MockTestOrgData;
  let connection: Connection;
  let connectionManager: ConnectionManager;

  beforeEach(async () => {
    $$.inProject(true);
    testOrg = new MockTestOrgData();
    process.env.SF_MOCK_DIR = join('test', 'mocks');
    connection = await testOrg.getConnection();
    connection.instanceUrl = 'https://api.salesforce.com';
    // restore the connection sandbox so that it doesn't override the builtin mocking (MaybeMock)
    $$.SANDBOXES.CONNECTION.restore();
    connectionManager = createMockConnectionManager(connection);
    setManagerForTesting(connection, connectionManager);
  });

  afterEach(() => {
    delete process.env.SF_MOCK_DIR;
  });

  it('createSpec (mock behavior) should return a spec', async () => {
    const agentType = 'customer';
    const companyName = 'Coral Cloud Enterprises';
    const output = await Agent.createSpec(connection, {
      agentType,
      role: 'answer questions about vacation_rentals',
      companyName,
      companyDescription: 'Provide vacation rentals and activities',
    });

    expect(output).to.have.property('topics');
    expect(output).to.have.property('agentType', agentType);
    expect(output).to.have.property('companyName', companyName);
    expect(output.topics).to.be.an('array').with.lengthOf(10);
    expect(output.topics[0]).to.have.property('name', 'Guest_Experience_Enhancement');
  });

  it('createSpec throws when groundingContext is provided without promptTemplateName', async () => {
    try {
      await Agent.createSpec(connection, {
        agentType: 'customer',
        role: 'answer questions about vacation_rentals',
        companyName: 'Coral Cloud Enterprises',
        companyDescription: 'Provide vacation rentals and activities',
        groundingContext: 'Only recommend pet-friendly rentals.',
      });
      expect.fail('expected createSpec to throw when groundingContext is set without promptTemplateName');
    } catch (err) {
      expect(err).to.be.instanceOf(SfError);
      expect((err as SfError).name).to.equal('GroundingContextRequiresPromptTemplateError');
    }
  });

  describe('HTML entity decoding', () => {
    it('should decode HTML entities in error messages', () => {
      const errorResponse = {
        errorMessage:
          'Error generating agent definition. Cannot invoke &quot;String.equals(Object)&quot; because the return value of &quot;agentforce.ai.assist.connect.api.outputs.AgentGenActionRepresentationBuilder.getApiName()&quot; is null',
        isSuccess: false,
      };

      const decoded = decodeResponse(errorResponse);

      // Verify HTML entities are decoded
      expect(decoded.errorMessage).to.include('"String.equals(Object)"');
      expect(decoded.errorMessage).to.include(
        '"agentforce.ai.assist.connect.api.outputs.AgentGenActionRepresentationBuilder.getApiName()"'
      );
      expect(decoded.errorMessage).to.not.include('&quot;');
      expect(decoded.isSuccess).to.equal(false);
    });
  });

  describe('compile AgentScript', () => {
    let requestStub: sinon.SinonStub;
    let sfProject: SfProject;

    beforeEach(async () => {
      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();
      $$.SANDBOX.stub(connection, 'getConnectionOptions').returns({
        accessToken: 'test_access_token',
        instanceUrl: connection.instanceUrl,
      });
      requestStub = $$.SANDBOX.stub(connection, 'request');
      requestStub
        .withArgs(sinon.match({ url: `${connection.instanceUrl}/agentforce/bootstrap/nameduser` }))
        // eslint-disable-next-line camelcase
        .resolves({ access_token: 'test_access_token' });

      sfProject = SfProject.getInstance();
      // @ts-expect-error Not the full package def
      $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app' });
      $$.SANDBOX.stub(sfProject, 'getPackageDirectories').returns([
        { fullPath: 'force-app', path: 'force-app', package: '', versionNumber: '', name: 'force-app' },
      ]);

      const aabDirectory = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'myAgent');
      await fs.mkdir(aabDirectory, { recursive: true });
      await fs.writeFile(
        join(aabDirectory, 'myAgent.agent'),
        'system:\n  instructions: "You are an AI Agent."\n  developer_name: "myAgent"\n  agent_label: "My Agent"'
      );
      await fs.writeFile(
        join(aabDirectory, 'myAgent.bundle-meta.xml'),
        '<?xml version="1.0" encoding="UTF-8"?>\n<AiAuthoringBundle xmlns="http://soap.sforce.com/2006/04/metadata">\n    <bundleType>AGENT</bundleType>\n</AiAuthoringBundle>'
      );
    });

    afterEach(async () => {
      await fs.rm(join('force-app'), { recursive: true, force: true });
      sinon.restore();
    });

    it('should set exitCode 2 when compile API returns 404', async () => {
      const err404 = Object.assign(new Error('Not Found'), {
        name: 'ERROR_HTTP_404',
        errorCode: 'ERROR_HTTP_404',
        data: { errorCode: 'ERROR_HTTP_404', message: '' },
      });
      requestStub.withArgs(sinon.match.has('url', sinon.match(/authoring\/scripts/))).rejects(err404);

      const agent = new ScriptAgent({ connection, project: sfProject!, aabName: 'myAgent' });
      try {
        await agent.compile();
        expect.fail('Expected compile() to throw');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('AgentApiNotFound');
        expect((error as SfError).exitCode).to.equal(COMPILATION_API_EXIT_CODES.NOT_FOUND);
      }
    });

    it('should set exitCode 3 when compile API returns 500', async () => {
      const err500 = Object.assign(new Error('Internal Server Error'), {
        name: 'ERROR_HTTP_500',
        errorCode: 'ERROR_HTTP_500',
        data: { errorCode: 'ERROR_HTTP_500', message: '' },
      });
      requestStub.withArgs(sinon.match.has('url', sinon.match(/authoring\/scripts/))).rejects(err500);

      const agent = new ScriptAgent({ connection, project: sfProject!, aabName: 'myAgent' });
      try {
        await agent.compile();
        expect.fail('Expected compile() to throw');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).exitCode).to.equal(COMPILATION_API_EXIT_CODES.SERVER_ERROR);
      }
    });

    it('does not publish a cached artifact when the latest compilation fails', async () => {
      const successfulCompilation = compileAgentScriptResponseSuccess;

      if (successfulCompilation.status !== 'success') {
        throw new Error('Expected the successful compilation fixture');
      }

      const staleAgentJson = {
        ...successfulCompilation.compiledArtifact,
        globalConfiguration: {
          ...successfulCompilation.compiledArtifact.globalConfiguration,
          developerName: 'myAgent',
          label: 'Previously compiled agent',
        },
      };

      const compileRequestStub = requestStub.withArgs(sinon.match.has('url', sinon.match(/authoring\/scripts/)));

      // First compilation succeeds and populates ScriptAgent.agentJson.
      compileRequestStub.onFirstCall().resolves({
        ...compileAgentScriptResponseSuccess,
        compiledArtifact: staleAgentJson,
      });

      // publish() performs another compilation, which now fails.
      compileRequestStub.onSecondCall().resolves(compileAgentScriptResponseFailure);

      const publishStub = $$.SANDBOX.stub(ScriptAgentPublisher.prototype, 'publishAgentJson').resolves({
        id: 'unexpected-id',
        entityId: 'unexpected-entity-id',
      } as never);

      const agent = new ScriptAgent({
        connection,
        project: sfProject,
        aabName: 'myAgent',
      });

      const firstCompilation = await agent.compile();
      expect(firstCompilation.status).to.equal('success');

      let caught: unknown;
      try {
        await agent.publish();
      } catch (error) {
        caught = error;
      }

      if (caught === undefined) {
        expect.fail('publish should have thrown');
      }

      expect(compileRequestStub.callCount).to.equal(2);
      expect(publishStub.called, 'publisher must not run after compilation failure').to.equal(false);
      expect(caught).to.be.instanceOf(SfError);

      const error = caught as SfError;
      expect(error.name).to.equal('CompileAgentScriptError');
      expect(error.message).to.equal('SyntaxError: Invalid syntax in agent script [Ln 5, Col 10]');
      expect(error.exitCode).to.equal(1);
      expect(error.data).to.deep.equal({
        errors: compileAgentScriptResponseFailure.errors,
      });
    });

    it('should apply string replacements during publish', async () => {
      // Set up environment variable for replacement
      process.env.AGENT_INSTRUCTIONS = 'You are a helpful assistant.';

      // Create agent file with placeholder
      const aabDirectory = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'myAgent');
      await fs.writeFile(
        join(aabDirectory, 'myAgent.agent'),
        'system:\n  instructions: "REPLACE_INSTRUCTIONS"\n  developer_name: "myAgent"\n  agent_label: "My Agent"'
      );

      // Configure string replacements in project
      $$.SANDBOX.stub(sfProject, 'getSfProjectJson').returns({
        get: (key: string) => {
          if (key === 'replacements') {
            return [
              {
                glob: '**/aiAuthoringBundles/**/*.agent',
                stringToReplace: 'REPLACE_INSTRUCTIONS',
                replaceWithEnv: 'AGENT_INSTRUCTIONS',
              },
            ];
          }
          return undefined;
        },
      } as never);

      $$.SANDBOX.stub(sfProject, 'getPath').returns(process.cwd());

      // Mock successful compilation response
      requestStub.withArgs(sinon.match.has('url', sinon.match(/authoring\/scripts/))).resolves({
        status: 'success',
        compiledArtifact: {
          schemaVersion: '1.0',
          globalConfiguration: {
            developerName: 'myAgent',
            label: 'My Agent',
            description: '',
            enableEnhancedEventLogs: false,
            agentType: 'AgentforceServiceAgent',
            templateName: '',
            defaultAgentUser: '',
            defaultOutboundRouting: '',
            contextVariables: [],
          },
          agentVersion: {
            developerName: null,
            plannerType: 'standard',
            systemMessages: [],
            modalityParameters: {
              voice: {
                inboundModel: null,
                inboundFillerWordsDetection: null,
                outboundVoice: null,
                outboundModel: null,
                outboundSpeed: null,
                outboundStyleExaggeration: null,
              },
              language: {
                defaultLocale: 'en_US',
                additionalLocales: [],
                allAdditionalLocales: false,
              },
            },
            additionalParameters: false,
            company: '',
            role: '',
            stateVariables: [],
            initialNode: '',
            nodes: [],
            knowledgeDefinitions: null,
          },
        },
        errors: [],
        syntacticMap: { blocks: [] },
        dslVersion: '0.0.3.rc29',
      });

      // Mock publish flow
      $$.SANDBOX.stub(ScriptAgentPublisher.prototype, 'publishAgentJson').resolves({
        id: 'test-id',
        entityId: 'test-entity-id',
      } as never);

      const agent = new ScriptAgent({ connection, project: sfProject!, aabName: 'myAgent' });
      // Replacements are applied during publish flow
      await agent.publish();

      // Verify that the compile request was called with replaced content
      const calls = requestStub.getCalls();
      const compileCall = calls.find(
        (call) =>
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
          call.args[0]?.url?.includes('authoring/scripts') as boolean
      );
      expect(compileCall).to.exist;

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const requestBody = JSON.parse(compileCall!.args[0].body as string) as {
        assets: Array<{ content: string }>;
      };
      expect(requestBody.assets[0].content).to.include('You are a helpful assistant.');
      expect(requestBody.assets[0].content).to.not.include('REPLACE_INSTRUCTIONS');

      delete process.env.AGENT_INSTRUCTIONS;
    });

    it('does not publish when string replacements cause compilation failure', async () => {
      const previousInstructions = process.env.AGENT_INSTRUCTIONS;
      const invalidInstructions = 'Invalid "instructions"';

      process.env.AGENT_INSTRUCTIONS = invalidInstructions;

      try {
        const aabDirectory = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'myAgent');

        await fs.writeFile(
          join(aabDirectory, 'myAgent.agent'),
          'system:\n  instructions: "REPLACE_INSTRUCTIONS"\n  developer_name: "myAgent"\n  agent_label: "My Agent"'
        );

        $$.SANDBOX.stub(sfProject, 'getSfProjectJson').returns({
          get: (key: string) => {
            if (key === 'replacements') {
              return [
                {
                  glob: '**/aiAuthoringBundles/**/*.agent',
                  stringToReplace: 'REPLACE_INSTRUCTIONS',
                  replaceWithEnv: 'AGENT_INSTRUCTIONS',
                },
              ];
            }
            return undefined;
          },
        } as never);

        $$.SANDBOX.stub(sfProject, 'getPath').returns(process.cwd());

        const compileRequestStub = requestStub.withArgs(
          sinon.match.has('url', sinon.match(/authoring\/scripts/))
        );

        compileRequestStub.onFirstCall().resolves(compileAgentScriptResponseSuccess);
        compileRequestStub.onSecondCall().resolves(compileAgentScriptResponseFailure);

        const publishStub = $$.SANDBOX.stub(
          ScriptAgentPublisher.prototype,
          'publishAgentJson'
        );

        const agent = new ScriptAgent({
          connection,
          project: sfProject,
          aabName: 'myAgent',
        });

        const firstCompilation = await agent.compile();
        expect(firstCompilation.status).to.equal('success');

        let caught: unknown;
        try {
          await agent.publish();
        } catch (error) {
          caught = error;
        }

        expect(caught).to.be.instanceOf(SfError);
        expect((caught as SfError).name).to.equal('CompileAgentScriptError');
        expect(compileRequestStub.callCount).to.equal(2);
        expect(publishStub.called).to.equal(false);

        const requestBodies = compileRequestStub.getCalls().map(
          (call) => 
            // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
             JSON.parse(call.args[0].body as string) as {
              assets: Array<{ content: string }>;
            }
          );

        expect(requestBodies[0].assets[0].content).to.include('REPLACE_INSTRUCTIONS');
        expect(requestBodies[1].assets[0].content).to.include(invalidInstructions);
        expect(requestBodies[1].assets[0].content).to.not.include('REPLACE_INSTRUCTIONS');
      } finally {
        if (previousInstructions === undefined) {
          delete process.env.AGENT_INSTRUCTIONS;
        } else {
          process.env.AGENT_INSTRUCTIONS = previousInstructions;
        }
      }
    });

    it('should NOT apply string replacements on regular compile', async () => {
      // Set up environment variable for replacement
      process.env.AGENT_INSTRUCTIONS = 'You are a helpful assistant.';

      // Create agent file with placeholder
      const aabDirectory = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'myAgent');
      await fs.writeFile(
        join(aabDirectory, 'myAgent.agent'),
        'system:\n  instructions: "REPLACE_INSTRUCTIONS"\n  developer_name: "myAgent"\n  agent_label: "My Agent"'
      );

      // Configure string replacements in project
      $$.SANDBOX.stub(sfProject, 'getSfProjectJson').returns({
        get: (key: string) => {
          if (key === 'replacements') {
            return [
              {
                glob: '**/aiAuthoringBundles/**/*.agent',
                stringToReplace: 'REPLACE_INSTRUCTIONS',
                replaceWithEnv: 'AGENT_INSTRUCTIONS',
              },
            ];
          }
          return undefined;
        },
      } as never);

      $$.SANDBOX.stub(sfProject, 'getPath').returns(process.cwd());

      // Mock successful compilation response
      requestStub.withArgs(sinon.match.has('url', sinon.match(/authoring\/scripts/))).resolves({
        status: 'success',
        compiledArtifact: {
          schemaVersion: '1.0',
          globalConfiguration: {
            developerName: 'myAgent',
            label: 'My Agent',
            description: '',
            enableEnhancedEventLogs: false,
            agentType: 'AgentforceServiceAgent',
            templateName: '',
            defaultAgentUser: '',
            defaultOutboundRouting: '',
            contextVariables: [],
          },
          agentVersion: {
            developerName: null,
            plannerType: 'standard',
            systemMessages: [],
            modalityParameters: {
              voice: {
                inboundModel: null,
                inboundFillerWordsDetection: null,
                outboundVoice: null,
                outboundModel: null,
                outboundSpeed: null,
                outboundStyleExaggeration: null,
              },
              language: {
                defaultLocale: 'en_US',
                additionalLocales: [],
                allAdditionalLocales: false,
              },
            },
            additionalParameters: false,
            company: '',
            role: '',
            stateVariables: [],
            initialNode: '',
            nodes: [],
            knowledgeDefinitions: null,
          },
        },
        errors: [],
        syntacticMap: { blocks: [] },
        dslVersion: '0.0.3.rc29',
      });

      const agent = new ScriptAgent({ connection, project: sfProject!, aabName: 'myAgent' });
      // compile() never applies replacements (only publish does)
      const compileResult = await agent.compile();

      expect(compileResult.status).to.equal('success');

      // Verify that the request was called with ORIGINAL content (no replacements)
      const calls = requestStub.getCalls();
      const compileCall = calls.find(
        (call) =>
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
          call.args[0]?.url?.includes('authoring/scripts') as boolean
      );
      expect(compileCall).to.exist;

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const requestBody = JSON.parse(compileCall!.args[0].body as string) as {
        assets: Array<{ content: string }>;
      };
      // Should still have the placeholder, NOT the replacement
      expect(requestBody.assets[0].content).to.include('REPLACE_INSTRUCTIONS');
      expect(requestBody.assets[0].content).to.not.include('You are a helpful assistant.');

      delete process.env.AGENT_INSTRUCTIONS;
    });
  });

  describe('publishAgentJson', () => {
    let sfProject: SfProject;

    beforeEach(async () => {
      sfProject = SfProject.getInstance();
      // @ts-expect-error Not the full package def
      $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app' });
      $$.SANDBOX.stub(sfProject, 'getPackageDirectories').returns([
        { fullPath: 'force-app', path: 'force-app', package: '', versionNumber: '', name: 'force-app' },
      ]);

      // Setup default successful metadata retrieval mock
      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        // @ts-expect-error Not the full response
        response: { success: true },
        getFileResponses: () => [],
      });
      $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);
      $$.SANDBOX.stub(ComponentSetBuilder, 'build').resolves(compSet);

      // Create test directory structure for ScriptAgent
      // ScriptAgent requires an AAB with .agent and .bundle-meta.xml files
      const aabDirectory = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'myAgent');
      await fs.mkdir(aabDirectory, { recursive: true });

      // Create .agent file
      await fs.writeFile(
        join(aabDirectory, 'myAgent.agent'),
        'system:\n  instructions: "You are an AI Agent."\n  developer_name: "myAgent"\n  agent_label: "My Agent"'
      );

      // Create .bundle-meta.xml file
      await fs.writeFile(
        join(aabDirectory, 'myAgent.bundle-meta.xml'),
        '<?xml version="1.0" encoding="UTF-8"?>\n<AiAuthoringBundle xmlns="http://soap.sforce.com/2006/04/metadata">\n    <bundleType>AGENT</bundleType>\n</AiAuthoringBundle>'
      );
    });

    afterEach(async () => {
      await fs.rm(join('force-app'), { recursive: true, force: true });
    });

    it('should throw error when API call fails', async () => {
      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishAgentJson-Error');

      // Mock AgentPublisher constructor to avoid bundle validation
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const validateStub = $$.SANDBOX.stub(ScriptAgentPublisher.prototype as any, 'validateDeveloperName').returns({
        developerName: 'myAgent',
        bundleDir: join('force-app', 'main', 'default', 'aiAuthoringBundles', 'myAgent'),
        bundleMetaPath: join(
          'force-app',
          'main',
          'default',
          'aiAuthoringBundles',
          'myAgent',
          'myAgent.bundle-meta.xml'
        ),
      });

      // No existing bot: singleRecordQuery throws SingleRecordQuery_NoRecords for zero rows,
      // which getPublishedBotId treats as "not yet published" and continues to the publish POST.
      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='myAgent'")
        .rejects(new SfError('No record found', 'SingleRecordQuery_NoRecords'));

      // Mock connection.getConnectionOptions for JWT creation
      $$.SANDBOX.stub(connection, 'getConnectionOptions').returns({
        accessToken: 'test_access_token',
        instanceUrl: connection.instanceUrl,
      });

      // Mock compile endpoint to succeed
      const requestStub = $$.SANDBOX.stub(connection, 'request');
      requestStub.withArgs(sinon.match({ url: sinon.match(/authoring\/scripts/) })).resolves({
        status: 'success',
        compiledArtifact: {
          schemaVersion: '1.0',
          globalConfiguration: {
            developerName: 'myAgent',
            label: 'My Agent',
            description: '',
            enableEnhancedEventLogs: false,
            agentType: 'AgentforceServiceAgent',
            templateName: '',
            defaultAgentUser: '',
            defaultOutboundRouting: '',
            contextVariables: [],
          },
          agentVersion: {
            developerName: null,
            plannerType: 'standard',
            systemMessages: [],
            modalityParameters: {
              voice: {
                inboundModel: null,
                inboundFillerWordsDetection: null,
                outboundVoice: null,
                outboundModel: null,
                outboundSpeed: null,
                outboundStyleExaggeration: null,
              },
              language: {
                defaultLocale: 'en_US',
                additionalLocales: [],
                allAdditionalLocales: false,
              },
            },
            additionalParameters: false,
            company: '',
            role: '',
            stateVariables: [],
            initialNode: '',
            nodes: [],
            knowledgeDefinitions: null,
          },
        },
        errors: [],
        syntacticMap: { blocks: [] },
        dslVersion: '0.0.3.rc29',
      });
      // Bootstrap endpoint for compile - return valid JWT format token
      requestStub.withArgs(sinon.match({ url: `${connection.instanceUrl}/agentforce/bootstrap/nameduser` })).resolves({
        // eslint-disable-next-line camelcase
        access_token:
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiaXNzIjoidGVzdCJ9.4Adcj0vVzk6B5R-9X8kBR1R0N0FhT3ZSY0J5Z1Z4Y2c',
      });
      // Publish endpoint should return error response
      requestStub.withArgs(sinon.match({ url: sinon.match(/ai-agent\/v1\.1\/authoring\/agents/) })).resolves({
        isSuccess: false,
        botDeveloperName: null,
        errorMessage: 'Failed to publish agent',
      });

      // Mock project for string replacements (no replacements configured)
      $$.SANDBOX.stub(sfProject, 'getSfProjectJson').returns({
        get: () => undefined,
      } as never);
      $$.SANDBOX.stub(sfProject, 'getPath').returns(process.cwd());

      // Create a minimal AgentJson for the test
      const testAgentJson = {
        schemaVersion: '1.0',
        globalConfiguration: {
          developerName: 'myAgent',
          label: 'My Agent',
          description: 'A test agent',
          agentType: 'AgentforceServiceAgent',
          enableEnhancedEventLogs: false,
          templateName: '',
          defaultAgentUser: '',
          defaultOutboundRouting: '',
          contextVariables: [],
        },
        agentVersion: {
          developerName: 'myAgent',
          plannerType: 'Atlas__ConcurrentMultiAgentOrchestration',
          systemMessages: [],
          modalityParameters: {
            voice: {
              inboundModel: null,
              inboundFillerWordsDetection: null,
              outboundVoice: null,
              outboundModel: null,
              outboundSpeed: null,
              outboundStyleExaggeration: null,
            },
            language: {
              defaultLocale: 'en_US',
              additionalLocales: [],
              allAdditionalLocales: false,
            },
          },
          additionalParameters: false,
          company: '',
          role: '',
          stateVariables: [],
          initialNode: '',
          nodes: [],
          knowledgeDefinitions: null,
        },
      };

      try {
        const agent = await Agent.init({
          connection,
          project: sfProject,
          aabName: 'myAgent',
        });

        // Set agentJson directly to avoid needing to compile
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
        (agent as any).agentJson = testAgentJson;

        await agent.publish();
        expect.fail('Expected error was not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(SfError);
        expect((err as SfError).name).to.equal('CreateAgentJsonError');
      } finally {
        validateStub.restore();
      }
    });

    // TODO: This test needs to be updated for ConnectionManager - the error handling has changed
    it.skip('adds suspected known issues to error messages', async () => {
      const liveTestErrorMessage =
        "ensure the 'default_agent_user' set, is valid, and has the required permission sets assigned ['AgentforceServiceAgentBase', 'AgentforceServiceAgentUser', 'EinsteinGPTPromptTemplateUser']";

      const internalError = new Error('Something went wrong');
      internalError.stack = 'Error: Something went wrong\n    at Internal Error (https://example.com)';

      // Stub getConnectionOptions to return valid options
      $$.SANDBOX.stub(connection, 'getConnectionOptions').returns({
        accessToken: 'original-token',
        instanceUrl: connection.instanceUrl,
      });

      // Stub request to:
      // 1. Return valid JWT for nameduser endpoint
      // 2. Reject for all other requests with internal error
      const requestStub = $$.SANDBOX.stub(connection, 'request');
      requestStub.withArgs(sinon.match({ url: `${connection.instanceUrl}/agentforce/bootstrap/nameduser` })).resolves({
        // eslint-disable-next-line camelcase
        access_token:
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiaXNzIjoidGVzdCJ9.4Adcj0vVzk6B5R-9X8kBR1R0N0FhT3ZSY0J5Z1Z4Y2c',
      });
      requestStub.rejects(internalError);

      $$.SANDBOX.stub(connection, 'query')
        .withArgs(sinon.match(/SELECT Id FROM USER WHERE username=/))
        .resolves({ done: true, records: [{}], totalSize: 1 });

      const agent = await Agent.init({
        connection,
        project: sfProject,
        aabName: 'myAgent',
      });

      // @ts-expect-error private variable
      agent.agentJson = {
        schemaVersion: '1.0',
        globalConfiguration: {
          developerName: 'myAgent',
          label: 'My Agent',
          agentType: 'AgentforceServiceAgent',
          defaultAgentUser: 'test@example.com',
          description: '',
          enableEnhancedEventLogs: false,
          templateName: '',
          defaultOutboundRouting: '',
          contextVariables: [],
        },
        agentVersion: {
          developerName: 'v1',
          plannerType: '',
          systemMessages: [],
          modalityParameters: {
            voice: {
              inboundModel: null,
              inboundFillerWordsDetection: null,
              outboundVoice: null,
              outboundModel: null,
              outboundSpeed: null,
              outboundStyleExaggeration: null,
            },
            language: {
              defaultLocale: 'en_US',
              additionalLocales: [],
              allAdditionalLocales: false,
            },
          },
          additionalParameters: false,
          company: '',
          role: '',
          stateVariables: [],
          initialNode: '',
          nodes: [],
          knowledgeDefinitions: null,
        },
      };

      try {
        agent.preview.setMockMode('Live Test');
        await agent.preview.start();
        expect.fail('Expected error was not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(SfError);
        expect((err as SfError).message).to.equal(liveTestErrorMessage);
      }
    });
  });

  describe('ScriptAgent.preview.start contextVariables', () => {
    let sfProject: SfProject;
    let requestStub: sinon.SinonStub;
    const previewSessionResponse = {
      sessionId: 'test-session-id',
      _links: {},
      messages: [],
    };
    const minimalAgentJson = {
      schemaVersion: '1.0',
      globalConfiguration: {
        developerName: 'myAgent',
        label: 'My Agent',
        agentType: 'AgentforceServiceAgent',
        defaultAgentUser: 'test@example.com',
        description: '',
        enableEnhancedEventLogs: false,
        templateName: '',
        defaultOutboundRouting: '',
        contextVariables: [],
      },
      agentVersion: {
        developerName: 'v1',
        plannerType: '',
        systemMessages: [],
        modalityParameters: {
          voice: {
            inboundModel: null,
            inboundFillerWordsDetection: null,
            outboundVoice: null,
            outboundModel: null,
            outboundSpeed: null,
            outboundStyleExaggeration: null,
          },
          language: {
            defaultLocale: 'en_US',
            additionalLocales: [],
            allAdditionalLocales: false,
          },
        },
        additionalParameters: false,
        company: '',
        role: '',
        stateVariables: [],
        initialNode: '',
        nodes: [],
        knowledgeDefinitions: null,
      },
    };

    beforeEach(async () => {
      sfProject = SfProject.getInstance();
      // @ts-expect-error Not the full package def
      $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app' });
      $$.SANDBOX.stub(sfProject, 'getPackageDirectories').returns([
        { fullPath: 'force-app', path: 'force-app', package: '', versionNumber: '', name: 'force-app' },
      ]);

      const aabDirectory = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'myAgent');
      await fs.mkdir(aabDirectory, { recursive: true });
      await fs.writeFile(
        join(aabDirectory, 'myAgent.agent'),
        'system:\n  instructions: "You are an AI Agent."\n  developer_name: "myAgent"\n  agent_label: "My Agent"'
      );
      await fs.writeFile(
        join(aabDirectory, 'myAgent.bundle-meta.xml'),
        '<?xml version="1.0" encoding="UTF-8"?>\n<AiAuthoringBundle xmlns="http://soap.sforce.com/2006/04/metadata">\n    <bundleType>AGENT</bundleType>\n    <target>v1</target>\n</AiAuthoringBundle>'
      );

      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();
      $$.SANDBOX.stub(connection, 'getConnectionOptions').returns({
        accessToken: 'test_access_token',
        instanceUrl: connection.instanceUrl,
      });

      $$.SANDBOX.stub(connection, 'query')
        .withArgs(sinon.match(/SELECT Id FROM USER WHERE username/))
        .resolves({ done: true, records: [{ Id: '005xx0000000000xxx' }], totalSize: 1 });

      requestStub = $$.SANDBOX.stub(connection, 'request');
      requestStub.withArgs(sinon.match({ url: `${connection.instanceUrl}/agentforce/bootstrap/nameduser` })).resolves({
        // eslint-disable-next-line camelcase
        access_token:
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiaXNzIjoidGVzdCJ9.4Adcj0vVzk6B5R-9X8kBR1R0N0FhT3ZSY0J5Z1Z4Y2c',
      });
      requestStub
        .withArgs(sinon.match({ url: sinon.match(/v1\.1\/preview\/sessions/) }))
        .resolves(previewSessionResponse);
    });

    afterEach(async () => {
      await fs.rm(join('force-app'), { recursive: true, force: true });
    });

    const getStartRequestBody = (): Record<string, unknown> => {
      const startCall = requestStub
        .getCalls()
        .find((c) => (c.args[0] as { url: string }).url.endsWith('/v1.1/preview/sessions'));
      if (!startCall) throw new Error('preview/sessions request not captured');
      return JSON.parse((startCall.args[0] as { body: string }).body) as Record<string, unknown>;
    };

    it('posts variables: [] when called without options (regression)', async () => {
      const agent = new ScriptAgent({ connection, project: sfProject, aabName: 'myAgent' });
      // @ts-expect-error private property — bypass compile
      agent.agentJson = minimalAgentJson;

      await agent.preview.start();

      expect(getStartRequestBody().variables).to.deep.equal([]);
    });

    it('posts {name, type, value} entries when options provided', async () => {
      const agent = new ScriptAgent({ connection, project: sfProject, aabName: 'myAgent' });
      // @ts-expect-error private property
      agent.agentJson = minimalAgentJson;

      await agent.preview.start({
        contextVariables: [{ name: '$Context.RoutableId', type: 'Text', value: '0MwXX0000000000000' }],
      });

      expect(getStartRequestBody().variables).to.deep.equal([
        { name: '$Context.RoutableId', type: 'Text', value: '0MwXX0000000000000' },
      ]);
    });

    it('preserves $Context. prefix names verbatim', async () => {
      const agent = new ScriptAgent({ connection, project: sfProject, aabName: 'myAgent' });
      // @ts-expect-error private property
      agent.agentJson = minimalAgentJson;

      await agent.preview.start({
        contextVariables: [
          { name: '$Context.RoutableId', type: 'Text', value: 'a' },
          { name: '$Context.Region', type: 'Text', value: 'NZ' },
        ],
      });

      const variables = getStartRequestBody().variables as Array<{ name: string }>;
      expect(variables.map((v) => v.name)).to.deep.equal(['$Context.RoutableId', '$Context.Region']);
    });

    it('preserves bare names (e.g., OpenAgent) verbatim', async () => {
      const agent = new ScriptAgent({ connection, project: sfProject, aabName: 'myAgent' });
      // @ts-expect-error private property
      agent.agentJson = minimalAgentJson;

      await agent.preview.start({
        contextVariables: [{ name: 'OpenAgent', type: 'Text', value: 'general_faq' }],
      });

      const variables = getStartRequestBody().variables as Array<{ name: string }>;
      expect(variables.map((v) => v.name)).to.deep.equal(['OpenAgent']);
    });

    it('accepts single-options call shape: start({contextVariables})', async () => {
      const agent = new ScriptAgent({ connection, project: sfProject, aabName: 'myAgent' });
      // @ts-expect-error private property
      agent.agentJson = minimalAgentJson;

      await agent.preview.start({
        contextVariables: [{ name: 'OpenAgent', type: 'Text', value: 'x' }],
      });

      expect((getStartRequestBody().variables as unknown[]).length).to.equal(1);
    });

    it('accepts positional + options: start("Mock", false, {contextVariables})', async () => {
      const agent = new ScriptAgent({ connection, project: sfProject, aabName: 'myAgent' });
      // @ts-expect-error private property
      agent.agentJson = minimalAgentJson;

      await agent.preview.start('Mock', false, {
        contextVariables: [{ name: '$Context.A', type: 'Text', value: '1' }],
      });

      const body = getStartRequestBody();
      expect(body.enableSimulationMode).to.equal(true);
      expect(body.variables).to.deep.equal([{ name: '$Context.A', type: 'Text', value: '1' }]);
    });

    it('starts preview when globalConfiguration has no defaultAgentUser (regression W-24581878)', async () => {
      const agent = new ScriptAgent({ connection, project: sfProject, aabName: 'myAgent' });
      const globalConfigurationWithoutUser = { ...minimalAgentJson.globalConfiguration };
      // omit defaultAgentUser entirely, mirroring a bundle that doesn't configure one
      delete (globalConfigurationWithoutUser as Partial<typeof globalConfigurationWithoutUser>).defaultAgentUser;
      // @ts-expect-error private property — bypass compile
      agent.agentJson = { ...minimalAgentJson, globalConfiguration: globalConfigurationWithoutUser };

      // Must not throw "Cannot read properties of undefined (reading 'replace')"
      await agent.preview.start();

      // An absent defaultAgentUser is treated as INVALID -> bypassUser=false, with no user lookup
      expect(getStartRequestBody().bypassUser).to.equal(false);
      expect(
        (connection.query as sinon.SinonStub)
          .getCalls()
          .some((c) => (c.args[0] as string).includes('SELECT Id FROM USER WHERE username'))
      ).to.equal(false);
    });
  });

  it('create save agent', async () => {
    process.env.SF_MOCK_DIR = join('test', 'mocks', 'createAgent-Save');
    const sfProject = SfProject.getInstance();

    // @ts-expect-error Not the full package def
    $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app' });
    const mdApiRetrieve = new MetadataApiRetrieve({
      usernameOrConnection: testOrg.getMockUserInfo().Username,
      output: 'nowhere',
    });
    const pollingStub = $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
      // @ts-expect-error Not the full response
      response: { success: true },
      getFileResponses: () => [],
    });
    const compSet = new ComponentSet();
    const retrieveStub = $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);
    const csbStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').resolves(compSet);
    // org supports the new metadata types
    $$.SANDBOX.stub(connection, 'getApiVersion').returns('68.0');
    // Agent.create resolves the numeric version of the just-created agent for the
    // AiAgentDefinitionVersion full name.
    $$.SANDBOX.stub(connection, 'singleRecordQuery').resolves({ VersionNumber: 1 });

    const config: AgentCreateConfig = {
      agentType: 'customer',
      saveAgent: true,
      agentSettings: {
        agentName: 'My First Agent',
      },
      generationInfo: {
        defaultInfo: {
          role: 'answer questions about vacation rentals',
          companyName: 'Coral Cloud Enterprises',
          companyDescription: 'Provide vacation rentals and activities',
        },
      },
      generationSettings: {
        maxNumOfTopics: 10,
      },
    };
    const response = await Agent.create(connection, sfProject, config);
    expect(response).to.have.property('isSuccess', true);
    expect(response).to.have.property('agentId');
    expect(response).to.have.property('agentDefinition');
    expect(csbStub.calledOnce).to.be.true;
    expect(retrieveStub.calledOnce).to.be.true;
    expect(pollingStub.calledOnce).to.be.true;
    expect(config.agentSettings?.agentApiName).to.equal('My_First_Agent');
    // Retrieves the new simplified metadata types and spiders dependencies.
    expect(csbStub.firstCall.args[0]?.metadata?.metadataEntries).to.deep.equal([
      'AiAgentDefinition:My_First_Agent',
      'AiAgentDefinitionVersion:My_First_Agent#1',
    ]);
    expect(retrieveStub.firstCall.args[0]?.rootTypesWithDependencies).to.deep.equal(['AiAgentDefinitionVersion']);
  });

  it('create save agent on org below min API version retrieves the legacy Agent manifest', async () => {
    process.env.SF_MOCK_DIR = join('test', 'mocks', 'createAgent-Save');
    const sfProject = SfProject.getInstance();

    // @ts-expect-error Not the full package def
    $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app' });
    const mdApiRetrieve = new MetadataApiRetrieve({
      usernameOrConnection: testOrg.getMockUserInfo().Username,
      output: 'nowhere',
    });
    $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
      // @ts-expect-error Not the full response
      response: { success: true },
      getFileResponses: () => [],
    });
    const compSet = new ComponentSet();
    const retrieveStub = $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);
    const csbStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').resolves(compSet);
    // org does not support the new metadata types
    $$.SANDBOX.stub(connection, 'getApiVersion').returns('62.0');
    const singleRecordQueryStub = $$.SANDBOX.stub(connection, 'singleRecordQuery').resolves({ VersionNumber: 1 });

    const config: AgentCreateConfig = {
      agentType: 'customer',
      saveAgent: true,
      agentSettings: {
        agentName: 'My First Agent',
      },
      generationInfo: {
        defaultInfo: {
          role: 'answer questions about vacation rentals',
          companyName: 'Coral Cloud Enterprises',
          companyDescription: 'Provide vacation rentals and activities',
        },
      },
      generationSettings: {
        maxNumOfTopics: 10,
      },
    };
    const response = await Agent.create(connection, sfProject, config);
    expect(response).to.have.property('isSuccess', true);
    expect(csbStub.calledOnce).to.be.true;
    expect(retrieveStub.calledOnce).to.be.true;
    // Legacy path: single Agent manifest entry, no version query, no dependency spidering.
    expect(csbStub.firstCall.args[0]?.metadata?.metadataEntries).to.deep.equal(['Agent:My_First_Agent']);
    expect(retrieveStub.firstCall.args[0]?.rootTypesWithDependencies).to.be.undefined;
    expect(singleRecordQueryStub.called).to.be.false;
  });

  it('create preview agent', async () => {
    process.env.SF_MOCK_DIR = join('test', 'mocks', 'createAgent-Preview');
    const sfProject = SfProject.getInstance();
    const config: AgentCreateConfig = {
      agentType: 'customer',
      saveAgent: false,
      generationInfo: {
        defaultInfo: {
          role: 'answer questions about vacation rentals',
          companyName: 'Coral Cloud Enterprises',
          companyDescription: 'Provide vacation rentals and activities',
        },
      },
      generationSettings: {
        maxNumOfTopics: 10,
      },
    };
    const response = await Agent.create(connection, sfProject, config);
    expect(response).to.have.property('isSuccess', true);
    expect(response).to.not.have.property('agentId');
    expect(response).to.have.property('agentDefinition');
  });

  describe('createAuthoringBundle', () => {
    let sfProject: SfProject;
    let testOutputDir: string;

    beforeEach(async () => {
      sfProject = SfProject.getInstance();
      // @ts-expect-error Not the full package def
      $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app', fullPath: 'force-app' });
      testOutputDir = join('test-output', 'createAuthoringBundle');
    });

    afterEach(async () => {
      // Clean up test files
      await fs.rm(join('force-app', 'main', 'default', 'aiAuthoringBundles'), { recursive: true, force: true });
      await fs.rm(testOutputDir, { recursive: true, force: true });
    });

    it('should create bundle files with default values when agentSpec is not provided', async () => {
      const bundleApiName = 'TestBundle_Default';
      await ScriptAgent.createAuthoringBundle({
        project: sfProject,
        bundleApiName,
      });

      const defaultOutputDir = join('force-app', 'main', 'default', 'aiAuthoringBundles', bundleApiName);
      const agentPath = join(defaultOutputDir, `${bundleApiName}.agent`);
      const metaXmlPath = join(defaultOutputDir, `${bundleApiName}.bundle-meta.xml`);

      // Verify files exist
      const agentContent = await fs.readFile(agentPath, 'utf-8');
      const metaXmlContent = await fs.readFile(metaXmlPath, 'utf-8');

      // Verify .agent file content
      expect(agentContent).to.include('system:');
      expect(agentContent).to.include('instructions: "You are an AI Agent."');
      expect(agentContent).to.include('developer_name: "TestBundle_Default"');
      expect(agentContent).to.include('agent_label: "New Agent"');
      expect(agentContent).to.include('subagent escalation:');
      expect(agentContent).to.include('subagent off_topic:');
      expect(agentContent).to.include('subagent ambiguous_question:');

      // Verify .bundle-meta.xml file content
      expect(metaXmlContent).to.include('<?xml version="1.0" encoding="UTF-8"?>');
      expect(metaXmlContent).to.include('<AiAuthoringBundle xmlns="http://soap.sforce.com/2006/04/metadata">');
      expect(metaXmlContent).to.include('<bundleType>AGENT</bundleType>');
      expect(metaXmlContent).to.include('</AiAuthoringBundle>');
    });

    it('should create bundle files with agentSpec when provided', async () => {
      const bundleApiName = 'TestBundle_WithSpec';
      const agentSpec: ExtendedAgentJobSpec = {
        agentType: 'customer',
        role: 'answer questions about vacation rentals',
        companyName: 'Coral Cloud Enterprises',
        companyDescription: 'Provide vacation rentals and activities',
        developerName: 'Vacation_Rental_Agent',
        name: 'Vacation Rental Agent',
        topics: [
          {
            name: 'Guest Experience Enhancement',
            description: 'Enhance the guest experience with personalized recommendations',
          },
          {
            name: 'Booking Management',
            description: 'Help users manage their bookings and reservations',
          },
        ] as unknown as DraftAgentTopics,
      };
      await ScriptAgent.createAuthoringBundle({
        project: sfProject,
        bundleApiName,
        agentSpec,
      });

      const defaultOutputDir = join('force-app', 'main', 'default', 'aiAuthoringBundles', bundleApiName);
      const agentPath = join(defaultOutputDir, `${bundleApiName}.agent`);
      const metaXmlPath = join(defaultOutputDir, `${bundleApiName}.bundle-meta.xml`);

      // Verify files exist
      const agentContent = await fs.readFile(agentPath, 'utf-8');
      const metaXmlContent = await fs.readFile(metaXmlPath, 'utf-8');

      // Verify .agent file content includes agentSpec data
      expect(agentContent).to.include('developer_name: "Vacation_Rental_Agent"');
      expect(agentContent).to.include('subagent guest_experience_enhancement:');
      expect(agentContent).to.include('label: "Guest Experience Enhancement"');
      expect(agentContent).to.include('description: "Enhance the guest experience with personalized recommendations"');
      expect(agentContent).to.include('subagent booking_management:');
      expect(agentContent).to.include('label: "Booking Management"');
      expect(agentContent).to.include('description: "Help users manage their bookings and reservations"');
      expect(agentContent).to.include(
        'go_to_guest_experience_enhancement: @utils.transition to @subagent.guest_experience_enhancement'
      );
      expect(agentContent).to.include('go_to_booking_management: @utils.transition to @subagent.booking_management');

      // Verify .bundle-meta.xml file content
      expect(metaXmlContent).to.include('<?xml version="1.0" encoding="UTF-8"?>');
      expect(metaXmlContent).to.include('<AiAuthoringBundle xmlns="http://soap.sforce.com/2006/04/metadata">');
      expect(metaXmlContent).to.include('<bundleType>AGENT</bundleType>');
      expect(metaXmlContent).to.include('</AiAuthoringBundle>');
    });

    it('should create bundle files in custom outputDir when provided', async () => {
      const bundleApiName = 'TestBundle_CustomDir';
      await ScriptAgent.createAuthoringBundle({
        project: sfProject,
        bundleApiName,
        outputDir: testOutputDir,
      });

      const agentPath = join(testOutputDir, 'aiAuthoringBundles', bundleApiName, `${bundleApiName}.agent`);
      const metaXmlPath = join(testOutputDir, 'aiAuthoringBundles', bundleApiName, `${bundleApiName}.bundle-meta.xml`);

      // Verify files exist in custom directory
      const agentContent = await fs.readFile(agentPath, 'utf-8');
      const metaXmlContent = await fs.readFile(metaXmlPath, 'utf-8');

      expect(agentContent).to.include('system:');
      expect(agentContent).to.include('instructions: "You are an AI Agent."');
      expect(metaXmlContent).to.include('<bundleType>AGENT</bundleType>');
    });

    it('should create bundle files with agentSpec and custom outputDir', async () => {
      const bundleApiName = 'TestBundle_SpecAndCustomDir';
      const agentSpec: ExtendedAgentJobSpec = {
        agentType: 'internal',
        role: 'help employees with internal processes',
        companyName: 'Test Company',
        companyDescription: 'A test company',
        developerName: 'Internal_Helper_Agent',
        name: 'Internal Helper Agent',
        topics: [
          {
            name: 'HR Questions',
            description: 'Answer questions about HR policies',
          },
        ] as unknown as DraftAgentTopics,
      };
      await ScriptAgent.createAuthoringBundle({
        project: sfProject,
        bundleApiName,
        outputDir: testOutputDir,
        agentSpec,
      });

      const agentPath = join(testOutputDir, 'aiAuthoringBundles', bundleApiName, `${bundleApiName}.agent`);
      const metaXmlPath = join(testOutputDir, 'aiAuthoringBundles', bundleApiName, `${bundleApiName}.bundle-meta.xml`);

      // Verify files exist in custom directory
      const agentContent = await fs.readFile(agentPath, 'utf-8');
      const metaXmlContent = await fs.readFile(metaXmlPath, 'utf-8');

      // Verify .agent file content includes agentSpec data
      expect(agentContent).to.include('developer_name: "Internal_Helper_Agent"');
      expect(agentContent).to.include('subagent hr_questions:');
      expect(agentContent).to.include('label: "HR Questions"');
      expect(agentContent).to.include('description: "Answer questions about HR policies"');

      // Verify .bundle-meta.xml file content
      expect(metaXmlContent).to.include('<bundleType>AGENT</bundleType>');
    });

    it('should handle empty topics array in agentSpec', async () => {
      const bundleApiName = 'TestBundle_EmptyTopics';
      const agentSpec: ExtendedAgentJobSpec = {
        agentType: 'customer',
        role: 'test role',
        companyName: 'Test Company',
        companyDescription: 'Test description',
        developerName: 'Test_Agent',
        name: 'Test Agent',
        topics: [] as unknown as DraftAgentTopics,
      };

      await ScriptAgent.createAuthoringBundle({
        project: sfProject,
        bundleApiName,
        agentSpec,
      });

      const defaultOutputDir = join('force-app', 'main', 'default', 'aiAuthoringBundles', bundleApiName);
      const agentPath = join(defaultOutputDir, `${bundleApiName}.agent`);
      const agentContent = await fs.readFile(agentPath, 'utf-8');

      // Verify .agent file content
      expect(agentContent).to.include('developer_name: "Test_Agent"');
      // Should not include any subagent transitions in the agent_router
      expect(agentContent).to.include('start_agent agent_router:');
      // Should still include default subagents (escalation, off_topic, ambiguous_question)
      expect(agentContent).to.include('subagent escalation:');
      expect(agentContent).to.include('subagent off_topic:');
      expect(agentContent).to.include('subagent ambiguous_question:');
    });
  });

  describe('listPreviewable', () => {
    let sfProject: SfProject;
    let connectionQueryStub: sinon.SinonStub;

    const previewableAgentsSoql =
      "SELECT Id, DeveloperName, MasterLabel FROM BotDefinition WHERE Id IN (SELECT BotDefinitionId FROM BotVersion WHERE Status = 'active')";

    beforeEach(async () => {
      sfProject = SfProject.getInstance();
      // @ts-expect-error Not the full package def
      $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app', fullPath: 'force-app' });
      $$.SANDBOX.stub(sfProject, 'getPackageDirectories').returns([
        { fullPath: 'force-app', path: 'force-app', package: '', versionNumber: '', name: 'force-app' },
      ]);

      // Stub connection.query (used by listPreviewable for the new SOQL)
      connectionQueryStub = $$.SANDBOX.stub(connection, 'query');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should only include agents with active bot versions', async () => {
      // SOQL filters to active-only; mock returns only those agents
      connectionQueryStub.withArgs(previewableAgentsSoql).resolves({
        records: [
          { Id: 'bot1', DeveloperName: 'ActiveAgent', MasterLabel: 'Active Agent' },
          { Id: 'bot3', DeveloperName: 'MixedStatusAgent', MasterLabel: 'Mixed Status Agent' },
        ],
      });

      const result = await Agent.listPreviewable(connection, sfProject);

      expect(result).to.be.an('array');
      expect(result.length).to.equal(2);

      const activeAgent = result.find((a) => a.developerName === 'ActiveAgent');
      expect(activeAgent).to.exist;
      expect(activeAgent?.source).to.equal(AgentSource.PUBLISHED);
      expect(activeAgent?.id).to.equal('bot1');
      expect(activeAgent?.name).to.equal('Active Agent');

      const mixedAgent = result.find((a) => a.developerName === 'MixedStatusAgent');
      expect(mixedAgent).to.exist;
      expect(mixedAgent?.source).to.equal(AgentSource.PUBLISHED);
      expect(mixedAgent?.id).to.equal('bot3');
    });

    it('should handle query returning no org agents', async () => {
      connectionQueryStub.withArgs(previewableAgentsSoql).resolves({
        records: [],
      });

      const result = await Agent.listPreviewable(connection, sfProject);

      expect(result).to.be.an('array');
      expect(result.length).to.equal(0);
    });

    it('should include both org agents and local .agent file agents', async () => {
      const localBundleDir = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'MyLocalAgent');
      const localAgentFile = join(localBundleDir, 'MyLocalAgent.agent');

      try {
        await fs.mkdir(localBundleDir, { recursive: true });
        await fs.writeFile(
          localAgentFile,
          'system:\n  instructions: "You are an AI Agent."\nconfig:\n  developer_name: "MyLocalAgent"\n'
        );

        connectionQueryStub.withArgs(previewableAgentsSoql).resolves({
          records: [{ Id: 'bot1', DeveloperName: 'OrgAgent', MasterLabel: 'Org Agent' }],
        });

        const result = await Agent.listPreviewable(connection, sfProject);

        expect(result).to.be.an('array');
        expect(result.length).to.equal(2);

        const orgAgent = result.find((a) => a.source === AgentSource.PUBLISHED);
        expect(orgAgent).to.exist;
        expect(orgAgent?.developerName).to.equal('OrgAgent');
        expect(orgAgent?.name).to.equal('Org Agent');
        expect(orgAgent?.id).to.equal('bot1');
        expect(orgAgent?.source).to.equal(AgentSource.PUBLISHED);

        const localAgent = result.find((a) => a.source === AgentSource.SCRIPT);
        expect(localAgent).to.exist;
        expect(localAgent?.name).to.equal('MyLocalAgent');
        expect(localAgent?.aabName).to.equal('MyLocalAgent');
        expect(localAgent?.source).to.equal(AgentSource.SCRIPT);
        expect(localAgent?.developerName).to.be.undefined;
        expect(localAgent?.id).to.be.undefined;
      } finally {
        await fs.rm(join('force-app', 'main', 'default', 'aiAuthoringBundles'), {
          recursive: true,
          force: true,
        });
      }
    });

    it('should include AiAuthoringBundle in a defined package outside conventional path (pattern aiAuthoringBundles/<name>/<name>.agent)', async () => {
      const projectRoot = process.cwd();
      $$.SANDBOX.stub(sfProject, 'getPath').returns(projectRoot);
      // Override stub from beforeEach: simulate sfdx-project.json with a second package
      (sfProject.getPackageDirectories as sinon.SinonStub).returns([
        { fullPath: 'force-app', path: 'force-app', package: '', versionNumber: '', name: 'force-app' },
        {
          fullPath: 'packages/custom-pkg',
          path: 'packages/custom-pkg',
          package: '',
          versionNumber: '',
          name: 'custom-pkg',
        },
      ]);

      // Must match pattern aiAuthoringBundles/<name>/<name>.agent (different package than force-app)
      const unconventionalDir = join(
        projectRoot,
        'packages',
        'custom-pkg',
        'aiAuthoringBundles',
        'UnconventionalAgent'
      );
      const unconventionalAgentFile = join(unconventionalDir, 'UnconventionalAgent.agent');

      try {
        await fs.mkdir(unconventionalDir, { recursive: true });
        await fs.writeFile(
          unconventionalAgentFile,
          'system:\n  instructions: "You are an AI Agent."\nconfig:\n  developer_name: "UnconventionalAgent"\n'
        );

        connectionQueryStub.withArgs(previewableAgentsSoql).resolves({ records: [] });

        const result = await Agent.listPreviewable(connection, sfProject);

        expect(result).to.be.an('array');
        expect(result.length).to.equal(1);
        const agent = result[0];
        expect(agent.source).to.equal(AgentSource.SCRIPT);
        expect(agent.name).to.equal('UnconventionalAgent');
        expect(agent.aabName).to.equal('UnconventionalAgent');
      } finally {
        await fs.rm(join(projectRoot, 'packages'), { recursive: true, force: true });
      }
    });

    it('should not include .agent files that do not match aiAuthoringBundles/<name>/<name>.agent', async () => {
      const projectRoot = process.cwd();
      $$.SANDBOX.stub(sfProject, 'getPath').returns(projectRoot);
      (sfProject.getPackageDirectories as sinon.SinonStub).returns([
        { fullPath: 'force-app', path: 'force-app', package: '', versionNumber: '', name: 'force-app' },
      ]);

      const outsidePatternDir = join(projectRoot, 'force-app', 'scripts', 'OtherAgent');
      const outsidePatternFile = join(outsidePatternDir, 'OtherAgent.agent');

      try {
        await fs.mkdir(outsidePatternDir, { recursive: true });
        await fs.writeFile(
          outsidePatternFile,
          'system:\n  instructions: "You are an AI Agent."\nconfig:\n  developer_name: "OtherAgent"\n'
        );

        connectionQueryStub.withArgs(previewableAgentsSoql).resolves({ records: [] });

        const result = await Agent.listPreviewable(connection, sfProject);

        expect(result).to.be.an('array');
        expect(result.length).to.equal(0);
        expect(result.find((a) => a.name === 'OtherAgent')).to.be.undefined;
      } finally {
        await fs.rm(join(projectRoot, 'force-app', 'scripts'), { recursive: true, force: true });
      }
    });
  });
});
