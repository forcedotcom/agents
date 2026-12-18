# cltSuiteScorersSkipped

The saved suite's scorers %s can't be written to a conversation-level test spec, so they're left out. They stay on the saved suite, and "agent test conversation update" doesn't change them. Custom scorers, and scorers whose expected values the org doesn't return, aren't supported in specs.

# cltSuiteResponseFormatSkipped

Some saved test cases have an expected response format. Conversation-level test specs don't support it, so it's left out of the spec. It stays on the saved suite, and "agent test conversation update" doesn't change it.
