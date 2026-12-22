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
import sinon from 'sinon';
import { expect } from 'chai';
import { parse, stringify } from 'yaml';
import { Lifecycle } from '@salesforce/core';
import {
  diffCltSpecWithSavedSuite,
  savedSuiteToCltSpec,
  validateCltSpec,
  type CltTestSpec,
  type ConversationTestCasesResponse,
} from '../src';

const saved = (): ConversationTestCasesResponse => ({
  testSuiteId: '1wbRZ0000000001',
  testCases: [
    {
      testCaseId: '0bHRZ0000000001',
      conversationGoal: 'Cancel my last order.',
      successCriteria: 'The agent cancels the order.',
      expectedActions: '["Cancel_Order"]',
      contextVariables: [{ variableName: 'ChannelType', variableValue: 'Web' }],
      connections: { surfaceConfig: { surfaceType: 'Messaging' } },
    },
    { testCaseId: '0bHRZ0000000002', conversationGoal: 'Where is my order?' },
  ],
  scorers: [
    { name: 'task_resolution', scorerType: 'OOTB' },
    { name: 'acceptance_criteria', scorerType: 'OOTB' },
    { name: 'action_sequence_match', scorerType: 'OOTB' },
  ],
});

describe('cltSuite', () => {
  let warnSpy: sinon.SinonSpy;

  beforeEach(() => {
    warnSpy = sinon.spy(Lifecycle.getInstance(), 'emitWarning');
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('savedSuiteToCltSpec', () => {
    it('converts a saved suite to a spec that validates for a saved suite', () => {
      const spec = savedSuiteToCltSpec(saved(), { subjectName: 'Order_Agent' });
      expect(spec).to.deep.equal({
        name: '1wbRZ0000000001',
        testScope: 'CONVERSATION_LEVEL',
        subjectType: 'AGENT',
        subjectName: 'Order_Agent',
        testCases: [
          {
            id: '0bHRZ0000000001',
            conversationGoal: 'Cancel my last order.',
            contextVariables: [{ name: 'ChannelType', value: 'Web' }],
            connections: { surfaceType: 'Messaging' },
            scorers: [
              { name: 'task_resolution' },
              { name: 'acceptance_criteria', expected: 'The agent cancels the order.' },
              { name: 'action_sequence_match', expected: '["Cancel_Order"]' },
            ],
          },
          { id: '0bHRZ0000000002', conversationGoal: 'Where is my order?', scorers: [{ name: 'task_resolution' }] },
        ],
      });
      expect(() => validateCltSpec(spec, { target: 'saved' })).to.not.throw();
      expect(warnSpy.called).to.be.false;
    });

    it('uses the name option and omits the agent when it is unknown', () => {
      const spec = savedSuiteToCltSpec(saved(), { name: 'Orders' });
      expect(spec.name).to.equal('Orders');
      expect(spec).to.not.have.property('subjectName');
      expect(() => validateCltSpec(spec, { target: 'saved', agentOptional: true })).to.not.throw();
    });

    it('skips custom scorers and scorers whose expected value the API does not return, with one warning', () => {
      const suite = saved();
      suite.scorers = [
        { name: 'task_resolution', scorerType: 'OOTB' },
        { name: 'Tone_Check', scorerType: 'Custom', status: 'Draft' },
        { name: 'agent_handoff_match', scorerType: 'OOTB' },
      ];
      const spec = savedSuiteToCltSpec(suite);
      expect(spec.testCases[0].scorers).to.deep.equal([{ name: 'task_resolution' }]);
      expect(warnSpy.calledOnce).to.be.true;
      expect(warnSpy.firstCall.args[0]).to.include('Tone_Check, agent_handoff_match');
    });

    it('infers scorers from expected values when the org does not return scorers', () => {
      const suite = saved();
      delete suite.scorers;
      const spec = savedSuiteToCltSpec(suite);
      expect(spec.testCases.map((tc) => tc.scorers?.map((s) => s.name))).to.deep.equal([
        ['task_resolution', 'acceptance_criteria', 'action_sequence_match'],
        ['task_resolution'],
      ]);
    });

    it('warns that an expected response format is left out', () => {
      const suite = saved();
      suite.testCases[1].expectedResponseFormat = 'A bulleted list.';
      const spec = savedSuiteToCltSpec(suite);
      expect(spec.testCases[1]).to.not.have.property('expectedResponseFormat');
      expect(warnSpy.firstCall.args[0]).to.include('expected response format');
    });

    it('round-trips through YAML without changes', () => {
      const spec = parse(stringify(savedSuiteToCltSpec(saved()))) as CltTestSpec;
      validateCltSpec(spec, { target: 'saved', agentOptional: true });
      expect(diffCltSpecWithSavedSuite(spec, saved())).to.deep.equal({
        changes: [],
        ignoredScorers: [],
        unknownIds: [],
        duplicateIds: [],
      });
    });
  });

  describe('diffCltSpecWithSavedSuite', () => {
    const retrieved = (): CltTestSpec => savedSuiteToCltSpec(saved());

    it('updates only the fields that differ', () => {
      const spec = retrieved();
      spec.testCases[0].scorers = [
        { name: 'task_resolution' },
        { name: 'acceptance_criteria', expected: 'The agent cancels the order.' },
        { name: 'action_sequence_match', expected: '["Cancel_Order","Send_Email"]' },
      ];
      spec.testCases[1].conversationGoal = 'Where is my latest order?';
      const diff = diffCltSpecWithSavedSuite(spec, saved());
      expect(diff.changes).to.deep.equal([
        {
          change: {
            changeType: 'UPDATE',
            testCaseId: '0bHRZ0000000001',
            testCase: { expectedActions: '["Cancel_Order","Send_Email"]' },
          },
          testCaseNumber: 1,
          conversationGoal: 'Cancel my last order.',
          fields: ['scorers.action_sequence_match'],
        },
        {
          change: {
            changeType: 'UPDATE',
            testCaseId: '0bHRZ0000000002',
            testCase: { conversationGoal: 'Where is my latest order?' },
          },
          testCaseNumber: 2,
          conversationGoal: 'Where is my latest order?',
          fields: ['conversationGoal'],
        },
      ]);
    });

    it('compares and sends list expected values in the saved form', () => {
      const spec = retrieved();
      spec.testCases[0].scorers = [
        { name: 'task_resolution' },
        { name: 'acceptance_criteria', expected: 'The agent cancels the order.' },
        { name: 'action_sequence_match', expected: 'Cancel_Order' },
      ];
      // A bare name matches the saved list.
      expect(diffCltSpecWithSavedSuite(spec, saved()).changes).to.deep.equal([]);

      spec.testCases[0].scorers[2].expected = "['Cancel_Order', 'Send_Email']";
      const [{ change }] = diffCltSpecWithSavedSuite(spec, saved()).changes;
      expect(change).to.deep.include({ testCase: { expectedActions: '["Cancel_Order","Send_Email"]' } });
    });

    it('compares saved values as raw text, so a literal entity is not a change', () => {
      const suite = saved();
      suite.testCases[0].successCriteria = 'Show &amp; in the reply.';
      suite.testCases[0].expectedActions = '["Fix_&amp;_Send"]';
      const spec = savedSuiteToCltSpec(suite);
      expect(diffCltSpecWithSavedSuite(spec, suite).changes).to.deep.equal([]);
    });

    it('clears an expected value and a context variable that the spec removes', () => {
      const spec = retrieved();
      spec.testCases[0].scorers = [{ name: 'task_resolution' }];
      delete spec.testCases[0].contextVariables;
      const [{ change, fields }] = diffCltSpecWithSavedSuite(spec, saved()).changes;
      expect(fields).to.deep.equal([
        'scorers.acceptance_criteria',
        'scorers.action_sequence_match',
        'contextVariables',
      ]);
      expect(change).to.deep.equal({
        changeType: 'UPDATE',
        testCaseId: '0bHRZ0000000001',
        testCase: {
          successCriteria: '',
          expectedActions: '',
          contextVariables: [{ variableName: 'ChannelType', variableValue: '' }],
        },
      });
    });

    it('matches context variables with or without the $Context. prefix', () => {
      const spec = retrieved();
      spec.testCases[0].contextVariables = [{ name: '$Context.ChannelType', value: 'Web' }];
      expect(diffCltSpecWithSavedSuite(spec, saved()).changes).to.deep.equal([]);
    });

    it('sends connections only when the spec sets a different surface type', () => {
      const spec = retrieved();
      delete spec.testCases[0].connections;
      expect(diffCltSpecWithSavedSuite(spec, saved()).changes).to.deep.equal([]);
      spec.testCases[0].connections = { surfaceType: 'Voice' };
      expect(diffCltSpecWithSavedSuite(spec, saved()).changes[0].change).to.deep.equal({
        changeType: 'UPDATE',
        testCaseId: '0bHRZ0000000001',
        testCase: { connections: { surfaceConfig: { surfaceType: 'Voice' } } },
      });
    });

    it('adds test cases without an id and deletes saved test cases missing from the spec', () => {
      const spec = retrieved();
      spec.testCases = [
        spec.testCases[0],
        {
          conversationGoal: 'Change my shipping address.',
          contextVariables: [{ name: 'ChannelType', value: 'Web' }],
          scorers: [{ name: 'task_resolution' }, { name: 'topic_sequence_match', expected: '["Order_Management"]' }],
        },
      ];
      const { changes } = diffCltSpecWithSavedSuite(spec, saved());
      expect(changes.map((c) => c.change)).to.deep.equal([
        {
          changeType: 'ADD',
          testCase: {
            conversationGoal: 'Change my shipping address.',
            expectedSubagents: '["Order_Management"]',
            contextVariables: [{ variableName: 'ChannelType', variableValue: 'Web' }],
          },
        },
        { changeType: 'DELETE', testCaseId: '0bHRZ0000000002' },
      ]);
      expect(changes[1]).to.include({ conversationGoal: 'Where is my order?' });
      expect(changes[1].testCaseNumber).to.be.undefined;
    });

    it('reports ids that are not in the suite and repeated ids', () => {
      const spec = retrieved();
      spec.testCases.push({ id: '0bHRZ0000000099', conversationGoal: 'Unknown.' });
      spec.testCases.push({ id: ' 0bHRZ0000000001 ', conversationGoal: 'Duplicate.' });
      const diff = diffCltSpecWithSavedSuite(spec, saved());
      expect(diff.unknownIds).to.deep.equal([{ testCaseNumber: 3, id: '0bHRZ0000000099' }]);
      expect(diff.duplicateIds).to.deep.equal([{ testCaseNumber: 4, id: '0bHRZ0000000001' }]);
      expect(diff.changes).to.deep.equal([]);
    });

    it('reports scorer edits it cannot make, without changing the test case', () => {
      const spec = retrieved();
      spec.testCases[0].scorers = [
        { name: 'acceptance_criteria', expected: 'The agent cancels the order.' },
        { name: 'action_sequence_match', expected: '["Cancel_Order"]' },
        { name: 'displayed_actions_assertion' },
      ];
      spec.testCases.push({ conversationGoal: 'Track my refund.', scorers: [{ name: 'task_resolution' }] });
      const diff = diffCltSpecWithSavedSuite(spec, saved());
      expect(diff.ignoredScorers).to.deep.equal([
        { testCaseNumber: 1, name: 'displayed_actions_assertion', reason: 'added' },
        { testCaseNumber: 1, name: 'task_resolution', reason: 'removed' },
      ]);
      expect(diff.changes.map((c) => c.change.changeType)).to.deep.equal(['ADD']);
    });

    it('reports no scorer edits when the org does not return scorers', () => {
      const suite = saved();
      delete suite.scorers;
      const spec = retrieved();
      spec.testCases[1].scorers = [{ name: 'displayed_actions_assertion' }];
      expect(diffCltSpecWithSavedSuite(spec, suite).ignoredScorers).to.deep.equal([]);
    });
  });
});
