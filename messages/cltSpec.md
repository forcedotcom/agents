# cltWrongTestScope

Conversation-level test spec has `testScope` '%s'. Set `testScope: CONVERSATION_LEVEL`, or remove `testScope` to author a turn-level spec.

# cltUnknownField

Conversation-level test spec has an unrecognized field '%s' in %s. Allowed fields there: %s. Check the spelling; field names are case-sensitive.

# cltTurnLevelField

Conversation-level test case %s uses the turn-level field '%s'. Conversation-level tests are driven by a `conversationGoal`; remove '%s' or remove `testScope: CONVERSATION_LEVEL` to author a turn-level spec.

# cltSpecNotObject

Conversation-level test spec must be a YAML mapping with `name`, `testScope`, and `testCases`. Check that the file isn't empty and doesn't start with a list.

# cltFieldNotString

Conversation-level test spec field `%s` must be a string, but it's %s. Quote the value in the YAML (for example `"2026"`).

# cltMissingName

Conversation-level test spec must define a non-blank `name:`.

# cltUnsupportedSubjectType

Conversation-level test spec has `subjectType` '%s'. Conversation-level tests support only `subjectType: AGENT`.

# cltAgentIdentity

Conversation-level test spec must define exactly one of `subjectName:` (a published agent) or `project:` (a draft agent).

# cltProjectIncomplete

Conversation-level test spec `project:` must define both a non-blank `projectId` and `projectVersionId`.

# cltSubjectVersionWithProject

Conversation-level test spec sets `subjectVersion:` together with `project:`. `subjectVersion` applies only to `subjectName`; the draft version comes from `project.projectVersionId`.

# cltInvalidShape

Conversation-level test spec: %s must be %s, but it's %s. For example: `%s`

# cltSimulationEnabledNotBoolean

Conversation-level test spec has `simulation.enabled` %s. It must be true or false, without quotes.

# cltSimulationMissingSubagent

Conversation-level test spec excluded action entry %s in `simulation` needs a non-blank `subagent:`.

# cltSimulationMissingActions

Conversation-level test spec excluded action entry %s in `simulation` (subagent '%s') needs a non-empty `actions:` list of action names.

# cltSimulationInvalidAction

Conversation-level test spec has a blank or non-text action %s in excluded action entry %s in `simulation` (%s). Each action must be an action name.

# cltAgentNotResolved

Conversation-level test spec names agent '%s', but no resolved agentId and agentVersionId were passed to the converter. Resolve the published agent first and pass its IDs.

# cltMissingTestCases

Conversation-level test spec must define at least one test case under `testCases:`.

# cltTooManyTestCases

Conversation-level test spec has %s test cases, more than the %s that Core allowed when this CLI was released. Sending it anyway; if Core rejects it, split the cases across several specs.

# cltInvalidTestCaseId

Conversation-level test case %s has an invalid `id` (%s). Use the id that "agent test conversation retrieve" wrote, or remove it to add the test case as a new one.

# cltMissingConversationGoal

Conversation-level test case %s must define a non-blank `conversationGoal:`.

# cltUnknownPersona

Conversation-level test spec has `persona` '%s', which this CLI doesn't know (known: %s). Sending it anyway; Core validates it.

# cltUnknownEvaluationMode

Conversation-level test spec has `evaluationMode` '%s', which this CLI doesn't know (known: %s). Sending it anyway; Core validates it.

# cltInvalidMaxTurns

Conversation-level test spec has `maxTurns` %s. It must be a whole number of at least 1.

# cltMaxTurnsQuoted

Conversation-level test spec has `maxTurns` as the text '%s'. Remove the quotes so it's a number.

# cltMaxTurnsSavedOnly

Conversation-level test spec has `maxTurns` %s, over the limit of %s %s. Sending it anyway; if Core rejects it, lower `maxTurns` or save the suite, which allows more turns.

# cltMaxTurnsOverLimit

Conversation-level test spec has `maxTurns` %s, over the limit of %s %s that this CLI knows. Sending it anyway; Core validates it.

# cltContextVariableMissingName

Conversation-level test case %s has a context variable without a non-blank `name:`.

# cltContextVariableDuplicate

Conversation-level test case %s defines context variable '%s' more than once. `X` and `$Context.X` name the same variable; keep one.

# cltContextVariableInvalidValue

Conversation-level test case %s context variable '%s' must have a string `value:`, but it's %s. Quote values that look like numbers or true/false (for example `value: "02134"`).

# cltConnectionsMissingSurfaceType

Conversation-level test case %s defines `connections:` without a non-blank `surfaceType:`. Set it to one of the agent's connection types (for example `Messaging`).

# cltScorerMissingName

Conversation-level test case %s has a scorer without a non-blank `name:`.

# cltScorerMissingExpected

Conversation-level scorer '%s' on test case %s requires an `expected:` value.

# cltScorerExpectedNotString

Conversation-level scorer '%s' on test case %s has a non-string `expected:` (%s). Quote the value in the YAML.

# cltScorerWrongTarget

Conversation-level scorer '%s' on test case %s isn't known to work %s; it's supported %s. Sending it anyway; Core validates it.

# cltScorerNotAvailable

Conversation-level scorer '%s' on test case %s (%s in Testing Center) isn't available from the CLI yet. The conversation-level test APIs don't score it correctly. Remove it, or run this check in Testing Center.

# cltUnknownScorer

Conversation-level scorer '%s' on test case %s isn't one this CLI knows. Sending it anyway; Core validates it. Known scorers %s: %s.

# cltEvaluationModeIgnored

`evaluationMode` applies only to saved conversation-level suites. It's ignored when running without saving.

# cltTooManySavedTestCases

Conversation-level test spec has %s test cases. A saved suite can have at most %s; split the cases across several specs.

# cltLargeSavedSuite

Conversation-level test spec has %s test cases, more than %s. Saving works, but it can take a minute or more, and the org's MaxConversationTestCases setting (default %s) may block deploying the suite as metadata later.

# cltCustomScorerExpected

Conversation-level scorer '%s' on test case %s isn't a built-in scorer, so it's sent as a custom scorer, and custom scorers don't take an `expected:` value. Remove `expected:`, or check the spelling if you meant a built-in scorer.

# cltScorerRejectedTarget

Conversation-level scorer '%s' on test case %s can't be used %s: Core accepts it but doesn't score it correctly. Use it %s.

# cltScorerMissingDependency

Conversation-level scorer '%s' on test case %s needs %s on the same test case. Without one, Core skips it.

# cltTestCaseIdsIgnored

Conversation-level test spec has test case `id`s, which are ignored when creating a suite; every test case is saved as a new one. To change a saved suite's test cases, use "agent test conversation update --suite-id".

# cltHandoffCreateOnly

Conversation-level scorer '%s' on test case %s can only be set when creating a suite. The API can't read or change a saved suite's expected agent yet.

# cltHandoffCreateOnly.actions

- Remove the scorer from the spec, or set the expected agent in the suite's worksheet in Testing Center.
- To save a new suite with it, use "agent test conversation create".

# cltGenerateMissingName

Specify a non-blank name for the generated test suite.

# cltGenerateInvalidCount

The number of test cases to generate must be a whole number greater than 0, not %s.

# cltGenerateAgentIdentity

Specify exactly one agent to generate test cases for: a published agent (agentId and agentVersionId) or a draft agent (projectId and projectVersionId).

# cltGenerateScorerMissingName

A scorer name for generated test cases is blank.

# cltGenerateHandoff

Scorer '%s' can't be used when generating test cases: it needs an expected agent for each test case.

# cltGenerateHandoff.actions

- Remove the scorer, or write the test cases yourself and save them with "agent test conversation create".

# cltGenerateMissingDependency

Scorer '%s' needs %s too. Without one, Core skips it.

# cltGenerateUnknownPersona

Persona '%s' isn't one this CLI knows (known: %s). Sending it anyway; Core validates it.

# cltGenerateUnknownEvaluationMode

Evaluation mode '%s' isn't one this CLI knows (known: %s). Sending it anyway; Core validates it.

# cltGenerateContextVariableMissingName

A context variable for generated test cases has a blank name.
