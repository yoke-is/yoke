// How to show each release feature in dev/mock.html, by the demo id its bullet names. A scene
// gets the mock already loaded (with `query` added to its URL), brings the feature on screen,
// and returns the selector to frame. Add one for each new feature bullet before a release.
const view = (page, name) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), name);

/** Marks the element a locator finds as the one to frame, and returns the selector for it. */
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
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
      return { selector: 'main.board' };
    },
  },
  'chat-thread': {
    alt: 'Chat with your team and agents',
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
      return { selector: 'main.chat .thread', pad: 0 };
    },
  },
  listen: {
    alt: 'Listen beside an agent’s reply, to hear it read aloud',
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
    alt: 'The top bar’s count of tasks that need you, stepping through them',
    query: 'needs=3',
    run: async ({ page }) => {
      await page.locator('.review-needs-you').click();
      await page.locator('.review-stepper').waitFor();
      return { selector: '.needs-you-review', pad: 140 };
    },
  },
  'swarm-share': {
    alt: 'Each project’s share of the agents, and the split between them',
    run: async ({ page }) => {
      await page.locator('.alloc-badge').first().click();
      return { selector: '.alloc' };
    },
  },
  'memory-kinds': {
    alt: 'Memory, with a label and icon for each kind of moment, filtered by kind',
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
    run: async ({ page }) => {
      const account = (await settings(page, 'Accounts')).locator('.account').first();
      await account.scrollIntoViewIfNeeded();
      return { selector: await frame(account) };
    },
  },
};
