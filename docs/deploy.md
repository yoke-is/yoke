# Deployment discovery

The host's Deploy tab inspects the project's GitHub.com origin using the `gh` login on the Mac that holds the project. It reads recent published, non-prerelease releases and deployment records, configured environments, active Actions workflow names/paths, and provider check runs/commit statuses on the default branch. It never invokes a deployment or changes GitHub settings. Refresh requests a new inspection; the view does not poll in the background.

The samples are bounded (10 releases/deployments, 30 environments, 100 workflows/check runs/statuses). Empty samples do not prove the project has no shipping process. API failures remain visible; a failed refresh labels any retained evidence as older. Environments, workflow-name matches and provider check/status names are candidates, including preview deployments. These signals do not prove any PR is live, nor that a particular environment is production. PR-to-live commit attribution is a separate step.

When no concrete method is found, the host can ask the project's Concierge to investigate and write a short `.yoke/deploy.md`. This uses the normal logged Chat request; sending it is not proof that the file exists. Refresh after the agent reports completion. The note works for a plain folder, a non-GitHub repository or a custom internal deployment system. Yoke displays the note literally and never executes it. Notes are limited to 32 KB; symlinked notes/directories are refused.

A useful note names the production target, source files that define deployment, release/deployment steps, the way to verify the live version, and any human action required. If the process is unknown, say so. Keep credentials out of the note. The project note is guidance, not proof of a successful deployment.

## Preview deploys

The Deploy tab's Preview section publishes a static site from a project on this Mac to a public preview address (`https://ydp-….workers.dev`), with the signed-in person's Yoke account. The site is the first of `dist/`, `build/`, `out/` and `public/` that holds an `index.html`, else the project folder itself when it has one and isn't a code project (no `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Gemfile` or `composer.json`). A linked site folder is never used. Hidden files and folders other than `.well-known` (so `.env` and `.git`), `node_modules`, symbolic links, and files named as keys or secrets (`.pem`, `.key`, `.p12`, `.pfx`, `.p8`, `.jks`, `.keystore`, `.kdbx`, `id_rsa`-style SSH keys, data files named `secrets`, `credentials` or `env` such as `secrets.json`) and source maps (`.map`, which can carry the project's source) are never sent. Everything else in the site's folder is published, so keep other private files out of it. A site holds at most 2,000 files and 10 MB, and file names may use only letters, numbers and `. _ ~ @ + -`. Pages are served with a `noindex` header, so search engines leave them out.

Each project has one preview address; Deploy again replaces what it serves. Take down deletes it, and the address stops answering. Every deploy and takedown, and every refusal, is a line in `deploys.jsonl` in Yoke's data folder, with its time, project, address and how to undo it. Deploys are open to invited accounts only while the hosting is shared, and the relay can switch them off.

Yoke sends the files to its relay, which uploads them to Cloudflare (`relay/src/deploy.ts`); the Mac never holds a Cloudflare credential (`src-tauri/src/site_deploy.rs`).

GitHub API references: [deployments](https://docs.github.com/en/rest/deployments/deployments), [releases](https://docs.github.com/en/rest/releases/releases), [workflows](https://docs.github.com/en/rest/actions/workflows), [check runs](https://docs.github.com/en/rest/checks/runs).
