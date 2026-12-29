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

import { join, resolve } from 'node:path';
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { expect } from 'chai';
import type sinon from 'sinon';
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { Connection, Lifecycle, SfError, SfProject } from '@salesforce/core';
import { ComponentSetBuilder, ComponentSet, MetadataApiRetrieve } from '@salesforce/source-deploy-retrieve';
import { type AgentJson } from '../src';
import * as utils from '../src/utils';
import { ScriptAgentPublisher } from '../src/agents/scriptAgentPublisher';
import { MaybeMock } from '../src/maybe-mock';
import { ConnectionManager, setManagerForTesting } from '../src/connectionManager';
import { CtxLogger } from '../src/ctxLogger';
import { testAgentJson } from './testData';
import { SITE_VALUES, expectOnlyLiteral } from './soqlLiterals';

describe('AgentPublisher', () => {
  const $$ = new TestContext();
  let testOrg: MockTestOrgData;
  let connection: Connection;
  let connectionManager: ConnectionManager;
  let sfProject: SfProject;
  let agentJson: AgentJson;

  async function createTestBundleStructure(developerName = 'test_agent'): Promise<void> {
    const bundlePath = join('force-app', 'main', 'default', 'aiAuthoringBundles', developerName);
    const bundleFilePath = join(bundlePath, `${developerName}.bundle-meta.xml`);
    await mkdir(bundlePath, { recursive: true });
    await writeFile(
      bundleFilePath,
      '<?xml version="1.0" encoding="UTF-8"?>\n<AiAuthoringBundle xmlns="http://soap.sforce.com/2006/04/metadata">\n</AiAuthoringBundle>'
    );
  }

  function createMockConnectionManager(conn: Connection): ConnectionManager {
    // Cast to unknown first to avoid type errors with private properties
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

  function createValidateDeveloperNameStub(
    developerName = 'test_agent',
    bundleDir = 'test-bundle-dir',
    bundleMetaPath = 'test-meta-path'
  ) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return $$.SANDBOX.stub(ScriptAgentPublisher.prototype as any, 'validateDeveloperName').returns({
      developerName,
      bundleDir,
      bundleMetaPath,
    });
  }

  beforeEach(async () => {
    $$.inProject(true);
    testOrg = new MockTestOrgData();
    process.env.SF_MOCK_DIR = join('test', 'mocks');
    connection = await testOrg.getConnection();
    connection.instanceUrl = 'https://api.salesforce.com';
    // restore the connection sandbox so that it doesn't override the builtin mocking (MaybeMock)
    $$.SANDBOXES.CONNECTION.restore();

    // Create mock ConnectionManager and seed the per-Connection cache so production
    // code paths that call managerFor(connection) get the mock instead of doing a real
    // JWT bootstrap.
    connectionManager = createMockConnectionManager(connection);
    setManagerForTesting(connection, connectionManager);

    sfProject = SfProject.getInstance();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
    $$.SANDBOX.stub(sfProject, 'getDefaultPackage').returns({ path: 'force-app' } as any);

    // Use test agent JSON from testData
    agentJson = testAgentJson;
  });

  afterEach(async () => {
    delete process.env.SF_MOCK_DIR;
    // Clean up any test files
    try {
      await rm(join('force-app'), { recursive: true, force: true });
    } catch {
      // Ignore if directory doesn't exist
    }
  });

  describe('constructor', () => {
    it('should validate developer name and bundle directory during construction', async () => {
      await createTestBundleStructure();

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);
      expect(publisher['developerName']).to.equal('test_agent');
      expect(publisher['bundleMetaPath']).to.include('test_agent.bundle-meta.xml');
    });

    it('should throw error when authoring bundle directory does not exist', () => {
      const agentJsonNoBundle = {
        ...agentJson,
        globalConfiguration: {
          ...agentJson.globalConfiguration,
          developerName: 'nonexistent_agent',
        },
      };

      expect(() => new ScriptAgentPublisher(connection, sfProject, agentJsonNoBundle, false)).to.throw(SfError);
    });
  });

  describe('publishAgentJson', () => {
    let publisher: ScriptAgentPublisher;

    beforeEach(async () => {
      await createTestBundleStructure();
    });

    // Stubs shared by the publish tests: no existing bot, mocked JWT/refresh, mocked retrieve and deploy.
    function stubPublishDependencies(skipRetrieve: boolean): {
      stubbed: ScriptAgentPublisher;
      retrieveStub: sinon.SinonStub;
      deployStub: sinon.SinonStub;
    } {
      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishNewAgent-Success');
      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
        .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'))
        .withArgs("SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'")
        .resolves({ DeveloperName: 'v1', VersionNumber: 1 });
      $$.SANDBOX.stub(utils, 'useNamedUserJwt').resolves(connection);
      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();
      const stubbed = new ScriptAgentPublisher(connection, sfProject, agentJson, skipRetrieve);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retrieveStub = $$.SANDBOX.stub(stubbed as any, 'retrieveAgentMetadata').resolves();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const deployStub = $$.SANDBOX.stub(stubbed as any, 'deployAuthoringBundle').resolves();
      return { stubbed, retrieveStub, deployStub };
    }

    it('should publish new agent when there is no bot in the org for the given developer name', async () => {
      const { stubbed, retrieveStub: retrieveAgentMetadataStub, deployStub: deployAuthoringBundleStub } =
        stubPublishDependencies(false);

      const result = await stubbed.publishAgentJson();

      expect(result).to.have.property('developerName', 'test_agent');
      expect(retrieveAgentMetadataStub.calledOnce).to.be.true;
      expect(deployAuthoringBundleStub.calledOnce).to.be.true;
    });

    describe('model_config warning', () => {
      const bundleDir = join('force-app', 'main', 'default', 'aiAuthoringBundles', 'test_agent');
      const agentPath = join(bundleDir, 'test_agent.agent');

      let deployStub: sinon.SinonStub;

      async function publishWithScript(script: string | undefined): Promise<sinon.SinonStub> {
        if (script !== undefined) await writeFile(agentPath, script);
        const warningStub = $$.SANDBOX.stub(Lifecycle.getInstance(), 'emitWarning').resolves();
        const deps = stubPublishDependencies(false);
        deployStub = deps.deployStub;
        await deps.stubbed.publishAgentJson();
        return warningStub;
      }

      it('warns, and still publishes, when the script has no model_config', async () => {
        const warningStub = await publishWithScript('system:\n    instructions: "hi"\n');
        expect(warningStub.calledOnce).to.be.true;
        expect(warningStub.firstCall.args[0]).to.include('test_agent.agent').and.include('model_config');
        expect(deployStub.calledOnce).to.be.true;
      });

      it('does not warn when the script has a root model_config', async () => {
        const warningStub = await publishWithScript(
          'config:\n    agent_name: "x"\nmodel_config:\n    model: "model://sfdc_ai__DefaultOpenAIGPT41"\n'
        );
        expect(warningStub.called).to.be.false;
      });

      it('warns when model_config only appears indented (the platform reads the root block only)', async () => {
        const warningStub = await publishWithScript('subagent main:\n    model_config:\n        model: "model://x"\n');
        expect(warningStub.calledOnce).to.be.true;
      });

      it('warns when model_config is only commented out', async () => {
        const warningStub = await publishWithScript('# model_config:\n#     model: "model://x"\nsystem:\n    a: 1\n');
        expect(warningStub.calledOnce).to.be.true;
      });

      it('prefers <developerName>.agent over another .agent file in the bundle', async () => {
        await writeFile(join(bundleDir, 'a_other.agent'), 'model_config:\n    model: "model://x"\n');
        const warningStub = await publishWithScript('system:\n    a: 1\n');
        expect(warningStub.calledOnce).to.be.true;
      });

      it('still publishes without warning when the script cannot be read', async () => {
        // a directory named like the script makes readFile fail with EISDIR
        await mkdir(agentPath, { recursive: true });
        const warningStub = await publishWithScript(undefined);
        expect(warningStub.called).to.be.false;
      });

      it('does not warn when a BOM precedes a root model_config on line 1', async () => {
        const warningStub = await publishWithScript('\uFEFFmodel_config:\n    model: "model://x"\n');
        expect(warningStub.called).to.be.false;
      });

      it('skips the check when several .agent files exist and none matches the developer name', async () => {
        await writeFile(join(bundleDir, 'a.agent'), 'system:\n    a: 1\n');
        await writeFile(join(bundleDir, 'b.agent'), 'system:\n    a: 1\n');
        const warningStub = await publishWithScript(undefined);
        expect(warningStub.called).to.be.false;
      });

      it('does not warn or fail when the bundle has no .agent file', async () => {
        const warningStub = await publishWithScript(undefined);
        expect(warningStub.called).to.be.false;
      });
    });

    it('should skip metadata retrieve when skipMetadataRetrieve is true', async () => {
      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishNewAgent-Success');
      // Mock connection.singleRecordQuery to return undefined (no existing bot)
      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
        .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'))
        .withArgs("SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'")
        .resolves({ DeveloperName: 'v1', VersionNumber: 1 });

      publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, true);

      // Mock useNamedUserJwt to return the connection without making HTTP calls
      $$.SANDBOX.stub(utils, 'useNamedUserJwt').resolves(connection);

      // Mock connection.refreshAuth to avoid making HTTP calls during auth refresh
      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();

      // Mock the private methods
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retrieveAgentMetadataStub = $$.SANDBOX.stub(publisher as any, 'retrieveAgentMetadata').rejects(
        new Error('retrieveAgentMetadata should have been skipped')
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').resolves();

      const result = await publisher.publishAgentJson();

      expect(result).to.have.property('developerName', 'test_agent');
      expect(retrieveAgentMetadataStub.notCalled).to.be.true;
    });

    it('should default skipMetadataRetrieve to false when not specified', async () => {
      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishNewAgent-Success');
      // Mock connection.singleRecordQuery to return undefined (no existing bot)
      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
        .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'))
        .withArgs("SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'")
        .resolves({ DeveloperName: 'v1', VersionNumber: 1 });

      // Note: constructor called WITHOUT the 4th arg (defaults to false)
      publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // Mock useNamedUserJwt to return the connection without making HTTP calls
      $$.SANDBOX.stub(utils, 'useNamedUserJwt').resolves(connection);

      // Mock connection.refreshAuth to avoid making HTTP calls during auth refresh
      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();

      // Mock the private methods
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retrieveAgentMetadataStub = $$.SANDBOX.stub(publisher as any, 'retrieveAgentMetadata').resolves();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').resolves();

      const result = await publisher.publishAgentJson();

      expect(result).to.have.property('developerName', 'test_agent');
      expect(retrieveAgentMetadataStub.calledOnce).to.be.true;
    });

    it('should publish new version of an existing agent when there is a bot in the org for the given developer name', async () => {
      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishNewAgentVersion-Success');

      publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // Mock useNamedUserJwt to return the connection without making HTTP calls
      $$.SANDBOX.stub(utils, 'useNamedUserJwt').resolves(connection);

      // Mock connection.refreshAuth to avoid making HTTP calls during auth refresh
      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();

      // Mock connection.singleRecordQuery to return undefined (no existing bot)
      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
        .resolves({ Id: '0Xx000000000001' })
        .withArgs("SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'")
        .resolves({ DeveloperName: 'v2', VersionNumber: 2 });

      // Mock the private methods
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const retrieveAgentMetadataStub = $$.SANDBOX.stub(publisher as any, 'retrieveAgentMetadata').resolves();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const deployAuthoringBundleStub = $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').resolves();

      const result = await publisher.publishAgentJson();

      expect(result).to.have.property('developerName', 'test_agent');
      expect(retrieveAgentMetadataStub.calledOnce).to.be.true;
      expect(deployAuthoringBundleStub.calledOnce).to.be.true;
    });

    describe('when a step fails after the publish committed a BotVersion', () => {
      const botVersionQuery = "SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'";

      beforeEach(() => {
        // Existing agent: the POST to .../0Xx000000000001/versions commits BotVersion 0Bv000000000002.
        process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishNewAgentVersion-Success');
        $$.SANDBOX.stub(utils, 'useNamedUserJwt').resolves(connection);
        $$.SANDBOX.stub(connection, 'refreshAuth').resolves();
      });

      async function expectPublishError(): Promise<SfError> {
        try {
          await publisher.publishAgentJson();
        } catch (error) {
          expect(error).to.be.instanceOf(SfError);
          return error as SfError;
        }
        return expect.fail('Expected error was not thrown');
      }

      it('should keep the original error and add the published version to data and actions', async () => {
        $$.SANDBOX.stub(connection, 'singleRecordQuery')
          .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
          .resolves({ Id: '0Xx000000000001' })
          .withArgs(botVersionQuery)
          .resolves({ DeveloperName: 'v2', VersionNumber: 2 });
        const telemetryStub = $$.SANDBOX.stub(Lifecycle.getInstance(), 'emitTelemetry').resolves();

        publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);
        const retrieveError = new SfError('Unable to retrieve newly created Agent metadata.', 'AgentRetrievalError', [
          'Retrieve the agent metadata using the "project retrieve start" command.',
        ]);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        $$.SANDBOX.stub(publisher as any, 'retrieveAgentMetadata').rejects(retrieveError);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const deployAuthoringBundleStub = $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').resolves();

        const error = await expectPublishError();

        expect(error.name).to.equal('AgentRetrievalError');
        expect(error.message).to.equal('Unable to retrieve newly created Agent metadata.');
        expect(error.data).to.deep.equal({
          publishedAgent: {
            developerName: 'test_agent',
            botId: '0Xx000000000001',
            botVersionId: '0Bv000000000002',
            versionNumber: 2,
            target: 'test_agent.v2',
            failedStep: 'retrieve',
          },
        });
        expect(error.actions).to.have.length(2);
        expect(error.actions?.[0]).to.include('version 2 (BotVersion 0Bv000000000002)');
        expect(error.actions?.[0]).to.include("Don't run the publish command again");
        expect(error.actions?.[0]).to.include('<target>test_agent.v2</target>');
        expect(error.actions?.[1]).to.include('project retrieve start');
        expect(deployAuthoringBundleStub.notCalled).to.be.true;
        expect(telemetryStub.calledOnce).to.be.true;
        expect(telemetryStub.firstCall.args[0]).to.deep.equal({
          eventName: 'agent_publish_post_commit_failed',
          errName: 'AgentRetrievalError',
          failedStep: 'retrieve',
          retrieveSkipped: false,
          botVersionResolved: true,
        });
      });

      it('should report the BotVersion Id without a version number when the BotVersion lookup fails', async () => {
        $$.SANDBOX.stub(connection, 'singleRecordQuery')
          .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
          .resolves({ Id: '0Xx000000000001' })
          .withArgs(botVersionQuery)
          .rejects(new Error('query failed'));
        $$.SANDBOX.stub(Lifecycle.getInstance(), 'emitTelemetry').resolves();

        publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, true);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const deployAuthoringBundleStub = $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').resolves();

        const error = await expectPublishError();

        expect(error.message).to.include('Unable to find BotVersion with id 0Bv000000000002');
        expect(error.data).to.deep.equal({
          publishedAgent: {
            developerName: 'test_agent',
            botId: '0Xx000000000001',
            botVersionId: '0Bv000000000002',
            failedStep: 'botVersionLookup',
          },
        });
        expect(error.actions?.[0]).to.include('as BotVersion 0Bv000000000002 before');
        expect(error.actions?.[0]).to.not.include('<target>');
        expect(deployAuthoringBundleStub.notCalled).to.be.true;
      });

      it('should merge into existing error data when the bundle deploy fails', async () => {
        $$.SANDBOX.stub(connection, 'singleRecordQuery')
          .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
          .resolves({ Id: '0Xx000000000001' })
          .withArgs(botVersionQuery)
          .resolves({ DeveloperName: 'v2', VersionNumber: 2 });
        $$.SANDBOX.stub(Lifecycle.getInstance(), 'emitTelemetry').resolves();

        publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, true);
        const deployError = new SfError('Deployment Failed', 'Deployment Failed');
        deployError.setData({ componentFailures: 1 });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').rejects(deployError);

        const error = await expectPublishError();

        expect(error.name).to.equal('Deployment Failed');
        expect(error.data).to.deep.include({ componentFailures: 1 });
        expect(error.data).to.have.nested.property('publishedAgent.versionNumber', 2);
        expect(error.data).to.have.nested.property('publishedAgent.failedStep', 'bundleDeploy');
        expect(error.actions).to.have.length(1);
        // skipRetrieve is true here, so the action doesn't mention the retrieve step
        expect(error.actions?.[0]).to.include('<target>test_agent.v2</target>');
        expect(error.actions?.[0]).to.not.include('retrieve the agent metadata');
      });

      it('should still throw the annotated error when a telemetry listener fails', async () => {
        $$.SANDBOX.stub(connection, 'singleRecordQuery')
          .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
          .resolves({ Id: '0Xx000000000001' })
          .withArgs(botVersionQuery)
          .resolves({ DeveloperName: 'v2', VersionNumber: 2 });
        $$.SANDBOX.stub(Lifecycle.getInstance(), 'emitTelemetry').rejects(new Error('telemetry sink down'));

        publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, true);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').rejects(
          new SfError('Deployment Failed', 'Deployment Failed')
        );

        const error = await expectPublishError();

        expect(error.name).to.equal('Deployment Failed');
        expect(error.data).to.have.nested.property('publishedAgent.botVersionId', '0Bv000000000002');
        expect(error.actions?.[0]).to.include("Don't run the publish command again");
      });

      it('should not annotate errors when the publish POST itself fails', async () => {
        process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishAgentJson-Error');
        $$.SANDBOX.stub(connection, 'singleRecordQuery')
          .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
          .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'));
        const telemetryStub = $$.SANDBOX.stub(Lifecycle.getInstance(), 'emitTelemetry').resolves();

        publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

        const error = await expectPublishError();

        expect(error.name).to.equal('CreateAgentJsonError');
        expect(error.data).to.not.have.property('publishedAgent');
        expect(telemetryStub.called).to.be.false;
      });

      it('should not annotate errors when the publish POST request rejects', async () => {
        $$.SANDBOX.stub(connection, 'singleRecordQuery')
          .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
          .resolves({ Id: '0Xx000000000001' });
        $$.SANDBOX.stub(MaybeMock.prototype, 'request').rejects(new SfError('Gateway Timeout', 'ServerError'));
        const telemetryStub = $$.SANDBOX.stub(Lifecycle.getInstance(), 'emitTelemetry').resolves();

        publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, true);

        const error = await expectPublishError();

        expect(error.name).to.equal('ServerError');
        expect((error.data as { publishedAgent?: unknown } | undefined)?.publishedAgent).to.be.undefined;
        expect(error.actions ?? []).to.have.length(0);
        expect(telemetryStub.called).to.be.false;
      });
    });

    describe('sourceType', () => {
      type PublishBody = { agentDefinition: AgentJson };
      type PublishCapture = { body: PublishBody; logFields: Record<string, unknown> | undefined };

      // Publishes with the given sourceType and returns the body sent to the publish API
      // and the fields of the 'Resolved publish target' log line.
      async function publishAndCaptureBody(
        existingBotId: string | undefined,
        sourceType?: 'Bot'
      ): Promise<PublishCapture> {
        const debugStub = $$.SANDBOX.stub(CtxLogger.prototype, 'debug');
        const botQuery = $$.SANDBOX.stub(connection, 'singleRecordQuery');
        if (existingBotId) {
          botQuery
            .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
            .resolves({ Id: existingBotId });
        } else {
          botQuery
            .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
            .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'));
        }
        botQuery
          .withArgs("SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'")
          .resolves({ DeveloperName: 'v1', VersionNumber: 1 });
        const requestStub = $$.SANDBOX.stub(MaybeMock.prototype, 'request').resolves({
          botId: '0Xx000000000001',
          botVersionId: '0Bv000000000002',
        });

        publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, true, { sourceType });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').resolves();

        await publisher.publishAgentJson();

        expect(requestStub.calledOnce).to.be.true;
        const logCall = debugStub.getCalls().find((call) => call.args[0] === 'Resolved publish target');
        return { body: requestStub.firstCall.args[2] as PublishBody, logFields: logCall?.args[1] };
      }

      it('should send botSource on the first publish when sourceType is set', async () => {
        const { body, logFields } = await publishAndCaptureBody(undefined, 'Bot');

        expect(body.agentDefinition.globalConfiguration.botSource).to.equal('Bot');
        // The rest of the agent definition is sent unchanged, and the caller's AgentJson isn't mutated.
        expect({ ...body.agentDefinition.globalConfiguration, botSource: undefined }).to.deep.equal({
          ...agentJson.globalConfiguration,
          botSource: undefined,
        });
        expect(agentJson.globalConfiguration).to.not.have.property('botSource');
        expect(logFields).to.deep.equal({
          developerName: 'test_agent',
          firstPublish: true,
          sourceTypeProvided: true,
          botSourceSent: true,
          botSource: 'Bot',
        });
      });

      it('should not send botSource when the agent was already published', async () => {
        const { body, logFields } = await publishAndCaptureBody('0Xx000000000001', 'Bot');

        expect(body.agentDefinition).to.equal(agentJson);
        expect(body.agentDefinition.globalConfiguration).to.not.have.property('botSource');
        expect(logFields).to.deep.equal({
          developerName: 'test_agent',
          firstPublish: false,
          sourceTypeProvided: true,
          botSourceSent: false,
          botSource: undefined,
        });
      });

      it('should not send botSource when sourceType is not set', async () => {
        const { body, logFields } = await publishAndCaptureBody(undefined);

        expect(body.agentDefinition).to.equal(agentJson);
        expect(body.agentDefinition.globalConfiguration).to.not.have.property('botSource');
        expect(logFields).to.deep.equal({
          developerName: 'test_agent',
          firstPublish: true,
          sourceTypeProvided: false,
          botSourceSent: false,
          botSource: undefined,
        });
      });
    });

    it('should handle API errors during publishing', async () => {
      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishAgentJson-Error');

      publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // Mock useNamedUserJwt to return the connection without making HTTP calls
      $$.SANDBOX.stub(utils, 'useNamedUserJwt').resolves(connection);

      // Mock connection.refreshAuth to avoid making HTTP calls during auth refresh
      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();

      // Agent not yet published, so the flow reaches the publish POST (which the error mock fails).
      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
        .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'));

      try {
        await publisher.publishAgentJson();
        expect.fail('Expected error was not thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('CreateAgentJsonError');
      }
    });

    it('should not mutate the caller-supplied connection during publish', async () => {
      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishNewAgent-Success');
      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
        .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'))
        .withArgs("SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'")
        .resolves({ DeveloperName: 'v1', VersionNumber: 1 });

      const originalAccessToken = connection.accessToken;
      const refreshStub = $$.SANDBOX.stub(connection, 'refreshAuth').resolves();

      publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      $$.SANDBOX.stub(publisher as any, 'retrieveAgentMetadata').resolves();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      $$.SANDBOX.stub(publisher as any, 'deployAuthoringBundle').resolves();

      await publisher.publishAgentJson();

      // The caller's connection should be untouched: no refresh, no token swap.
      expect(refreshStub.called).to.be.false;
      expect(connection.accessToken).to.equal(originalAccessToken);
    });

    it('should publish and deploy the real test_agent directory the search resolved', async () => {
      await createTestBundleStructure('test_agent'); // real on-disk bundle dir

      // Drive the publisher with a name that ends in the _<N> version convention.
      const localAgentJson: AgentJson = {
        ...agentJson,
        globalConfiguration: {
          ...agentJson.globalConfiguration,
          developerName: 'test_agent',
        },
      };

      process.env.SF_MOCK_DIR = join('test', 'mocks', 'publishNewAgent-Success');

      $$.SANDBOX.stub(connection, 'singleRecordQuery')
        .withArgs("SELECT Id FROM BotDefinition WHERE DeveloperName='test_agent'")
        .throws(new SfError('No record found', 'SingleRecordQuery_NoRecords'))
        .withArgs("SELECT DeveloperName, VersionNumber FROM BotVersion WHERE Id='0Bv000000000002'")
        .resolves({ DeveloperName: 'developerNameDummy', VersionNumber: 1 });

      // skipMetadataRetrieve=true so retrieveAgentMetadata is bypassed (no need to stub it).
      publisher = new ScriptAgentPublisher(connection, sfProject, localAgentJson, true);

      $$.SANDBOX.stub(utils, 'useNamedUserJwt').resolves(connection);
      $$.SANDBOX.stub(connection, 'refreshAuth').resolves();

      // Let the REAL deployAuthoringBundle run; stub only the org boundary it calls.
      const pollStatusStub = $$.SANDBOX.stub().resolves({ response: { success: true } });
      const deployStub = $$.SANDBOX.stub().resolves({ pollStatus: pollStatusStub });
      const fromSourceStub = $$.SANDBOX.stub(ComponentSet, 'fromSource').returns({ deploy: deployStub } as never);

      const result = await publisher.publishAgentJson();

      // The real findAuthoringBundle resolved test_agent, and publish deployed THAT dir.
      expect(fromSourceStub.calledOnce).to.be.true;

      expect(fromSourceStub.firstCall.args[0]).to.equal(
        resolve(join('force-app', 'main', 'default', 'aiAuthoringBundles', 'test_agent'))
      );

      expect(result).to.have.property('developerName', 'test_agent');
    });

  });

  describe('getPublishedBotId', () => {
    it('should return bot ID when agent exists', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub();

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      const expectedBotId = '0Xx1234567890ABC';
      $$.SANDBOX.stub(connection, 'singleRecordQuery').resolves({ Id: expectedBotId });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const getPublishedBotId = (publisher as any).getPublishedBotId.bind(publisher);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      const result = await getPublishedBotId('test_agent');

      expect(result).to.equal(expectedBotId);
      validateStub.restore();
    });

    it('should return undefined when agent does not exist', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub();

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // singleRecordQuery throws a SingleRecordQuery_NoRecords SfError when the SOQL matches
      // zero rows, which is exactly the "agent not yet published" case.
      $$.SANDBOX.stub(connection, 'singleRecordQuery').throws(
        new SfError('No record found', 'SingleRecordQuery_NoRecords')
      );

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const getPublishedBotId = (publisher as any).getPublishedBotId.bind(publisher);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      const result = await getPublishedBotId('nonexistent_agent');

      expect(result).to.be.undefined;
      validateStub.restore();
    });

    it('should rethrow when the lookup itself fails (not a genuine not-found)', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub();

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // A non-NoRecords error (auth/network/multiple-matches) means we cannot tell whether the
      // agent exists. Collapsing this into "not published" risks publishing a duplicate first
      // version, so the lookup failure must surface rather than be swallowed.
      $$.SANDBOX.stub(connection, 'singleRecordQuery').throws(new Error('connection reset'));

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const getPublishedBotId = (publisher as any).getPublishedBotId.bind(publisher);

      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await getPublishedBotId('some_agent');
        expect.fail('Expected getPublishedBotId to throw on a lookup failure');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).message).to.include('connection reset');
      } finally {
        validateStub.restore();
      }
    });

    it('escapes single quotes in the developerName so it cannot break out of the SOQL literal (SEC-1)', async () => {
      const validateStub = createValidateDeveloperNameStub();
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      const queryStub = $$.SANDBOX.stub(connection, 'singleRecordQuery').resolves({ Id: '0Xx000' });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const getPublishedBotId = (publisher as any).getPublishedBotId.bind(publisher);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      await getPublishedBotId("x' OR Id != null LIMIT 1--");

      // The injected quote must be backslash-escaped so it stays inside the string literal.
      const soql = queryStub.firstCall.args[0];
      expect(soql).to.equal("SELECT Id FROM BotDefinition WHERE DeveloperName='x\\' OR Id != null LIMIT 1--'");
      validateStub.restore();
    });

    for (const value of SITE_VALUES) {
      it(`keeps ${JSON.stringify(value)} inside the developerName string literal`, async () => {
        const validateStub = createValidateDeveloperNameStub();
        const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);
        const queryStub = $$.SANDBOX.stub(connection, 'singleRecordQuery').resolves({ Id: '0Xx000' });

        // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
        const getPublishedBotId = (publisher as any).getPublishedBotId.bind(publisher);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await getPublishedBotId(value);

        expectOnlyLiteral(queryStub.firstCall.args[0], value);
        validateStub.restore();
      });
    }
  });

  describe('getBotVersion', () => {
    it('should return version developer name and numeric version', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub();

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      $$.SANDBOX.stub(connection, 'singleRecordQuery').resolves({ DeveloperName: 'v1', VersionNumber: 1 });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const getBotVersion = (publisher as any).getBotVersion.bind(publisher);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      const result = await getBotVersion('0Bv1234567890ABC');

      expect(result).to.deep.equal({ developerName: 'v1', versionNumber: 1 });
      validateStub.restore();
    });

    it('should throw error when version does not exist', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub();

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      $$.SANDBOX.stub(connection, 'singleRecordQuery').throws(new Error('No records found'));

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const getBotVersion = (publisher as any).getBotVersion.bind(publisher);

      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await getBotVersion('invalid_version_id');
        expect.fail('Expected error was not thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('FindBotVersionError');
      }

      validateStub.restore();
    });

    for (const value of SITE_VALUES) {
      it(`keeps ${JSON.stringify(value)} inside the bot version id string literal`, async () => {
        const validateStub = createValidateDeveloperNameStub();
        const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);
        const queryStub = $$.SANDBOX.stub(connection, 'singleRecordQuery').resolves({
          DeveloperName: 'v1',
          VersionNumber: 1,
        });

        // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
        const getBotVersion = (publisher as any).getBotVersion.bind(publisher);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await getBotVersion(value);

        expectOnlyLiteral(queryStub.firstCall.args[0], value);
        validateStub.restore();
      });
    }
  });

  describe('deployAuthoringBundle', () => {
    it('should handle missing bundle directory', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub(
        'test_agent',
        '/nonexistent/path',
        '/nonexistent/path/test_agent.bundle-meta.xml'
      );

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const deployAuthoringBundle = (publisher as any).deployAuthoringBundle.bind(publisher);

      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await deployAuthoringBundle('test_bot_version_id');
        expect.fail('Expected error was not thrown');
      } catch (error) {
        // Expect either SfError or filesystem error
        expect(error).to.be.instanceOf(Error);
      }

      validateStub.restore();
    });

    it('should deploy the Authoring Bundle by generatting a ComponentSet with correct parameters and deploying it', async () => {
      await createTestBundleStructure('test_agent');
      const developerName = 'test_agent';
      const bundleDir = join('force-app', 'main', 'default', 'aiAuthoringBundles', developerName);
      const bundleMetaPath = join(bundleDir, `${developerName}.bundle-meta.xml`);

      const validateStub = createValidateDeveloperNameStub(developerName, bundleDir, bundleMetaPath);
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // The standard connection is already set up in connectionManager via createMockConnectionManager

      // Mock ComponentSet.fromSource(...).deploy(...).pollStatus()
      const pollStatusStub = $$.SANDBOX.stub().resolves({ response: { success: true } });
      const deployStub = $$.SANDBOX.stub().callsFake(async () => {
        // The meta.xml must contain the computed target when deploy is invoked
        const contentDuringDeploy = await readFile(bundleMetaPath, 'utf-8');
        expect(contentDuringDeploy).to.include(`<target>${developerName}.v1</target>`);

        return { pollStatus: pollStatusStub } as unknown;
      });
      const fromSourceStub = $$.SANDBOX.stub(ComponentSet, 'fromSource').returns({ deploy: deployStub } as never);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const deployAuthoringBundle = (publisher as any).deployAuthoringBundle.bind(publisher);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      await deployAuthoringBundle('v1');

      // Verify ComponentSet generation + deploy invocation
      expect(fromSourceStub.calledOnce).to.be.true;
      expect(fromSourceStub.firstCall.args[0]).to.equal(bundleDir);
      expect(deployStub.calledOnce).to.be.true;
      expect(deployStub.firstCall.args[0]).to.deep.equal({ usernameOrConnection: connection });

      // Ensure the target was removed from the local file after deploy
      const finalContent = await readFile(bundleMetaPath, 'utf-8');
      expect(finalContent).to.not.include('<target>');

      validateStub.restore();
    });

    it('should remove the target from the local file even when the deploy poll throws', async () => {
      await createTestBundleStructure('test_agent');
      const developerName = 'test_agent';
      const bundleDir = join('force-app', 'main', 'default', 'aiAuthoringBundles', developerName);
      const bundleMetaPath = join(bundleDir, `${developerName}.bundle-meta.xml`);

      const validateStub = createValidateDeveloperNameStub(developerName, bundleDir, bundleMetaPath);
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // e.g. a poll timeout, or a scopedPostDeploy listener throwing on a failed deploy
      const pollStatusStub = $$.SANDBOX.stub().rejects(new SfError('Deployment Failed', 'Deployment Failed'));
      const deployStub = $$.SANDBOX.stub().resolves({ pollStatus: pollStatusStub });
      $$.SANDBOX.stub(ComponentSet, 'fromSource').returns({ deploy: deployStub } as never);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const deployAuthoringBundle = (publisher as any).deployAuthoringBundle.bind(publisher);
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await deployAuthoringBundle('v1');
        expect.fail('Expected error was not thrown');
      } catch (error) {
        expect((error as SfError).name).to.equal('Deployment Failed');
      }

      const finalContent = await readFile(bundleMetaPath, 'utf-8');
      expect(finalContent).to.not.include('<target>');

      validateStub.restore();
    });
  });

  describe('retrieveAgentMetadata', () => {
    it('should retrieve agent metadata successfully', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub();

      // Setup successful metadata retrieval mock
      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        response: {
          success: true,
        },
        getFileResponses: () => [],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);
      const buildStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').resolves(compSet);

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const retrieveAgentMetadata = (publisher as any).retrieveAgentMetadata.bind(publisher);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      await retrieveAgentMetadata({ developerName: 'v1', versionNumber: 1 });

      // Verify that ComponentSetBuilder.build was called
      expect(buildStub.calledOnce).to.be.true;

      validateStub.restore();
    });

    it('should throw error when retrieval fails', async () => {
      // Create minimal publisher instance by mocking validateDeveloperName
      const validateStub = createValidateDeveloperNameStub();

      // Setup failed metadata retrieval mock
      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        response: {
          success: false,
          messages: ['Retrieval failed'],
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);
      $$.SANDBOX.stub(ComponentSetBuilder, 'build').resolves(compSet);

      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const retrieveAgentMetadata = (publisher as any).retrieveAgentMetadata.bind(publisher);

      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await retrieveAgentMetadata({ developerName: 'v1', versionNumber: 1 });
        expect.fail('Expected error was not thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('AgentRetrievalError');
      }

      validateStub.restore();
    });

    it('should build the AiAgentDefinition / AiAgentDefinitionVersion manifest and spider dependencies', async () => {
      const validateStub = createValidateDeveloperNameStub();
      // org supports the new metadata types
      $$.SANDBOX.stub(connection, 'getApiVersion').returns('68.0');
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // Setup successful metadata retrieval mock
      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        // @ts-expect-error only stubbed response
        response: {
          success: true,
        },
        getFileResponses: () => [],
      });

      let capturedRetrieveOptions: Parameters<ComponentSet['retrieve']>[0] | undefined;
      $$.SANDBOX.stub(compSet, 'retrieve').callsFake((options) => {
        capturedRetrieveOptions = options;
        return Promise.resolve(mdApiRetrieve);
      });

      let capturedMetadataEntries: string[] = [];
      const buildStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').callsFake(async (options) => {
        if (options?.metadata?.metadataEntries) {
          capturedMetadataEntries = options.metadata.metadataEntries;
        }
        return compSet;
      });

      // @ts-expect-error private method
      const retrieveAgentMetadata = publisher.retrieveAgentMetadata.bind(publisher);
      await retrieveAgentMetadata({ developerName: 'v1', versionNumber: 1 });

      // Verify that ComponentSetBuilder.build was called
      expect(buildStub.calledOnce).to.be.true;

      // Verify the manifest is exactly the two new metadata types
      expect(capturedMetadataEntries).to.deep.equal([
        'AiAgentDefinition:test_agent',
        'AiAgentDefinitionVersion:test_agent#1',
      ]);

      // Verify no legacy Bot / Agent / GenAi* entries are present
      expect(capturedMetadataEntries.some((entry) => /^(Bot|Agent|GenAiPlugin|GenAiFunction):/.test(entry))).to.be
        .false;

      // Verify dependencies are spidered via rootTypesWithDependencies
      expect(capturedRetrieveOptions?.rootTypesWithDependencies).to.deep.equal(['AiAgentDefinitionVersion']);

      validateStub.restore();
    });

    it('should build the legacy Bot / GenAi / Agent manifest on orgs below the min API version', async () => {
      // org does not support the new metadata types
      $$.SANDBOX.stub(connection, 'getApiVersion').returns('62.0');

      // agent JSON with a node + tools to exercise the GenAiPlugin / GenAiFunction assembly
      const agentJsonWithNodes: AgentJson = {
        ...agentJson,
        agentVersion: {
          ...agentJson.agentVersion,
          nodes: [
            {
              type: 'reasoning',
              reasoningType: 'standard',
              description: 'Test node 1',
              beforeReasoning: '',
              instructions: '',
              focusPrompt: '',
              tools: [
                {
                  type: 'action',
                  target: '__state_update_action__',
                  boundInputs: null,
                  llmInputs: null,
                  enabled: null,
                  stateUpdates: null,
                  name: 'Function1',
                  description: 'Test function 1',
                  inputParameters: null,
                  forced: null,
                },
              ],
              preToolCall: null,
              postToolCall: null,
              afterReasoning: null,
              developerName: 'Node1',
              label: 'Node 1',
              onInit: null,
              transitions: null,
              onExit: null,
              actionDefinitions: [],
            },
          ],
        },
      };

      const validateStub = createValidateDeveloperNameStub();
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJsonWithNodes, false);

      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        // @ts-expect-error only stubbed response
        response: {
          success: true,
        },
        getFileResponses: () => [],
      });

      let capturedRetrieveOptions: Parameters<ComponentSet['retrieve']>[0] | undefined;
      $$.SANDBOX.stub(compSet, 'retrieve').callsFake((options) => {
        capturedRetrieveOptions = options;
        return Promise.resolve(mdApiRetrieve);
      });

      let capturedMetadataEntries: string[] = [];
      const buildStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').callsFake(async (options) => {
        if (options?.metadata?.metadataEntries) {
          capturedMetadataEntries = options.metadata.metadataEntries;
        }
        return compSet;
      });

      // @ts-expect-error private method
      const retrieveAgentMetadata = publisher.retrieveAgentMetadata.bind(publisher);
      await retrieveAgentMetadata({ developerName: 'v1', versionNumber: 1 });

      expect(buildStub.calledOnce).to.be.true;

      // Legacy manifest: Bot + spidered GenAi* + Agent (developerName-based version suffix)
      expect(capturedMetadataEntries).to.deep.equal([
        'Bot:test_agent',
        'GenAiPlugin:Node1',
        'GenAiFunction:Function1',
        'Agent:test_agent_v1',
      ]);

      // No new metadata types and no dependency spidering on the legacy path
      expect(capturedMetadataEntries.some((entry) => entry.startsWith('AiAgentDefinition'))).to.be.false;
      expect(capturedRetrieveOptions?.rootTypesWithDependencies).to.be.undefined;

      validateStub.restore();
    });

    it('should not include GenAiFunction entries when nodes have no tools', async () => {
      // Legacy path only: the GenAiPlugin / GenAiFunction assembly runs solely on orgs below the min API version.
      $$.SANDBOX.stub(connection, 'getApiVersion').returns('62.0');

      // Create agent JSON with nodes that have no tools
      const agentJsonWithNodesNoTools: AgentJson = {
        ...agentJson,
        agentVersion: {
          ...agentJson.agentVersion,
          nodes: [
            {
              type: 'reasoning',
              reasoningType: 'standard',
              description: 'Test node without tools',
              beforeReasoning: '',
              instructions: '',
              focusPrompt: '',
              tools: [],
              preToolCall: null,
              postToolCall: null,
              afterReasoning: null,
              developerName: 'NodeWithoutTools',
              label: 'Node Without Tools',
              onInit: null,
              transitions: null,
              onExit: null,
              actionDefinitions: [],
            },
          ],
        },
      };

      const validateStub = createValidateDeveloperNameStub();
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJsonWithNodesNoTools, false);

      // Setup successful metadata retrieval mock
      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        // @ts-expect-error only stubbed response
        response: {
          success: true,
        },
        getFileResponses: () => [],
      });
      $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);

      let capturedMetadataEntries: string[] = [];
      const buildStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').callsFake(async (options) => {
        if (options?.metadata?.metadataEntries) {
          capturedMetadataEntries = options.metadata.metadataEntries;
        }
        return compSet;
      });

      // @ts-expect-error private method
      const retrieveAgentMetadata = publisher.retrieveAgentMetadata.bind(publisher);
      await retrieveAgentMetadata({ developerName: 'v1', versionNumber: 1 });

      // Verify that ComponentSetBuilder.build was called
      expect(buildStub.calledOnce).to.be.true;

      // Verify that GenAiPlugin entry is included (node exists)
      expect(capturedMetadataEntries).to.include('GenAiPlugin:NodeWithoutTools');

      // Verify that NO GenAiFunction entries are included (no tools)
      const genAiFunctionEntries = capturedMetadataEntries.filter((entry) => entry.startsWith('GenAiFunction:'));
      expect(genAiFunctionEntries).to.be.empty;

      // Verify that Bot and Agent entries are still included
      expect(capturedMetadataEntries).to.include('Bot:test_agent');
      expect(capturedMetadataEntries).to.include('Agent:test_agent_v1');

      validateStub.restore();
    });

    it('should not crash when a node has no tools property (e.g. a related_agent delegation node)', async () => {
      // Legacy path only: the tools assembly (and its `?? []` guard) runs solely on orgs below the min API version.
      $$.SANDBOX.stub(connection, 'getApiVersion').returns('62.0');

      // Regression test for the crash reported against `sf agent publish authoring-bundle`:
      // `related_agent` nodes (compiled from AgentScript `connected_subagent` blocks, which
      // have no `actions:` section) omit the `tools` array entirely. The old code did
      // `n.tools.map(...)` unconditionally and threw
      // `TypeError: Cannot read properties of undefined (reading 'map')`.
      // Note this differs from the `tools: []` case above: here the property is absent, not empty.
      const relatedAgentNode = {
        type: 'related_agent',
        reasoningType: 'standard',
        description: 'Delegate to a connected subagent',
        beforeReasoning: '',
        instructions: '',
        focusPrompt: '',
        // tools intentionally omitted — this is what caused the crash
        preToolCall: null,
        postToolCall: null,
        afterReasoning: null,
        developerName: 'RelatedAgentNode',
        label: 'Related Agent Node',
        onInit: null,
        transitions: null,
        onExit: null,
        actionDefinitions: [],
      };
      const agentJsonWithRelatedAgentNode: AgentJson = {
        ...agentJson,
        agentVersion: {
          ...agentJson.agentVersion,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          nodes: [relatedAgentNode as any],
        },
      };

      const validateStub = createValidateDeveloperNameStub();
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJsonWithRelatedAgentNode, false);

      // Setup successful metadata retrieval mock
      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        // @ts-expect-error only stubbed response
        response: {
          success: true,
        },
        getFileResponses: () => [],
      });
      $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);

      let capturedMetadataEntries: string[] = [];
      const buildStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').callsFake(async (options) => {
        if (options?.metadata?.metadataEntries) {
          capturedMetadataEntries = options.metadata.metadataEntries;
        }
        return compSet;
      });

      // @ts-expect-error private method
      const retrieveAgentMetadata = publisher.retrieveAgentMetadata.bind(publisher);
      // Should NOT throw despite the node lacking a `tools` property.
      await retrieveAgentMetadata({ developerName: 'v1', versionNumber: 1 });

      expect(buildStub.calledOnce).to.be.true;

      // The GenAiPlugin entry is still emitted for the node...
      expect(capturedMetadataEntries).to.include('GenAiPlugin:RelatedAgentNode');

      // ...but no GenAiFunction entries, since the node has no tools.
      const genAiFunctionEntries = capturedMetadataEntries.filter((entry) => entry.startsWith('GenAiFunction:'));
      expect(genAiFunctionEntries).to.be.empty;

      // Bot and Agent entries are still included.
      expect(capturedMetadataEntries).to.include('Bot:test_agent');
      expect(capturedMetadataEntries).to.include('Agent:test_agent_v1');

      validateStub.restore();
    });

    it('should not include GenAiPlugin and GenAiFunction entries when nodes array is empty', async () => {
      // Legacy path only: the GenAiPlugin / GenAiFunction assembly runs solely on orgs below the min API version.
      $$.SANDBOX.stub(connection, 'getApiVersion').returns('62.0');

      // Use the default agentJson which has empty nodes array
      const validateStub = createValidateDeveloperNameStub();
      const publisher = new ScriptAgentPublisher(connection, sfProject, agentJson, false);

      // Setup successful metadata retrieval mock
      const compSet = new ComponentSet();
      const mdApiRetrieve = new MetadataApiRetrieve({
        usernameOrConnection: testOrg.getMockUserInfo().Username,
        output: 'nowhere',
      });
      $$.SANDBOX.stub(mdApiRetrieve, 'pollStatus').resolves({
        // @ts-expect-error only stubbed response
        response: {
          success: true,
        },
        getFileResponses: () => [],
      });
      $$.SANDBOX.stub(compSet, 'retrieve').resolves(mdApiRetrieve);

      let capturedMetadataEntries: string[] = [];
      const buildStub = $$.SANDBOX.stub(ComponentSetBuilder, 'build').callsFake(async (options) => {
        if (options?.metadata?.metadataEntries) {
          capturedMetadataEntries = options.metadata.metadataEntries;
        }
        return compSet;
      });

      // @ts-expect-error private method
      const retrieveAgentMetadata = publisher.retrieveAgentMetadata.bind(publisher);
      await retrieveAgentMetadata({ developerName: 'v1', versionNumber: 1 });

      // Verify that ComponentSetBuilder.build was called
      expect(buildStub.calledOnce).to.be.true;

      // Verify that NO GenAiPlugin entries are included
      const genAiPluginEntries = capturedMetadataEntries.filter((entry) => entry.startsWith('GenAiPlugin:'));
      expect(genAiPluginEntries).to.be.empty;

      // Verify that NO GenAiFunction entries are included
      const genAiFunctionEntries = capturedMetadataEntries.filter((entry) => entry.startsWith('GenAiFunction:'));
      expect(genAiFunctionEntries).to.be.empty;

      // Verify that Bot and Agent entries are still included
      expect(capturedMetadataEntries).to.include('Bot:test_agent');
      expect(capturedMetadataEntries).to.include('Agent:test_agent_v1');

      validateStub.restore();
    });
  });
});
