# conversationTestRejected

The conversation-level test run was rejected: %s

# conversationTestRejected.actions

- Fix the input the message names, then run again.

# noServerMessage

The server didn't return a reason.

# noTestCaseChanges

Specify at least one test case change.

# conversationRunNotFound

No conversation-level test run with ID %s was found.

# conversationRunNotFound.actions

- Check the run ID. It starts with 3A2 and is printed when the run starts.
- Make sure you're using the org the run was started in.

# conversationSuiteNotFound

No conversation-level test suite with ID %s was found in this org.

# conversationSuiteNotFound.actions

- Check the suite ID. It starts with 1W4.
- List the agent's suites with "agent test conversation list".
- Make sure you're using the org the suite was saved in.

# conversationRunInProgress

Couldn't start a run of test suite %s. A run may already be in progress, or the suite has no test cases that can run.

# conversationRunInProgress.actions

- Wait for the current run to finish, or follow it with "agent test conversation resume --run-id".
- Check that the suite has test cases with "agent test conversation retrieve --suite-id %s".

# conversationRunInProgressNewSuite

Couldn't start a run of the test suite. A run may already be in progress, or the suite has no test cases that can run.

# conversationRunInProgressNewSuite.actions

- Check that the spec has test cases, then try again.
- If the suite was saved, find it in Testing Center or with "agent test conversation list", then start a run with "agent test conversation run --suite-id".

# conversationRunStatusFailed

Couldn't get the status of conversation-level test run %s after %s tries. The run may still be going on the server.

# conversationRunStatusFailed.actions

- Check the run's status again with "agent test conversation resume --run-id %s".

# conversationAgentVersionRequired

Specify both the agent and its version. The server needs an agent version ID (0X9) with every agent ID (0Xx).

# conversationAgentVersionRequired.actions

- Add the agent version, or leave out the agent to run the version the suite was saved with.
