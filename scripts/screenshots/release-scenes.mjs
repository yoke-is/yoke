// How to show each release feature in dev/mock.html, by the demo id its bullet names. A scene
// gets the mock already loaded (with `query` added to its URL), brings the feature on screen,
// and returns the selector to frame. Add one for each new feature bullet before a release.
// `steps` are the notes that walk through the enlarged picture, in order: each is what to say and
// the control it's about (`at`: a Playwright selector; the first match inside the picture counts).
const view = (page, name) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), name);

/**
 * Marks the element a locator finds as the one to frame, and returns the selector for it. Only for
 * something that stays put: a panel or dialog that redraws once its data loads replaces the marked
 * element, so return a stable class selector for those, after waiting for what loads.
 */
const frame = async (locator) => {
  await locator.evaluate((el) => el.setAttribute('data-release-frame', ''));
  return '[data-release-frame]';
};

/** Settings, scrolled to one section by its heading. */
const settings = async (page, section) => {
  await page.locator('nav button, aside button').filter({ hasText: /^Settings$/ }).first().click();
  const heading = page.locator('main h2').filter({ hasText: new RegExp(`^${section}$`) }).first();
  await heading.scrollIntoViewIfNeeded();
  return heading.locator('xpath=ancestor::section[1]');
};

export const SCENES = {
  'board-view': {
    alt: 'The Board, with tasks in columns',
    steps: [
      { text: 'Each column holds the tasks in one state.', at: 'main.board .lane-in_progress h3' },
      { text: 'Click a task to read its details.', at: 'main.board .lane .card .t' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
      return { selector: 'main.board' };
    },
  },
  'chat-thread': {
    alt: 'Chat with your team and agents',
    steps: [
      { text: 'People and agents write in one thread.', at: 'main.chat .msg .who b' },
      { text: 'Click a task’s pill to read the task.', at: 'main.chat .msg .task-id-pill' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
      return { selector: 'main.chat .thread', pad: 0 };
    },
  },
  listen: {
    alt: 'Listen beside an agent’s reply, to hear it read aloud',
    steps: [
      { text: 'Press Listen to hear this reply in one of your Mac’s voices.', at: '[data-release-frame] .listen-button' },
      { text: 'The word being read is highlighted, so you can follow along.', at: '[data-release-frame] p' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const reply = page.locator('main.chat .msg:not(.them):not(:has(.message-media)):has(.listen-button)').last();
      await reply.hover();
      return { selector: await frame(reply) };
    },
  },
  'read-aloud': {
    alt: 'The Read aloud switch, on, in the top bar',
    query: 'voice',
    steps: [
      { text: 'Read aloud is on: each new reply is read to you as it finishes.', at: '.read-aloud-toggle' },
      { text: 'Click it again, or press ⌘⇧R, to turn it off.', at: '.read-aloud-toggle' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.locator('.read-aloud-toggle').click();
      await page.locator('.read-aloud-toggle[aria-pressed="true"]').waitFor();
      return { selector: '.read-aloud-toggle', pad: 160 };
    },
  },
  'image-feedback': {
    alt: 'Thumbs up, thumbs down and Annotate on an image in chat',
    query: 'media',
    steps: [
      { text: 'Give an image a thumbs up or down.', at: "[data-release-frame] .image-tool[aria-label='Thumbs up']" },
      { text: 'Choose Annotate to draw on it and send it back.', at: "[data-release-frame] .image-tool[aria-label='Annotate']" },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const media = page.locator('main.chat .message-media:has(.image-feedback)').last();
      await media.scrollIntoViewIfNeeded();
      await media.hover();
      return { selector: await frame(media) };
    },
  },
  reply: {
    alt: 'Replying to one message: the composer quotes it',
    steps: [
      { text: 'Your reply quotes the message you chose.', at: 'main.chat .reply-quote-text' },
      { text: 'Write your answer, then press Send.', at: 'main.chat .vc-send' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const message = page.locator('main.chat .msg:not(.them):not(:has(.message-media)):has(.msg-menu)').last();
      await message.hover();
      await message.locator('.msg-menu .more').click();
      await message.locator('.message-reply').click();
      return { selector: 'main.chat .composer-wrap' };
    },
  },
  'needs-you': {
    alt: 'The Board tab’s red count of tasks that need you',
    query: 'needs=3',
    run: async () => ({ selector: '.app-bar .view-toggle', pad: 40 }),
  },
  'swarm-share': {
    alt: 'Each project’s share of the agents, and the split between them',
    steps: [
      { text: 'Drag a divider to give a project a bigger share of the agents.', at: '.alloc-divider' },
      { text: 'Set how many agents your Macs can run at once.', at: '.alloc-total' },
    ],
    run: async ({ page }) => {
      await page.locator('.alloc-badge').first().click();
      return { selector: '.alloc' };
    },
  },
  'memory-kinds': {
    alt: 'Memory, with a label and icon for each kind of moment, filtered by kind',
    steps: [
      { text: 'Pick a kind to see only those moments.', at: '.mem-kind-filter' },
      { text: 'Each kind has its own label and icon, like Decisions.', at: ".mem-map .mem-thought-title:text-is('Decisions')" },
    ],
    run: async ({ page }) => {
      await view(page, 'memory');
      await page.locator('.mem-kind-filter').waitFor();
      return { selector: '.mem-head', pad: 120 };
    },
  },
  'invite-people': {
    alt: 'Invite people: an email address, and the role the person joins as',
    query: 'relay=up',
    run: async ({ page }) => {
      await page.locator('.bar-act').filter({ hasText: 'Invite people' }).click();
      const dialog = page.locator('[role="dialog"][aria-label="Invite people"]');
      await dialog.locator('select.room-role').selectOption('viewer');
      return { selector: await frame(dialog) };
    },
  },
  'task-assignee': {
    alt: 'A task’s panel, with a picker for who it’s assigned to',
    query: 'relay=up',
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .card').first().click();
      const row = page.locator('.drawer select.assignee-pick').locator('xpath=ancestor::*[self::div or self::section][1]');
      return { selector: await frame(row), pad: 120 };
    },
  },
  'account-usage': {
    alt: 'Settings → Accounts, with each account’s usage and monthly spend',
    query: 'accounts&spend=82',
    steps: [
      { text: 'The bar shows how much of the limit is used, and when it resets.', at: '[data-release-frame] .meter .bar' },
      { text: 'Monthly spend shows how close the account is to its cap.', at: '[data-release-frame] .spend' },
    ],
    run: async ({ page }) => {
      const account = (await settings(page, 'Accounts')).locator('.account').first();
      await account.scrollIntoViewIfNeeded();
      return { selector: await frame(account) };
    },
  },
};
