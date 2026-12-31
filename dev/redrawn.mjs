/** Does `step` again when a redraw replaced the element it was scrolling to or picturing. Unlike a
 *  click or a read, Playwright's scroll and screenshot give up then, and Share and the chat each draw
 *  again a moment after they open. */
export async function redrawn(step) {
  for (let left = 5; ; left--) {
    try {
      return await step();
    } catch (e) {
      if (!left || !/not attached/.test(e.message)) throw e;
    }
  }
}
