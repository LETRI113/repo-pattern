# Hosted Codex environment checklist

Start from a branch containing the project manifest, reviewed lock and shared instructions. Configure the environment for the fork `huynhkhandev-cloud/kwork-pattern`. Install the reviewed CLI release or a tarball built from that commit during setup. Provide the selected pack objects when running offline.

1. Select the repository, branch and working directory. Record whether the task runs in Cloud or Legacy Cloud.
2. Supply credentials through that environment's secret facilities and scope outbound destinations to the selected providers. The current Cloud environment supports destination-specific HTTPS network secrets. Legacy setup credentials follow the legacy environment lifecycle.
3. Run the project's plan and inspect reported conflicts. Apply the approved plan in the hosted workspace, then run doctor. Record exit codes along with CLI and runtime versions.
4. Start a fresh task, confirm a recognizable project instruction, invoke a selected skill and call a read-only MCP fixture tool. Record any authorization prompt or network restriction against that environment.
5. Review the resulting diff for local state or credential values before delivery.

The local host adapter configures project files. Hosted administration and network policies are set in the environment UI. [Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments) · [Legacy Cloud](https://learn.chatgpt.com/docs/environments/cloud-environment)
