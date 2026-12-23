import { describe, expect, it } from "vitest";
import { personFacts } from "./personLogic";

const sam = { id: "m1", name: "Sam", photo: "https://img.clerk.com/sam", admitted: true, role: "owner", ring: "#0284c7" };

describe("personFacts", () => {
  it("names the host as the project's Owner, with the photo the room gave", () => {
    expect(personFacts({ name: "", role: "host" }, null, { name: "DROdio", photo: "https://img.clerk.com/d", ring: "#7c3aed", id: "u1" }))
      .toEqual({ name: "DROdio", role: "Owner, runs this project", photo: "https://img.clerk.com/d", ring: "#7c3aed", id: "u1", note: null });
    expect(personFacts({ name: "", role: "host" }, null, null)).toMatchObject({ name: "Owner", photo: null });
  });

  it("gives an invited person's role and photo from the room's members", () => {
    expect(personFacts({ id: "m1", name: "Sam B", role: "guest" }, [sam], null))
      .toEqual({ name: "Sam", role: "Owner, invited", photo: "https://img.clerk.com/sam", ring: "#0284c7", id: "m1", note: null });
    expect(personFacts({ id: "m1", name: "Sam", role: "guest" }, [{ ...sam, role: "viewer", admitted: false }], null))
      .toMatchObject({ role: "Viewer, invited", note: "Waiting to be let in." });
  });

  it("says only what is known when the member list is missing or no longer has them", () => {
    expect(personFacts({ id: "m9", name: "Ann", role: "guest" }, null, null)).toEqual({ name: "Ann", role: "Invited", photo: null, id: "m9", note: null });
    expect(personFacts({ id: "m9", name: "Ann", role: "guest" }, [sam], null)).toMatchObject({ role: "Invited", note: "No longer in this project." });
  });
});
