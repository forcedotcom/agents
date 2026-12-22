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
import { join } from 'node:path';
import sinon from 'sinon';
import { expect } from 'chai';
import { parse } from 'yaml';
import { Lifecycle, SfError } from '@salesforce/core';
import {
  CLT_MAX_SAVED_TEST_CASES,
  CLT_MAX_TEST_CASES,
  CLT_PERSONAS,
  CLT_MAX_TURNS,
  CltScorerCatalog,
  cltScorersFor,
  cltScorerForResultLabel,
  cltGenerateInput,
  cltSpecToCreateAndRunInput,
  EXPECTED_VALUE_FIELDS,
  cltSpecToEphemeralInput,
  isCltScorerName,
  cltScorerApiName,
  CltPersonaCatalog,
  cltPersonaApiName,
  isCltSpec,
  validateCltSpec,
  type CltGenerateOptions,
  type CltRunTarget,
  type CltSuiteOperation,
  type CltTestSpec,
} from '../src';

const AGENT = { agentId: '0XxSB000000001', agentVersionId: '0XySB000000001' };

const fixture = (): CltTestSpec =>
  parse(readFileSync(join('test', 'fixtures', 'clt-spec-returns.yaml'), 'utf8')) as CltTestSpec;

const minimal = (): CltTestSpec => ({
  name: 'Min',
  testScope: 'CONVERSATION_LEVEL',
  subjectName: 'Returns_Agent',
  testCases: [{ conversationGoal: 'Return an item.' }],
});

/** Builds a spec from `minimal()` plus a hand edit; typed loosely to model bad YAML. */
const edited = (edit: (spec: Record<string, unknown>) => void): CltTestSpec => {
  const spec = minimal() as unknown as Record<string, unknown>;
  edit(spec);
  return spec as unknown as CltTestSpec;
};

const firstCase = (spec: Record<string, unknown>): Record<string, unknown> =>
  (spec.testCases as Array<Record<string, unknown>>)[0];

const expectError = (
  spec: CltTestSpec,
  target: CltRunTarget,
  name: string,
  contains?: string,
  operation?: CltSuiteOperation
): void => {
  try {
    validateCltSpec(spec, { target, operation });
    expect.fail(`expected ${name}`);
  } catch (err) {
    expect((err as SfError).name).to.equal(name);
    if (contains) {
      expect((err as SfError).message).to.include(contains);
    }
  }
};

describe('cltSpec', () => {
  let warnSpy: sinon.SinonSpy;

  beforeEach(() => {
    warnSpy = sinon.spy(Lifecycle.prototype, 'emitWarning');
  });

  afterEach(() => {
    sinon.restore();
  });

  const warnings = (): string[] => warnSpy.getCalls().flatMap((c) => c.args.map(String));

  describe('isCltSpec', () => {
    it('is true only for testScope CONVERSATION_LEVEL', () => {
      expect(isCltSpec(fixture())).to.be.true;
      expect(isCltSpec({ ...minimal(), testScope: 'TURN_LEVEL' })).to.be.false;
      expect(isCltSpec({ name: 'turn-level spec without testScope' })).to.be.false;
      expect(isCltSpec(null)).to.be.false;
      expect(isCltSpec([])).to.be.false;
    });
  });

  describe('scorer catalog', () => {
    it('matches the Testing Center wizard scorers for conversation-level tests', () => {
      expect(Object.keys(CltScorerCatalog)).to.have.members([
        'task_resolution',
        'acceptance_criteria',
        'topic_sequence_match',
        'action_sequence_match',
        'agent_handoff_match',
        'displayed_actions_assertion',
        'agent_improvement_cta',
      ]);
      expect(cltScorersFor('ephemeral')).to.deep.equal([
        'task_resolution',
        'acceptance_criteria',
        'topic_sequence_match',
        'action_sequence_match',
      ]);
      expect(cltScorersFor('saved', 'create')).to.deep.equal([
        'task_resolution',
        'acceptance_criteria',
        'topic_sequence_match',
        'action_sequence_match',
        'agent_handoff_match',
        'displayed_actions_assertion',
        'agent_improvement_cta',
      ]);
      // Handoff is create-only: update and generate can't use it, and neither can a caller that doesn't say.
      for (const operation of ['update', 'generate', undefined] as const) {
        expect(cltScorersFor('saved', operation)).to.not.include('agent_handoff_match');
      }
      expect(CltScorerCatalog.agent_handoff_match.rejectedTargets).to.deep.equal(['ephemeral']);
      expect(CltScorerCatalog.agent_handoff_match.operations).to.deep.equal(['create']);
      expect(CltScorerCatalog.agent_improvement_cta.requiresOneOf).to.deep.equal([
        'task_resolution',
        'acceptance_criteria',
      ]);
      expect(CltScorerCatalog.acceptance_criteria.uiLabel).to.equal('Success Criteria');
      expect(CltScorerCatalog.topic_sequence_match.uiLabel).to.equal('Subagents Assertion');
      expect(isCltScorerName('task_resolution')).to.be.true;
      expect(isCltScorerName('coherence')).to.be.false;
      expect(isCltScorerName('toString')).to.be.false;
    });

    it('uses the API key in a spec and maps the UI name alias to it', () => {
      expect(CltScorerCatalog.acceptance_criteria.aliases).to.deep.equal(['success_criteria']);
      expect(cltScorerApiName('success_criteria')).to.equal('acceptance_criteria');
      expect(cltScorerApiName('subagents_assertion')).to.equal('topic_sequence_match');
      expect(cltScorerApiName('action_assertion')).to.equal('action_sequence_match');
      expect(cltScorerApiName('Success_Criteria')).to.be.undefined;
      expect(cltScorerApiName('acceptance_criteria')).to.equal('acceptance_criteria');
      expect(cltScorerApiName('task_resolution')).to.equal('task_resolution');
      expect(cltScorerApiName('coherence')).to.be.undefined;
    });

    it('maps saved-suite result labels, old and new, to the API key', () => {
      expect(cltScorerForResultLabel('Task Resolution Evaluation')).to.equal('task_resolution');
      expect(cltScorerForResultLabel('Success Criteria Evaluation')).to.equal('acceptance_criteria');
      expect(cltScorerForResultLabel('Acceptance Criteria Evaluation')).to.equal('acceptance_criteria');
      expect(cltScorerForResultLabel('Subagent Evaluation')).to.equal('topic_sequence_match');
      expect(cltScorerForResultLabel('Topic Evaluation')).to.equal('topic_sequence_match');
      expect(cltScorerForResultLabel('Agent Handoff Evaluation')).to.equal('agent_handoff_match');
      expect(cltScorerForResultLabel('Response Format Assertion')).to.equal('displayed_actions_assertion');
      expect(cltScorerForResultLabel('Agent Improvement Suggestions Evaluation')).to.equal('agent_improvement_cta');
      expect(cltScorerForResultLabel('Tone_Check')).to.be.undefined;
    });

    it('uses the Core persona name in a spec and maps the UI name alias to it, in any case', () => {
      expect(CLT_PERSONAS).to.deep.equal(['DEFAULT', 'FRUSTRATED', 'DISTRACTED_DAD', 'ACCENT']);
      expect(CltPersonaCatalog.DISTRACTED_DAD).to.deep.equal({ aliases: ['DISTRACTED'], uiLabel: 'Distracted' });
      expect(cltPersonaApiName('DISTRACTED_DAD')).to.equal('DISTRACTED_DAD');
      expect(cltPersonaApiName(' distracted ')).to.equal('DISTRACTED_DAD');
      expect(cltPersonaApiName('frustrated')).to.equal('FRUSTRATED');
      expect(cltPersonaApiName('ANGRY')).to.be.undefined;
    });
  });

  describe('validateCltSpec: valid specs', () => {
    it('accepts the fixture for both targets', () => {
      expect(() => validateCltSpec(fixture(), { target: 'ephemeral' })).to.not.throw();
      expect(() => validateCltSpec(fixture(), { target: 'saved' })).to.not.throw();
    });

    it('accepts a project (draft agent) instead of subjectName', () => {
      const spec = edited((s) => {
        delete s.subjectName;
        s.project = { projectId: '1bYSB0000001', projectVersionId: '1bZSB0000001' };
      });
      expect(() => validateCltSpec(spec, { target: 'ephemeral' })).to.not.throw();
    });

    it('accepts maxTurns at each target limit', () => {
      expect(() => validateCltSpec({ ...minimal(), maxTurns: 30 }, { target: 'ephemeral' })).to.not.throw();
      expect(() => validateCltSpec({ ...minimal(), maxTurns: 100 }, { target: 'saved' })).to.not.throw();
      expect(CLT_MAX_TURNS).to.deep.equal({ ephemeral: 30, saved: 100 });
      expect(CLT_MAX_TEST_CASES).to.equal(250);
      expect(CLT_MAX_SAVED_TEST_CASES).to.equal(1000);
    });

    it('accepts 1000 test cases in a saved suite, with a warning', () => {
      const spec = edited((s) => (s.testCases = Array.from({ length: 1000 }, () => ({ conversationGoal: 'x' }))));
      expect(() => validateCltSpec(spec, { target: 'saved' })).to.not.throw();
      expect(warnings()).to.have.length(1);
    });

    it('accepts agent_handoff_match with an expected agent when creating a saved suite', () => {
      const spec = edited((s) => (firstCase(s).scorers = [{ name: 'agent_handoff_match', expected: 'pft_checks' }]));
      validateCltSpec(spec, { target: 'saved', operation: 'create' });
      expect(warnSpy.called).to.be.false;
    });

    it('accepts agent_improvement_cta with task_resolution or acceptance_criteria', () => {
      for (const other of [{ name: 'task_resolution' }, { name: 'success_criteria', expected: 'Refunds it.' }]) {
        const spec = edited((s) => (firstCase(s).scorers = [{ name: 'agent_improvement_cta' }, other]));
        expect(() => validateCltSpec(spec, { target: 'saved' })).to.not.throw();
      }
    });

    it('accepts a custom scorer in a saved suite without a warning', () => {
      const spec = edited((s) => (firstCase(s).scorers = [{ name: 'Billing_Tone_Scorer' }]));
      validateCltSpec(spec, { target: 'saved' });
      expect(warnSpy.called).to.be.false;
    });

    it('accepts displayed_actions_assertion when saving', () => {
      const spec = edited((s) => {
        firstCase(s).scorers = [{ name: 'displayed_actions_assertion', expected: '["Card"]' }];
      });
      expect(() => validateCltSpec(spec, { target: 'saved' })).to.not.throw();
    });

    it('accepts an empty scorers list (Core defaults to task_resolution)', () => {
      const spec = edited((s) => {
        firstCase(s).scorers = [];
      });
      expect(() => validateCltSpec(spec, { target: 'ephemeral' })).to.not.throw();
    });

    it('accepts simulation with only enabled set', () => {
      expect(() =>
        validateCltSpec({ ...minimal(), simulation: { enabled: false } }, { target: 'saved' })
      ).to.not.throw();
    });

    it('accepts evaluationMode on a saved suite without a warning', () => {
      validateCltSpec({ ...minimal(), evaluationMode: 'TEXT_VOICE' }, { target: 'saved' });
      expect(warnSpy.called).to.be.false;
    });

    it('accepts a test case id', () => {
      const spec = edited((s) => (firstCase(s).id = '0bHRZ0000000001'));
      expect(() => validateCltSpec(spec, { target: 'saved' })).to.not.throw();
    });

    it('accepts a spec without an agent when agentOptional is set', () => {
      const spec = edited((s) => delete s.subjectName);
      expect(() => validateCltSpec(spec, { target: 'saved', agentOptional: true })).to.not.throw();
    });

    it('still checks the agent identity when agentOptional is set', () => {
      const spec = edited((s) => {
        delete s.subjectName;
        s.subjectVersion = 'v2';
      });
      expect(() => validateCltSpec(spec, { target: 'saved', agentOptional: true })).to.throw(/subjectName/);
    });
  });

  describe('validateCltSpec: warnings', () => {
    // Values Core owns: the spec is accepted with a warning and sent as written, so Core decides.
    type Case = { title: string; spec: () => CltTestSpec; contains: string; target?: CltRunTarget };
    const cases: Case[] = [
      {
        title: 'evaluationMode without saving (ignored)',
        spec: () => edited((s) => (s.evaluationMode = 'TEXT')),
        contains: '`evaluationMode` applies only to saved conversation-level suites.',
      },
      {
        title: 'an unknown persona',
        spec: () => edited((s) => (s.persona = 'ANGRY')),
        contains:
          "`persona` 'ANGRY', which this CLI doesn't know (known: DEFAULT (Default), FRUSTRATED (Frustrated), DISTRACTED_DAD (Distracted), ACCENT (Accent))",
      },
      {
        title: 'an unknown evaluationMode in a saved suite',
        spec: () => edited((s) => (s.evaluationMode = 'VOICE')),
        contains: "`evaluationMode` 'VOICE', which this CLI doesn't know (known: TEXT, TEXT_VOICE)",
        target: 'saved',
      },
      {
        title: 'maxTurns over the limit without saving',
        spec: () => edited((s) => (s.maxTurns = 31)),
        contains:
          '`maxTurns` 31, over the limit of 30 when running without saving. Sending it anyway; if Core rejects it, ' +
          'lower `maxTurns` or save the suite',
      },
      {
        title: 'maxTurns over both limits without saving',
        spec: () => edited((s) => (s.maxTurns = 101)),
        contains: '`maxTurns` 101, over the limit of 30 when running without saving that this CLI knows.',
      },
      {
        title: 'maxTurns over the saved limit',
        spec: () => edited((s) => (s.maxTurns = 101)),
        contains: '`maxTurns` 101, over the limit of 100 in a saved suite that this CLI knows.',
        target: 'saved',
      },
      {
        title: 'more than 250 test cases',
        spec: () =>
          edited((s) => (s.testCases = Array.from({ length: 251 }, () => ({ conversationGoal: 'Return an item.' })))),
        contains: '251 test cases, more than 250. Saving works',
        target: 'saved',
      },
      {
        title: 'more than 250 test cases without saving',
        spec: () =>
          edited((s) => (s.testCases = Array.from({ length: 251 }, () => ({ conversationGoal: 'Return an item.' })))),
        contains: '251 test cases, more than the 250',
      },
      {
        title: 'a saved-only scorer without saving',
        spec: () =>
          edited((s) => (firstCase(s).scorers = [{ name: 'displayed_actions_assertion', expected: '["Card"]' }])),
        contains:
          "scorer 'displayed_actions_assertion' on test case 1 isn't known to work when running without saving; " +
          "it's supported in a saved suite.",
      },
      {
        title: 'a turn-level scorer the wizard does not offer for CLT',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'coherence' }])),
        contains:
          'Known scorers when running without saving: task_resolution (Task Resolution), ' +
          'acceptance_criteria (Success Criteria), topic_sequence_match (Subagents Assertion), ' +
          'action_sequence_match (Action Assertion).',
      },
      {
        title: 'an unknown scorer without saving (lists only scorers known to work without saving)',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'made_up_scorer' }])),
        contains:
          "scorer 'made_up_scorer' on test case 1 isn't one this CLI knows. Sending it anyway; Core validates it. " +
          'Known scorers when running without saving: task_resolution (Task Resolution),',
      },
      {
        title: 'a scorer name with terminal escape sequences (escaped, not echoed)',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'bad\u001b[31mname' }])),
        contains: "'bad\\u001b[31mname'",
      },
    ];

    for (const c of cases) {
      it(`warns about ${c.title}`, () => {
        expect(() => validateCltSpec(c.spec(), { target: c.target ?? 'ephemeral' })).to.not.throw();
        expect(warnings()).to.have.length(1);
        expect(warnings()[0]).to.include(c.contains);
      });
    }

    it('accepts the UI names and Core API names without a warning', () => {
      for (const persona of ['DISTRACTED', 'distracted', 'DISTRACTED_DAD', 'ACCENT']) {
        validateCltSpec(
          edited((s) => (s.persona = persona)),
          { target: 'ephemeral' }
        );
      }
      for (const name of ['success_criteria', 'acceptance_criteria', 'subagents_assertion', 'action_assertion']) {
        validateCltSpec(
          edited((s) => (firstCase(s).scorers = [{ name, expected: 'x' }])),
          { target: 'ephemeral' }
        );
      }
      expect(warnSpy.called).to.be.false;
    });

    it('sends the DISTRACTED alias and the UI scorer aliases by their Core names', () => {
      const spec = edited((s) => {
        s.persona = 'distracted';
        firstCase(s).scorers = [
          { name: 'success_criteria', expected: 'x' },
          { name: 'subagents_assertion', expected: 'y' },
          { name: 'action_assertion', expected: 'z' },
        ];
      });
      validateCltSpec(spec, { target: 'ephemeral' });
      const input = cltSpecToEphemeralInput(spec, AGENT);
      expect(input.persona).to.equal('DISTRACTED_DAD');
      expect(input.testCases[0].scorers).to.deep.equal([
        { name: 'acceptance_criteria', expectedValue: 'x' },
        { name: 'topic_sequence_match', expectedValue: 'y' },
        { name: 'action_sequence_match', expectedValue: 'z' },
      ]);
    });

    it('sends an unknown scorer and persona as written, with expected', () => {
      const spec = edited((s) => {
        s.persona = 'angry';
        firstCase(s).scorers = [{ name: 'new_core_scorer', expected: 'x' }, { name: 'other_scorer' }];
      });
      validateCltSpec(spec, { target: 'ephemeral' });
      const input = cltSpecToEphemeralInput(spec, AGENT);
      expect(input.persona).to.equal('ANGRY');
      expect(input.testCases[0].scorers).to.deep.equal([
        { name: 'new_core_scorer', expectedValue: 'x' },
        { name: 'other_scorer' },
      ]);
    });
  });

  describe('validateCltSpec: rejected specs', () => {
    type Case = {
      title: string;
      spec: () => CltTestSpec;
      error: string;
      contains?: string;
      target?: CltRunTarget;
      operation?: CltSuiteOperation;
    };
    const cases: Case[] = [
      { title: 'non-object spec', spec: () => null as unknown as CltTestSpec, error: 'cltSpecNotObject' },
      {
        title: 'non-string description',
        spec: () => edited((s) => (s.description = 2026)),
        error: 'cltFieldNotString',
        contains: '`description`',
      },
      {
        title: 'non-string subjectVersion',
        spec: () => edited((s) => (s.subjectVersion = 2)),
        error: 'cltFieldNotString',
        contains: '`subjectVersion`',
      },
      {
        title: 'non-string subjectName next to project',
        spec: () =>
          edited((s) => {
            s.subjectName = 123;
            s.project = { projectId: '1bY1', projectVersionId: '1bZ1' };
          }),
        error: 'cltAgentIdentity',
      },
      {
        title: 'wrong testScope',
        spec: () => edited((s) => (s.testScope = 'TURN_LEVEL')),
        error: 'cltWrongTestScope',
        contains: 'TURN_LEVEL',
      },
      {
        title: 'unknown top-level field',
        spec: () => edited((s) => (s.maxturns = 5)),
        error: 'cltUnknownField',
        contains: "'maxturns'",
      },
      { title: 'blank name', spec: () => edited((s) => (s.name = '  ')), error: 'cltMissingName' },
      {
        title: 'PROMPT subjectType',
        spec: () => edited((s) => (s.subjectType = 'PROMPT')),
        error: 'cltUnsupportedSubjectType',
      },
      {
        title: 'neither subjectName nor project',
        spec: () => edited((s) => delete s.subjectName),
        error: 'cltAgentIdentity',
      },
      {
        title: 'blank test case id',
        spec: () => edited((s) => (firstCase(s).id = ' ')),
        error: 'cltInvalidTestCaseId',
      },
      {
        title: 'non-string test case id',
        spec: () => edited((s) => (firstCase(s).id = 42)),
        error: 'cltInvalidTestCaseId',
        contains: '42',
      },
      {
        title: 'both subjectName and project',
        spec: () => edited((s) => (s.project = { projectId: 'a', projectVersionId: 'b' })),
        error: 'cltAgentIdentity',
      },
      {
        title: 'project not an object',
        spec: () =>
          edited((s) => {
            delete s.subjectName;
            s.project = 'abc';
          }),
        error: 'cltInvalidShape',
        contains: "`project` must be a mapping, but it's the text abc.",
      },
      {
        title: 'project missing projectVersionId',
        spec: () =>
          edited((s) => {
            delete s.subjectName;
            s.project = { projectId: 'a' };
          }),
        error: 'cltProjectIncomplete',
      },
      {
        title: 'unknown project field',
        spec: () =>
          edited((s) => {
            delete s.subjectName;
            s.project = { projectId: 'a', projectVersionId: 'b', version: 'c' };
          }),
        error: 'cltUnknownField',
        contains: 'project',
      },
      {
        title: 'subjectVersion with project',
        spec: () =>
          edited((s) => {
            delete s.subjectName;
            s.project = { projectId: 'a', projectVersionId: 'b' };
            s.subjectVersion = 'v1';
          }),
        error: 'cltSubjectVersionWithProject',
      },
      {
        title: 'non-string persona',
        spec: () => edited((s) => (s.persona = 5)),
        error: 'cltFieldNotString',
        contains: '`persona`',
      },
      {
        title: 'non-string evaluationMode',
        spec: () => edited((s) => (s.evaluationMode = 1)),
        error: 'cltFieldNotString',
        contains: '`evaluationMode`',
      },
      { title: 'maxTurns 0', spec: () => edited((s) => (s.maxTurns = 0)), error: 'cltInvalidMaxTurns' },
      { title: 'maxTurns fraction', spec: () => edited((s) => (s.maxTurns = 2.5)), error: 'cltInvalidMaxTurns' },
      {
        title: 'maxTurns as string',
        spec: () => edited((s) => (s.maxTurns = '10')),
        error: 'cltMaxTurnsQuoted',
        contains: 'Remove the quotes',
      },
      {
        title: 'simulation not an object',
        spec: () => edited((s) => (s.simulation = true)),
        error: 'cltInvalidShape',
        contains: '`simulation` must be a mapping',
      },
      {
        title: 'unknown simulation field',
        spec: () => edited((s) => (s.simulation = { enable: true })),
        error: 'cltUnknownField',
      },
      {
        title: 'non-boolean simulation.enabled',
        spec: () => edited((s) => (s.simulation = { enabled: 'yes' })),
        error: 'cltSimulationEnabledNotBoolean',
        contains: '`simulation.enabled` yes',
      },
      {
        title: 'excludedActions not a list',
        spec: () => edited((s) => (s.simulation = { excludedActions: 'Cancel_Order' })),
        error: 'cltInvalidShape',
        contains: '`simulation.excludedActions` must be a list',
      },
      {
        title: 'excludedActions entry not an object',
        spec: () => edited((s) => (s.simulation = { excludedActions: ['Cancel_Order'] })),
        error: 'cltInvalidShape',
        contains: 'excluded action entry 1 in `simulation` must be a mapping',
      },
      {
        title: 'excludedActions entry with empty actions',
        spec: () => edited((s) => (s.simulation = { excludedActions: [{ subagent: 'Orders', actions: [] }] })),
        error: 'cltSimulationMissingActions',
        contains: "entry 1 in `simulation` (subagent 'Orders')",
      },
      {
        title: 'excludedActions entry without a subagent',
        spec: () =>
          edited(
            (s) =>
              (s.simulation = {
                excludedActions: [
                  { subagent: 'Orders', actions: ['A'] },
                  { subagent: ' ', actions: ['B'] },
                ],
              })
          ),
        error: 'cltSimulationMissingSubagent',
        contains: 'entry 2',
      },
      {
        title: 'excludedActions entry with a blank action',
        spec: () => edited((s) => (s.simulation = { excludedActions: [{ subagent: 'Orders', actions: ['A', ''] }] })),
        error: 'cltSimulationInvalidAction',
        contains: 'action 2 in excluded action entry 1',
      },
      {
        title: 'unknown excludedActions field',
        spec: () => edited((s) => (s.simulation = { excludedActions: [{ topic: 'Orders', actions: ['A'] }] })),
        error: 'cltUnknownField',
        contains: "'topic' in excluded action entry 1 in `simulation`",
      },
      {
        title: 'testCases not a list',
        spec: () => edited((s) => (s.testCases = { conversationGoal: 'x' })),
        error: 'cltInvalidShape',
        contains: '`testCases` must be a list',
      },
      { title: 'missing testCases', spec: () => edited((s) => delete s.testCases), error: 'cltMissingTestCases' },
      { title: 'empty testCases', spec: () => edited((s) => (s.testCases = [])), error: 'cltMissingTestCases' },
      {
        title: 'test case not an object',
        spec: () => edited((s) => (s.testCases = ['Return an item.'])),
        error: 'cltInvalidShape',
        contains: "test case 1 must be a mapping, but it's the text Return an item.",
      },
      {
        title: 'turn-level utterance in a test case',
        spec: () => edited((s) => (firstCase(s).utterance = 'Hi')),
        error: 'cltTurnLevelField',
        contains: 'utterance',
      },
      {
        title: 'turn-level inputs in a test case',
        spec: () => edited((s) => (firstCase(s).inputs = [])),
        error: 'cltTurnLevelField',
      },
      {
        title: 'unknown test case field',
        spec: () => edited((s) => (firstCase(s).goal = 'x')),
        error: 'cltUnknownField',
        contains: "'goal' in test case 1.",
      },
      {
        title: 'blank conversationGoal',
        spec: () => edited((s) => (firstCase(s).conversationGoal = '')),
        error: 'cltMissingConversationGoal',
      },
      {
        title: 'contextVariables not a list',
        spec: () => edited((s) => (firstCase(s).contextVariables = { name: 'A' })),
        error: 'cltInvalidShape',
        contains: "`contextVariables` in test case 1 must be a list, but it's a mapping",
      },
      {
        title: 'context variable not an object',
        spec: () => edited((s) => (firstCase(s).contextVariables = ['A'])),
        error: 'cltInvalidShape',
        contains: 'context variable 1 in test case 1 must be a mapping',
      },
      {
        title: 'context variable without a name',
        spec: () => edited((s) => (firstCase(s).contextVariables = [{ value: 'Web' }])),
        error: 'cltContextVariableMissingName',
      },
      {
        title: 'context variable named only $Context.',
        spec: () => edited((s) => (firstCase(s).contextVariables = [{ name: '$Context. ', value: 'Web' }])),
        error: 'cltContextVariableMissingName',
      },
      {
        title: 'unknown context variable field',
        spec: () => edited((s) => (firstCase(s).contextVariables = [{ name: 'A', val: 'Web' }])),
        error: 'cltUnknownField',
      },
      {
        title: 'duplicate context variable (X and $Context.X)',
        spec: () =>
          edited(
            (s) =>
              (firstCase(s).contextVariables = [
                { name: 'ChannelType', value: 'Web' },
                { name: ' $Context.ChannelType', value: 'Phone' },
              ])
          ),
        error: 'cltContextVariableDuplicate',
        contains: "'ChannelType'",
      },
      {
        title: 'context variable with a number value',
        spec: () => edited((s) => (firstCase(s).contextVariables = [{ name: 'Zip', value: 2134 }])),
        error: 'cltContextVariableInvalidValue',
        contains: "'Zip' must have a string `value:`, but it's 2134",
      },
      {
        title: 'context variable with a boolean value',
        spec: () => edited((s) => (firstCase(s).contextVariables = [{ name: 'Flag', value: true }])),
        error: 'cltContextVariableInvalidValue',
      },
      {
        title: 'context variable with a blank (null) value',
        spec: () => edited((s) => (firstCase(s).contextVariables = [{ name: 'A', value: null }])),
        error: 'cltContextVariableInvalidValue',
      },
      {
        title: 'context variable without a value',
        spec: () => edited((s) => (firstCase(s).contextVariables = [{ name: 'A' }])),
        error: 'cltContextVariableInvalidValue',
        contains: 'undefined',
      },
      {
        title: 'connections not an object',
        spec: () => edited((s) => (firstCase(s).connections = 'Messaging')),
        error: 'cltInvalidShape',
        contains: 'For example: `surfaceType: Messaging`',
      },
      {
        title: 'blank connections (YAML null)',
        spec: () => edited((s) => (firstCase(s).connections = null)),
        error: 'cltInvalidShape',
        contains: "must be a mapping, but it's empty.",
      },
      {
        title: 'a test case written as a list',
        spec: () => edited((s) => (s.testCases = [['Return an item.']])),
        error: 'cltInvalidShape',
        contains: "test case 1 must be a mapping, but it's a list.",
      },
      {
        title: 'connections without surfaceType',
        spec: () => edited((s) => (firstCase(s).connections = {})),
        error: 'cltConnectionsMissingSurfaceType',
      },
      {
        title: 'unknown connections field',
        spec: () => edited((s) => (firstCase(s).connections = { surfaceConfig: { surfaceType: 'Messaging' } })),
        error: 'cltUnknownField',
      },
      {
        title: 'scorers not a list',
        spec: () => edited((s) => (firstCase(s).scorers = 'task_resolution')),
        error: 'cltInvalidShape',
        contains: '`scorers` in test case 1 must be a list',
      },
      {
        title: 'scorer not an object',
        spec: () => edited((s) => (firstCase(s).scorers = ['task_resolution'])),
        error: 'cltInvalidShape',
        contains:
          "scorer 1 in test case 1 must be a mapping, but it's the text task_resolution. For example: `- name: task_resolution`",
      },
      {
        title: 'unknown field on the second scorer',
        spec: () =>
          edited(
            (s) => (firstCase(s).scorers = [{ name: 'task_resolution' }, { name: 'task_resolution', expect: 'x' }])
          ),
        error: 'cltUnknownField',
        contains: "'expect' in scorer 2 in test case 1.",
      },
      {
        title: 'an unknown field with control characters and a very long name',
        spec: () => edited((s) => (s[`x\u0007${'y'.repeat(300)}`] = 1)),
        error: 'cltUnknownField',
        contains: `'x\\u0007${'y'.repeat(193)}...'`,
      },
      {
        title: 'scorer without a name',
        spec: () => edited((s) => (firstCase(s).scorers = [{ expected: 'x' }])),
        error: 'cltScorerMissingName',
      },
      {
        title: 'unknown scorer field',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'task_resolution', expectedValue: 'x' }])),
        error: 'cltUnknownField',
      },
      {
        title: 'acceptance_criteria without expected',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'acceptance_criteria' }])),
        error: 'cltScorerMissingExpected',
        contains: 'acceptance_criteria',
      },
      {
        title: 'success_criteria without expected',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'success_criteria' }])),
        error: 'cltScorerMissingExpected',
        contains: 'success_criteria',
      },
      {
        title: 'a numeric expected on a scorer that needs one',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'action_sequence_match', expected: 2 }])),
        error: 'cltScorerExpectedNotString',
        contains: "'action_sequence_match'",
      },
      {
        title: 'a numeric expected on a scorer that takes none',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'task_resolution', expected: 5 }])),
        error: 'cltScorerExpectedNotString',
      },
      {
        title: 'saved-only scorer without expected (warns, then needs expected)',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'displayed_actions_assertion' }])),
        error: 'cltScorerMissingExpected',
      },
      {
        title: 'agent_handoff_match without expected and without saving, before checking expected',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'agent_handoff_match' }])),
        error: 'cltScorerRejectedTarget',
      },
      {
        title: 'agent_handoff_match without expected when creating a saved suite',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'agent_handoff_match' }])),
        error: 'cltScorerMissingExpected',
        target: 'saved',
        operation: 'create',
      },
      {
        title: 'agent_handoff_match when changing a saved suite (GET and PATCH test-cases miss it)',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'agent_handoff_match', expected: 'pft_checks' }])),
        error: 'cltScorerOperationNotSupported',
        contains: "'agent_handoff_match' on test case 1 can only be used when creating a suite",
        target: 'saved',
        operation: 'update',
      },
      {
        title: 'agent_handoff_match in a saved suite when the caller names no operation',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'agent_handoff_match', expected: 'pft_checks' }])),
        error: 'cltScorerOperationNotSupported',
        target: 'saved',
      },
      {
        title: 'agent_handoff_match without saving, even with the create operation',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'agent_handoff_match', expected: 'pft_checks' }])),
        error: 'cltScorerRejectedTarget',
        operation: 'create',
      },
      {
        title: 'agent_handoff_match without saving (Core always fails it)',
        spec: () =>
          edited((s) => (firstCase(s).scorers = [{ name: 'agent_handoff_match', expected: 'CheckoutAgent' }])),
        error: 'cltScorerRejectedTarget',
        contains: "can't be used when running without saving",
      },
      {
        title: 'agent_improvement_cta without task_resolution or acceptance_criteria',
        spec: () =>
          edited(
            (s) =>
              (firstCase(s).scorers = [
                { name: 'agent_improvement_cta' },
                { name: 'topic_sequence_match', expected: '["Returns"]' },
              ])
          ),
        error: 'cltScorerMissingDependency',
        contains: "'agent_improvement_cta' on test case 1 needs task_resolution or acceptance_criteria",
        target: 'saved',
      },
      {
        title: 'an expected value on a custom scorer in a saved suite',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'Billing_Tone_Scorer', expected: 'calm' }])),
        error: 'cltCustomScorerExpected',
        contains: "'Billing_Tone_Scorer' on test case 1",
        target: 'saved',
      },
      {
        title: 'more than 1000 test cases in a saved suite',
        spec: () => edited((s) => (s.testCases = Array.from({ length: 1001 }, () => ({ conversationGoal: 'x' })))),
        error: 'cltTooManySavedTestCases',
        contains: '1001 test cases. A saved suite can have at most 1000',
        target: 'saved',
      },
      {
        title: 'a numeric expected on an unknown scorer',
        spec: () => edited((s) => (firstCase(s).scorers = [{ name: 'coherence', expected: 5 }])),
        error: 'cltScorerExpectedNotString',
        contains: "'coherence'",
      },
    ];

    for (const c of cases) {
      it(`rejects ${c.title}`, () => {
        expectError(c.spec(), c.target ?? 'ephemeral', c.error, c.contains, c.operation);
      });
    }
  });

  describe('cltSpecToEphemeralInput', () => {
    it('maps the fixture to the ephemeral-run body', () => {
      const spec = fixture();
      validateCltSpec(spec, { target: 'ephemeral' });
      expect(cltSpecToEphemeralInput(spec, AGENT)).to.deep.equal({
        ...AGENT,
        persona: 'FRUSTRATED',
        maxTurns: 10,
        enableSimulationMode: true,
        previewConfig: {
          excludedActionsFromSimulate: [{ subagent: 'Order_Management', actions: [{ name: 'Cancel_Order' }] }],
        },
        testCases: [
          {
            number: 1,
            conversationGoal: 'Return a damaged blender bought last week and get a refund to the original card.',
            contextVariables: [{ variableName: '$Context.ChannelType', variableValue: 'Web' }],
            connections: { surfaceConfig: { surfaceType: 'Messaging' } },
            scorers: [
              { name: 'task_resolution' },
              {
                name: 'acceptance_criteria',
                expectedValue: 'The agent confirms the refund amount and the card it goes to.',
              },
            ],
          },
          { number: 2, conversationGoal: 'Ask whether an opened item can be returned after 45 days.' },
        ],
      });
    });

    it('targets the draft project and omits unset optional fields', () => {
      const spec = edited((s) => {
        delete s.subjectName;
        s.project = { projectId: '1bY1', projectVersionId: '1bZ1' };
        s.simulation = { excludedActions: [] };
      });
      expect(cltSpecToEphemeralInput(spec, AGENT)).to.deep.equal({
        projectId: '1bY1',
        projectVersionId: '1bZ1',
        testCases: [{ number: 1, conversationGoal: 'Return an item.' }],
      });
    });

    it('trims context variable names and drops expected on scorers that take none', () => {
      const spec = edited((s) => {
        firstCase(s).contextVariables = [{ name: ' $Context.ChannelType ', value: 'Web' }];
        firstCase(s).scorers = [{ name: 'task_resolution', expected: 'ignored' }];
      });
      validateCltSpec(spec, { target: 'ephemeral' });
      expect(cltSpecToEphemeralInput(spec, AGENT).testCases[0]).to.deep.equal({
        number: 1,
        conversationGoal: 'Return an item.',
        contextVariables: [{ variableName: '$Context.ChannelType', variableValue: 'Web' }],
        scorers: [{ name: 'task_resolution' }],
      });
    });

    it('ignores a test case id', () => {
      const spec = edited((s) => (firstCase(s).id = '0bHRZ0000000001'));
      validateCltSpec(spec, { target: 'ephemeral' });
      expect(cltSpecToEphemeralInput(spec, AGENT).testCases[0]).to.deep.equal({
        number: 1,
        conversationGoal: 'Return an item.',
      });
    });

    it('narrows parsed YAML to CltTestSpec without a cast', () => {
      const parsed: unknown = parse(readFileSync(join('test', 'fixtures', 'clt-spec-returns.yaml'), 'utf8'));
      validateCltSpec(parsed, { target: 'ephemeral' });
      expect(cltSpecToEphemeralInput(parsed, AGENT).persona).to.equal('FRUSTRATED');
    });

    it('throws cltAgentNotResolved when a published agent has no resolved IDs', () => {
      try {
        cltSpecToEphemeralInput(minimal());
        expect.fail('expected cltAgentNotResolved');
      } catch (err) {
        expect((err as SfError).name).to.equal('cltAgentNotResolved');
        expect((err as SfError).message).to.include('Returns_Agent');
      }
    });
  });

  describe('cltSpecToCreateAndRunInput', () => {
    it('maps the fixture to the create-and-run body', () => {
      const spec = fixture();
      validateCltSpec(spec, { target: 'saved' });
      expect(cltSpecToCreateAndRunInput(spec, AGENT)).to.deep.equal({
        name: 'Returns_CLT',
        description: 'Conversation-level tests for the returns flow',
        ...AGENT,
        persona: 'FRUSTRATED',
        enableSimulationMode: true,
        previewConfig: {
          excludedActionsFromSimulate: [{ subagent: 'Order_Management', actions: [{ name: 'Cancel_Order' }] }],
        },
        testCases: [
          {
            conversationGoal: 'Return a damaged blender bought last week and get a refund to the original card.',
            maxTurns: 10,
            contextVariables: [{ variableName: 'ChannelType', variableValue: 'Web' }],
            connections: { surfaceConfig: { surfaceType: 'Messaging' } },
            scorers: [
              { name: 'task_resolution' },
              {
                name: 'acceptance_criteria',
                expectedValue: 'The agent confirms the refund amount and the card it goes to.',
              },
            ],
          },
          { conversationGoal: 'Ask whether an opened item can be returned after 45 days.', maxTurns: 10 },
        ],
      });
    });

    it('targets the draft project, sends forceRun and evaluationMode, and omits unset fields', () => {
      const spec = edited((s) => {
        delete s.subjectName;
        s.project = { projectId: '1bY1', projectVersionId: '1bZ1' };
        s.evaluationMode = 'TEXT';
      });
      validateCltSpec(spec, { target: 'saved' });
      expect(cltSpecToCreateAndRunInput(spec, undefined, { forceRun: false })).to.deep.equal({
        name: 'Min',
        projectId: '1bY1',
        projectVersionId: '1bZ1',
        evaluationMode: 'TEXT',
        forceRun: false,
        testCases: [{ conversationGoal: 'Return an item.' }],
      });
    });

    it('sends handoff with its expected agent, a custom scorer by type, and drops expected on scorers that take none', () => {
      const spec = edited((s) => {
        firstCase(s).scorers = [
          { name: 'task_resolution', expected: 'ignored' },
          { name: 'agent_improvement_cta' },
          { name: 'agent_handoff_match', expected: 'pft_checks' },
          { name: 'Billing_Tone_Scorer' },
        ];
      });
      validateCltSpec(spec, { target: 'saved', operation: 'create' });
      expect(cltSpecToCreateAndRunInput(spec, AGENT).testCases[0].scorers).to.deep.equal([
        { name: 'task_resolution' },
        { name: 'agent_improvement_cta' },
        { name: 'agent_handoff_match', expectedValue: '["pft_checks"]' },
        { name: 'Billing_Tone_Scorer', scorerType: 'Custom' },
      ]);
    });

    it('sends subagent, action and handoff expected values as JSON lists, whatever list form the spec uses', () => {
      const spec = edited((s) => {
        s.testCases = [
          {
            conversationGoal: 'a',
            scorers: [
              { name: 'topic_sequence_match', expected: '["Returns", "Billing"]' },
              { name: 'action_assertion', expected: "['Get_Order_Status', 'Draft_Email']" },
              { name: 'agent_handoff_match', expected: ' Sales_Assistant_AEA ' },
              { name: 'acceptance_criteria', expected: 'The agent confirms the order, then the refund.' },
            ],
          },
          {
            conversationGoal: 'b',
            scorers: [
              { name: 'topic_sequence_match', expected: 'Returns, Billing' },
              { name: 'action_sequence_match', expected: '[Get_Order_Status]' },
              { name: 'agent_handoff_match', expected: '[]' },
            ],
          },
          {
            conversationGoal: 'c',
            scorers: [
              { name: 'topic_sequence_match', expected: `['Returns, Billing', "Orders"]` },
              { name: 'action_sequence_match', expected: ',' },
            ],
          },
        ];
      });
      validateCltSpec(spec, { target: 'saved', operation: 'create' });
      expect(cltSpecToCreateAndRunInput(spec, AGENT).testCases.map((tc) => tc.scorers)).to.deep.equal([
        [
          { name: 'topic_sequence_match', expectedValue: '["Returns","Billing"]' },
          { name: 'action_sequence_match', expectedValue: '["Get_Order_Status","Draft_Email"]' },
          { name: 'agent_handoff_match', expectedValue: '["Sales_Assistant_AEA"]' },
          { name: 'acceptance_criteria', expectedValue: 'The agent confirms the order, then the refund.' },
        ],
        [
          { name: 'topic_sequence_match', expectedValue: '["Returns","Billing"]' },
          { name: 'action_sequence_match', expectedValue: '["Get_Order_Status"]' },
          { name: 'agent_handoff_match', expectedValue: '[]' },
        ],
        // A comma inside quotes is part of the name; a list with no names is sent as an empty list.
        [
          { name: 'topic_sequence_match', expectedValue: '["Returns, Billing","Orders"]' },
          { name: 'action_sequence_match', expectedValue: '[]' },
        ],
      ]);
    });

    it('ignores test case ids with one warning', () => {
      const spec = edited((s) => {
        s.testCases = [
          { id: '1W6RZ0000000001', conversationGoal: 'a' },
          { id: '1W6RZ0000000002', conversationGoal: 'b' },
        ];
      });
      validateCltSpec(spec, { target: 'saved' });
      expect(cltSpecToCreateAndRunInput(spec, AGENT).testCases).to.deep.equal([
        { conversationGoal: 'a' },
        { conversationGoal: 'b' },
      ]);
      expect(warnings()).to.have.length(1);
      expect(warnings()[0]).to.include('update --suite-id');
    });

    it('throws when a published agent was not resolved', () => {
      expect(() => cltSpecToCreateAndRunInput(minimal())).to.throw(/Returns_Agent/);
    });
  });

  describe('cltGenerateInput', () => {
    const base = (): CltGenerateOptions => ({ name: 'Generated', numberOfTestCases: 3, agent: AGENT });

    const expectGenerateError = (options: CltGenerateOptions, name: string, contains?: string): void => {
      try {
        cltGenerateInput(options);
        expect.fail(`expected ${name}`);
      } catch (err) {
        expect((err as SfError).name).to.equal(name);
        if (contains) {
          expect((err as SfError).message).to.include(contains);
        }
      }
    };

    it('builds the minimal body for a published agent', () => {
      expect(cltGenerateInput(base())).to.deep.equal({ name: 'Generated', numberOfTestCases: 3, ...AGENT });
      expect(warnSpy.called).to.be.false;
    });

    it('maps every option, by API name, for a draft agent', () => {
      const input = cltGenerateInput({
        name: 'Generated',
        numberOfTestCases: 5,
        project: { projectId: '1bY1', projectVersionId: '1bZ1' },
        description: 'From the CLI',
        customInstructions: 'Focus on password reset requests.',
        language: 'en_US',
        scorers: ['task_resolution', 'success_criteria', 'agent_improvement_cta', 'Billing_Tone_Scorer'],
        persona: 'distracted',
        evaluationMode: 'TEXT',
        subagents: ['Order_Management'],
        contextVariables: [{ name: '$Context.ChannelType', value: 'Web' }],
        simulation: { enabled: true, excludedActions: [{ subagent: 'Order_Management', actions: ['Cancel_Order'] }] },
        forceRun: false,
      });
      expect(input).to.deep.equal({
        name: 'Generated',
        numberOfTestCases: 5,
        projectId: '1bY1',
        projectVersionId: '1bZ1',
        description: 'From the CLI',
        customInstructions: 'Focus on password reset requests.',
        language: 'en_US',
        scorers: ['task_resolution', 'acceptance_criteria', 'agent_improvement_cta', 'Billing_Tone_Scorer'],
        persona: 'DISTRACTED_DAD',
        evaluationMode: 'TEXT',
        subagents: ['Order_Management'],
        contextVariables: [{ variableName: 'ChannelType', variableValue: 'Web' }],
        enableSimulationMode: true,
        previewConfig: {
          excludedActionsFromSimulate: [{ subagent: 'Order_Management', actions: [{ name: 'Cancel_Order' }] }],
        },
        forceRun: false,
      });
      expect(warnSpy.called).to.be.false;
    });

    it('warns about an unknown persona or evaluation mode and sends them', () => {
      const input = cltGenerateInput({ ...base(), persona: 'grumpy', evaluationMode: 'VIDEO' });
      expect(input).to.deep.include({ persona: 'GRUMPY', evaluationMode: 'VIDEO' });
      expect(warnings()).to.have.length(2);
      expect(warnings()[0]).to.include("Persona 'grumpy'");
      expect(warnings()[1]).to.include("Evaluation mode 'VIDEO'");
    });

    it('leaves the org test case limit to Core', () => {
      expect(cltGenerateInput({ ...base(), numberOfTestCases: 1000 }).numberOfTestCases).to.equal(1000);
    });

    it('rejects a blank name', () => {
      expectGenerateError({ ...base(), name: ' ' }, 'cltGenerateMissingName');
    });

    for (const count of [0, -1, 2.5, Number.NaN, '3' as unknown as number]) {
      it(`rejects numberOfTestCases ${String(count)}`, () => {
        expectGenerateError({ ...base(), numberOfTestCases: count }, 'cltGenerateInvalidCount');
      });
    }

    it('rejects neither or both of agent and project', () => {
      expectGenerateError({ name: 'n', numberOfTestCases: 1 }, 'cltGenerateAgentIdentity');
      expectGenerateError(
        { ...base(), project: { projectId: '1bY1', projectVersionId: '1bZ1' } },
        'cltGenerateAgentIdentity'
      );
    });

    it('rejects agent_handoff_match, which Core rejects for generated test cases', () => {
      expectGenerateError(
        { ...base(), scorers: ['agent_handoff_match'] },
        'cltGenerateScorerNotSupported',
        'can only be used when creating a suite'
      );
    });

    it('rejects agent_improvement_cta without task_resolution or acceptance_criteria', () => {
      expectGenerateError(
        { ...base(), scorers: ['agent_improvement_cta', 'topic_sequence_match'] },
        'cltGenerateMissingDependency',
        "'agent_improvement_cta' needs task_resolution or acceptance_criteria"
      );
    });

    it('rejects a blank scorer or context variable name, and a bad simulation', () => {
      expectGenerateError({ ...base(), scorers: [''] }, 'cltGenerateScorerMissingName');
      expectGenerateError(
        { ...base(), contextVariables: [{ name: '$Context.', value: 'x' }] },
        'cltGenerateContextVariableMissingName'
      );
      expectGenerateError(
        { ...base(), simulation: { excludedActions: [{ subagent: 'Orders', actions: [] }] } },
        'cltSimulationMissingActions'
      );
    });
  });

  describe('EXPECTED_VALUE_FIELDS', () => {
    it('lists the scorers with a per-test-case expected value in a saved suite', () => {
      expect(EXPECTED_VALUE_FIELDS).to.deep.equal({
        // eslint-disable-next-line camelcase
        acceptance_criteria: 'successCriteria',
        // eslint-disable-next-line camelcase
        topic_sequence_match: 'expectedSubagents',
        // eslint-disable-next-line camelcase
        action_sequence_match: 'expectedActions',
      });
    });
  });
});
