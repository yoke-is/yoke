/** iOS draws its keyboard over the page rather than shrinking it: the page takes the height left
 *  above it (`--seen` in shell.css), so the message box and Send stay in sight. */
export function fitAboveKeyboard(seen = window.visualViewport) {
  seen?.addEventListener("resize", () => {
    // Zooming in with two fingers leaves less in sight too, with no keyboard.
    const covered = seen.scale <= 1.01 && window.innerHeight - seen.height > 100;
    const root = document.documentElement;
    const was = root.classList.contains("keyboard");
    root.classList.toggle("keyboard", covered);
    if (covered) root.style.setProperty("--seen", `${seen.height}px`);
    else root.style.removeProperty("--seen");
    // iOS scrolls the page to the box itself, which would push the header off the top.
    if (covered || was) window.scrollTo(0, 0);
  });
}
