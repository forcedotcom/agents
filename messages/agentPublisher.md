# agentRetrievalError

Unable to retrieve newly created Agent metadata. Due to: %s

# agentRetrievalErrorActions

Retrieve the agent metadata using the "project retrieve start" command.

# authoringBundleDeploymentError

Unable to deploy AiAuthoringBundle metadata. Due to: %s

# authoringBundleDeploymentErrorActions

Deploy the authoring bundle metadata using the "project deploy start" command.

# findBotVersionError

Unable to find BotVersion with id %s.

# noModelConfigWarning

%s has no `model_config` block, so the agent will run on the org's default model. Agent Builder adds one to agents it creates, but the CLI and Metadata API don't. If the agent fails at runtime before calling the LLM, add a root `model_config:` block with `model: "model://<a model enabled in your org>"`, for example `model://sfdc_ai__DefaultOpenAIGPT41`, to the .agent file and publish again.

# publishedBeforeFailureActions

The agent was already published to the org as %s before this step failed. Don't run the publish command again, because that creates another, duplicate version. Fix the cause of the error, then finish the step that failed.

# publishedBeforeFailureTargetActions

The agent was already published to the org as %s before this step failed. Don't run the publish command again, because that creates another, duplicate version. Fix the cause of the error, then finish the remaining steps: retrieve the agent metadata if that step failed, then deploy the authoring bundle with `<target>%s</target>` set in its bundle-meta.xml. Without the target, the bundle isn't linked to the version that was already published.

# publishedBeforeFailureTargetSkipRetrieveActions

The agent was already published to the org as %s before this step failed. Don't run the publish command again, because that creates another, duplicate version. Fix the cause of the error, then deploy the authoring bundle with `<target>%s</target>` set in its bundle-meta.xml. Without the target, the bundle isn't linked to the version that was already published.
