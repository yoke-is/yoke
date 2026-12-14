# Deployment discovery

The host's Deploy tab inspects the project's GitHub.com origin using the `gh` login on the Mac that holds the project. It reads recent published, non-prerelease releases and deployment records, configured environments, active Actions workflow names/paths, and provider check runs/commit statuses on the default branch. It never invokes a deployment or changes GitHub settings. Refresh requests a new inspection; the view does not poll in the background.

The samples are bounded (10 releases/deployments, 30 environments, 100 workflows/check runs/statuses). Empty samples do not prove the project has no shipping process. API failures remain visible; a failed refresh labels any retained evidence as older. Environments, workflow-name matches and provider check/status names are candidates, including preview deployments. These signals do not prove any PR is live, nor that a particular environment is production. PR-to-live commit attribution is a separate step.

When no concrete method is found, the host can ask the project's Concierge to investigate and write a short `.yoke/deploy.md`. This uses the normal logged Chat request; sending it is not proof that the file exists. Refresh after the agent reports completion. The note works for a plain folder, a non-GitHub repository or a custom internal deployment system. Yoke displays the note literally and never executes it. Notes are limited to 32 KB; symlinked notes/directories are refused.

A useful note names the production target, source files that define deployment, release/deployment steps, the way to verify the live version, and any human action required. If the process is unknown, say so. Keep credentials out of the note. The project note is guidance, not proof of a successful deployment.

GitHub API references: [deployments](https://docs.github.com/en/rest/deployments/deployments), [releases](https://docs.github.com/en/rest/releases/releases), [workflows](https://docs.github.com/en/rest/actions/workflows), [check runs](https://docs.github.com/en/rest/checks/runs).
