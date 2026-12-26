import { expect, it } from "vitest";
import { namesHelp } from "./help";

// The same names as `only_a_name_whose_handle_is_help_is_refused` in src-tauri/src/preamble.rs.
it("knows a name whose handle is help", () => {
  for (const name of ["help", "Help", "HELP", " Help ", "Help!", "-help-", "help_"]) expect(namesHelp(name), name).toBe(true);
  for (const name of ["helper", "Help desk", "help-2", "myhelp", "he-lp", "hel", ""]) expect(namesHelp(name), name).toBe(false);
});
