// An agent's row in the agents panel, found by its caret's label ("Details for NAME"), which every
// row has, open or closed. Its `.name` text isn't: a closed row on a task shows the task's pill
// instead, so a check that looks for the name finds no row, and one that expects none passes.
// Another Mac's heading is an `li.agent` too (`.remote-mac`) that holds its agents' rows, so it is
// left out: it would match any caret inside it.
export const agentRow = (page, name, rows = 'aside.panel li.agent:not(.remote-mac)') =>
  page.locator(rows, { has: page.locator(`button.caret[aria-label=${JSON.stringify(`Details for ${name}`)}]`) });
