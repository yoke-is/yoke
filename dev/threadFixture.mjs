// The long seeded thread the chat scroll checks read: 150 answered questions with two-paragraph
// answers, then questions still waiting for their answer, which the checks record later.
export const ID = '01SEEDLOCAL';
export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Seed the mock's thread before the page loads. The waiting questions are recent, so the app
 *  polls for their answers. */
export async function seedThread(page, waiting) {
  const events = [
    ...Array.from({ length: 150 }, (_, i) => [
      { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: ID, label: 'Concierge', text: `Question ${i}` },
      { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}, first paragraph.\n\nAnswer ${i}, second paragraph.` },
    ]).flat(),
    ...waiting.map((id, i) => ({ type: 'sent', id, at: 3_000 + i, to: ID, label: 'Concierge', text: `Still waiting ${i}` })),
  ];
  await page.addInitScript(([key, events, waiting]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(key, JSON.stringify(events.map((e) => (waiting.includes(e.id) ? { ...e, at: Date.now() } : e))));
  }, [`yoke-mock-thread-${ID}`, events, waiting]);
}

/** Record a thread event as the app would, which redraws the thread. */
export const record = (page, event) => page.evaluate(async ([id, event]) => { const { call } = await import('/src/app.ts'); await call('chat_record', { id, event }); }, [ID, event]);
