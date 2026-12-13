# Coding moments

`src/memory/momentCatalog.json` is the shared catalog for Memory labels and
Sparkle synchronization. Version 1 contains 101 definitions: the 12 enabled
starters and 89 disabled candidates. The candidates retain the names from the
Chief brainstorm; `preference` is the starter covering personal agent working
style, while the two narrower preference candidates remain disabled.

Each entry has `name`, `label`, `fires_when`, `not_when`, `examples`, `negatives`,
`timing`, `confidence`, and `enabled`. Disabled entries are discovery candidates,
not instructions to disable an existing organization moment. Enabling a candidate
requires reviewing its shorter rubric and examples for overlap first. Detection
does not itself save a Beads memory, grant permission, or authorize an action.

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
