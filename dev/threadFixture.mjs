// The long seeded thread the chat scroll checks read: 150 messages of several paragraphs,
// the even ones asked and the odd ones posted, then questions still waiting for their answer, which the checks record later.
export const ID = '01SEEDLOCAL';
export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Seed the mock's thread before the page loads. The waiting questions are recent, so the app
 *  polls for their answers. With `answered`, so is each of the 150 asked: a new event adds nothing
 *  under an old question. */
export async function seedThread(page, waiting, { answered = false } = {}) {
  const events = [
    ...Array.from({ length: 150 }, (_, i) => {
      const text = `Question ${i}\n\nAnswer ${i}, first paragraph.\n\nAnswer ${i}, second paragraph.\n\nAnswer ${i}, third paragraph.`;
      return i % 2
        ? { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text }
        : { type: 'sent', id: `q${i}`, at: 1_001 + i * 10, to: ID, label: 'Concierge', text };
    }),
    ...(answered ? Array.from({ length: 75 }, (_, i) => ({ type: 'reply', id: `q${2 * i}`, at: 1_002 + i * 20, file: `q${2 * i}.md`, seq: null, is_final: true, text: `Answered ${2 * i}.` })) : []),
    ...waiting.map((id, i) => ({ type: 'sent', id, at: 3_000 + i, to: ID, label: 'Concierge', text: `Still waiting ${i}` })),
  ];
  await page.addInitScript(([key, events, waiting]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(key, JSON.stringify(events.map((e) => (waiting.includes(e.id) ? { ...e, at: Date.now() } : e))));
  }, [`yoke-mock-thread-${ID}`, events, waiting]);
}

/** Run `fn` with one of the app's modules, for a step that redraws a lot. An `await import()` inside
 *  `page.evaluate` leaves a promise waiting through the redraw, which Chromium can garbage-collect:
 *  the step runs to its end, but Playwright reports "Execution context was destroyed, most likely
 *  because of a navigation". Here the module is loaded first, and `fn` must not return a promise.
 *  Resolves with what `fn` returned. */
export const inApp = async (page, module, fn, arg) => {
  const loaded = await page.evaluateHandle((path) => import(path), module);
  return loaded.evaluate(fn, arg);
};

/** Record a thread event as the app would, which redraws the thread. */
export const record = (page, event) => page.evaluate(async ([id, event]) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event }); }, [ID, event]);

/** Open the thread that holds the newest message saying `text`, where a message's answers are, once it has come. */
export async function openReplies(page, text) {
  const open = () => page.evaluate(async (text) => {
    const [{ chat }, { selectedProject, render }, { openThreadOf }] = await Promise.all([import('/src/chat.ts'), import('/src/app.ts'), import('/src/components/chatView.ts')]);
    const p = selectedProject();
    const said = p && chat.threads.get(p.id)?.findLast((e) => e.text?.includes(text));
    if (!said || !openThreadOf(p, said.id)) return false;
    render();
    return true;
  }, text).catch((e) => {
    // The dev server can reload the page as it starts.
    if (!/context was destroyed/.test(e.message)) throw e;
    return false;
  });
  for (let i = 0; !(await open()); i++) {
    if (i >= 60) throw new Error(`no message with a thread says ${JSON.stringify(text)}`);
    await page.waitForTimeout(500);
  }
  const panel = page.locator('.thread-panel');
  await panel.waitFor();
  return panel;
}

export const closeReplies = async (page) => {
  await page.locator('.thread-panel').getByRole('button', { name: 'Close' }).click();
  await page.locator('.thread-panel').waitFor({ state: 'detached' });
};
