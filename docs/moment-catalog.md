# Coding moments

`src/memory/momentCatalog.json` is the catalog Memory reads for each moment
kind's label; Sparkle synchronization, once built, will read it too. Version 1 contains 101 definitions; 12 starters are
enabled and the rest are catalogued, switched off until Memory shows demand.
Every entry has a complete rubric, at least three positive examples and two
negative examples. Memory shows each enabled kind under its catalog label with
its own icon, and can filter by kind; disabled kinds stay out of Memory. So do the
enabled kinds that ask for work, which is the Board's: `approval_needed`,
`risky_action_flagged`, `blocker`, `bug_report` and `feature_request`. The catalog retains all 100
Chief brainstorm names plus the general `preference` kind.

Each entry has `name`, `label`, `fires_when`, `not_when`, `examples`, `negatives`,
`timing`, `confidence`, and `enabled`. Synchronization, once built, will create
only the enabled entries: `memory`, `coding_rule`, `gotcha`, `lesson_learned`, `preference`,
`human_correction`, `approval_needed`, `risky_action_flagged`, `unverified_claim`,
`blocker`, `bug_report` and `feature_request`. Turn another on by setting its
`enabled` to true, keeping the total within Sparkle's live limit below. An explicit choice to disable an existing organization
moment remains person-owned. Detection does not itself save a Beads memory, grant
permission, contact anyone, or authorize an action.

Confidence follows the cost of a false positive:

| Signal | Threshold |
| --- | --- |
| Authority changes and established agent overreach or hallucination | 0.95 |
| Corrections, unsupported completion claims, sensitive-data risks, commitments, deadlines | 0.90 |
| Durable rules, facts, preferences, ownership and technical contracts | 0.80–0.90 |
| Concrete engineering, workflow and customer observations | 0.65–0.85 |
| Cheap exploratory ideas, analogies, naming and parking-lot notes | 0.50–0.60 |

Sparkle applies `min_confidence` per definition: `custom.go:108` assigns it to
the gate's `MinProbability`. Yoke renders returned moments without an additional
confidence cutoff.

These are initial detector thresholds, not measured precision guarantees. Tune
from actual false positives without granting broader authority. Near neighbors
have explicit boundaries: `preference` applies across collaborators;
`preference_human` is human-to-human; `preference_agent_behavior` is agent-specific.
`bug_report` covers ordinary defects and `regression` requires previously working
behavior. `lesson_learned` requires a cause and reusable prevention change;
`retro_item` captures less developed retrospective observations. Immediate semantic
`act` timing is reserved for approval, risky-action, secret-exposure and urgent
attention signals; other kinds settle before detection.

## Activation capacity

The inspected Sparkle source cannot currently activate all 101 definitions:
`go/internal/moments/custom/custom.go:32` sets `MaxLive = 25`, and explains that
custom choices plus `none` must fit the classifier's 26 option letters.
`go/internal/services/custommoment/manager.go:617` rejects another activation at
that cap. Organization plan quotas can impose additional limits. The 12 enabled
starters leave room for an organization's own moments; enabling all 101 needs a
Sparkle capacity change first. No Sparkle source or real organization
configuration was changed when writing this catalog.

## Sparkle API mapping

Checked read-only against `sparklecomputer/sparkle`,
`go/internal/services/custommoment/requests.go`, `manager.go`,
`go/internal/client/custommoment.go`, and
`go/internal/api/handlers/publicapi/custommoment.go`.

| Catalog | Public API |
| --- | --- |
| `name`, `label`, `not_when` | Same names |
| `fires_when` | `when` |
| `examples` | `examples.fire` |
| `negatives` | `examples.skip` |
| `confidence` | `min_confidence` |
| `timing: settle` | `timing: act` |
| `timing: act` | `timing: answer` |
| `enabled` | Local selection only; not a request field |

The timing names differ deliberately: Sparkle's `act` waits for the exchange to
settle; `answer` fires while a question is open. Sparkle also supports `ideas`,
which this catalog does not use. The source message described Act as immediate;
copying that literal into the API would delay approval and risk notifications.
These are detection timing hints, not a guarantee of immediate delivery.

Names are immutable snake_case, at most 40 characters, unique in the organization,
and cannot collide with built-in kinds. Labels allow 60 characters; criteria
allow 1,000 each. Each example list allows ten lines, each at most 300 characters.
Confidence must be greater than zero and at most one.

`GET /public/v1/moments` lists organization moments. `POST /public/v1/moments`
creates a draft; `PUT /public/v1/moments/{id}` updates it. POST and PUT use an
`Idempotency-Key`. Set status to `live` to activate an initial draft. Changing a
live rubric creates a draft version; list `/moments/{id}/versions`, then POST
`/moments/{id}/versions/{version}/promote` to activate that version. Label and
color changes do not create rubric versions. Preserve person-owned colors and
disabled status; never delete an organization's other moments. Catalog entries
are examples to detect, not evidence that an event happened.
