# Tracker compatibility with a private image

This is a preflight, not an active migration. Nothing in the app calls it or
replaces a person's tracker. The probe creates disposable Git repositories and
synthetic issues, keeps the original tracker, and copies its whole directory
before replacing the fixture's `.beads` with a link.

## What the probe checks

| Layout | Check |
| --- | --- |
| Main checkout and linked Git worktree | Both resolve the copied tracker; an issue written from the worktree is read from main. |
| Hooks in `.git/hooks` | A chained pre-commit marker runs from both checkouts. |
| Hooks installed with `bd hooks install --beads` | The marker runs from both checkouts while the image is available. Git's behavior with the image closed is recorded separately. |
| Tracker outside the project | Both `BEADS_DIR` and a `.beads/redirect` read the same copied issues. |
| Image unavailable | All four tracker entry points must fail with a diagnostic, rather than return an empty issue list. |
| Copy and reopen | Every relative filename and SHA-256 matches before the copy is used, and again across closing and reopening. The original backup stays unchanged. |

The directory probe on macOS with the locally installed `bd version 1.2.2`
passed these checks. With hooks stored in the image, Git accepted a commit while
the image was unavailable and did not run the hook. That layout is **unsupported
as an access gate**: a hook inside an unavailable volume cannot enforce a rule.
The tracker commands themselves failed with `Error: no beads database found`.

The local binary's reported version differs from the 1.4.0 pinned in setup and
CI, even though its installed directory is named 1.4.0. The recorded executable
version, not that directory's name, identifies a result. Real mounted-image
behavior and the pinned release are tested by the ignored
`private_image::tests::real::hdiutil_keeps_a_linked_tracker_readable_only_while_open`
test on GitHub's macOS runner. They must not be inferred from the directory probe.

## Reproducing without mounting an image

Set `PROBE_OUTPUT` to a new directory in your own scratch area. From the checkout:

```sh
python3 -I scripts/private-image-tracker-probe.py --bd bd --output "$PROBE_OUTPUT"
```

This command uses a directory stand-in for the image. It retains
`commands.jsonl`, `copy-manifest.json`, `report.json`, the synthetic repositories,
and the original backup. Every child command has a 120-second limit. Git's global
configuration and inherited tracker/server environment are excluded; the probe
uses its own HOME and disables its own usage metrics. No remote is configured.

The CI-only Rust test owns image creation and mounting. It calls the script's
`prepare`, `closed`, and `reopened` phases around the existing image API. The
script never mounts or unmounts an image itself.

## Before an activation can use this result

Stop every writer and release its database handles before copying, including
agents, hooks, and Dolt processes. Resolve the actual tracker with `bd where`:
copying a redirect file does not copy its database. The copy-in API in #2778
refuses links, so copy the resolved directory first and only later install a
link. Retain the original until the parent move's backup and power-loss checks
permit retiring it; this probe never deletes an original.

An output or tracker below a folder containing `.beads`, the image’s own top folder
included, is unsupported. The probe resolves links and refuses it before writing or running `bd`.
Activation must make the same check, including the home folder, before moving a tracker:
`private_image::tracker::spot` makes it and gives the two paths to write to, the tracker's folder
in the open image and the project's `.beads`, so take them from there, right before writing.

A tracker shared by several projects is **unsupported for a single project's
automatic move** until its ownership and availability policy is settled. Moving
it into one project's image would make all its consumers depend on that image.
External-server trackers, concurrent writers during relocation, and agents
already holding database handles are also outside this sequential embedded-Dolt
probe. Successful reads after reopening do not establish durability after a
power cut or make image-resident hooks an access gate.
