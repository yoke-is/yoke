// How to show each release feature in dev/mock.html, by the demo id its bullet names. A scene
// gets the mock already loaded (with `query` added to its URL), brings the feature on screen,
// and returns the selector to frame. Add one for each new feature bullet before a release.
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
};
