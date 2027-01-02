import { joinedIn, channelGoneLine, guestChannels } from "./channelsLogic";
import { describe, expect, it } from "vitest";
import { channelTag, hostOnlyLine, splitChannelTags, GENERAL, ONLY_GENERAL, channelAgent, channelAgentsLine, channelOldLine, channelPeopleLine, cleanChannelName, inChannel, readChannels, waitingByChannel, type ChannelsView } from "./channelsLogic";

const launch = { id: "c-launch", name: "launch", at: 2 };
const design = { id: "c-design", name: "design", at: 3 };
const view: ChannelsView = {
  channels: [...ONLY_GENERAL.channels, launch, design],
  placed: { m2: launch.id, m3: design.id, m5: launch.id, m6: "c-removed" },
};
const turns = [
  { id: "m1" },
  { id: "m2" },
  { id: "m3" },
  { id: "m4", posted: true },
  { id: "m5" },
  { id: "m6" },
];

describe("channels", () => {
  it("keeps thread names, membership and moved state while naming the guest's owner", () => {
    const channels = [...ONLY_GENERAL.channels, { ...launch, joined: ["m-ana"] }, design];
    const result = guestChannels({
      member: "m-ana", host: { name: "  " }, outbox: [{ id: "local", channel: design.id }],
      channels: { ...view, channels, moved: true, threads: { m2: "Launch date" }, names: { "m-rui": "Rui" } },
    })!;
    expect(result.view).toEqual({ ...view, channels, moved: true, threads: { m2: "Launch date" }, placed: { ...view.placed, local: design.id } });
    expect(joinedIn(result.view.channels[1], "m-ana")).toBe(true);
    expect(result.people).toEqual([{ id: "host", label: "the owner" }, { id: "m-rui", label: "Rui" }]);
  });

  it("keeps messages in the channel they were sent in", () => {
    expect(inChannel(turns, view, launch.id).map((t) => t.id)).toEqual(["m2", "m5"]);
    expect(inChannel(turns, view, design.id).map((t) => t.id)).toEqual(["m3"]);
    // Every message is in exactly one channel.
    const all = view.channels.flatMap((c) => inChannel(turns, view, c.id).map((t) => t.id)).sort();
    expect(all).toEqual(turns.map((t) => t.id).sort());
  });

  it("puts unplaced messages, and ones whose channel is gone, in General", () => {
    expect(inChannel(turns, view, GENERAL).map((t) => t.id)).toEqual(["m1", "m4", "m6"]);
  });

  it("keeps what an agent posted unasked in the channel it named", () => {
    const posts = [{ id: "m2", posted: true }, { id: "m4", posted: true }];
    expect(inChannel(posts, view, launch.id).map((t) => t.id)).toEqual(["m2"]);
    expect(inChannel(posts, view, GENERAL).map((t) => t.id)).toEqual(["m4"]);
  });

  it("shows the whole thread in General before channels are read", () => {
    expect(inChannel(turns, ONLY_GENERAL, GENERAL)).toEqual(turns);
  });

  it("counts what waits on the person in each channel", () => {
    const counts = waitingByChannel(turns, view, new Set(["m1", "m2", "m5"]));
    expect(Object.fromEntries(counts)).toEqual({ [GENERAL]: 1, [launch.id]: 2 });
  });

  it("cleans a typed name as the backend keeps it", () => {
    expect(cleanChannelName("  #design   reviews ")).toBe("design reviews");
    expect(cleanChannelName(" ## ")).toBe("");
  });

  it("reads only a channel list that has General", () => {
    expect(readChannels(view)).toEqual(view);
    expect(readChannels({ ...view, threads: { m1: "Launch date", m2: 3 } })).toEqual({ ...view, threads: { m1: "Launch date" } });
    expect(readChannels(undefined)).toBeNull();
    expect(readChannels({})).toBeNull();
    expect(readChannels({ channels: [launch], placed: {} })).toBeNull();
    expect(readChannels({ channels: [...ONLY_GENERAL.channels, { id: 3 }], placed: { m1: 2, m2: launch.id } })).toEqual({ channels: ONLY_GENERAL.channels, placed: { m2: launch.id } });
    expect(readChannels({ channels: ONLY_GENERAL.channels, placed: [] })).toBeNull();
    expect(readChannels({ channels: [...ONLY_GENERAL.channels, launch, { ...launch, name: "again" }], placed: {} })?.channels).toEqual([...ONLY_GENERAL.channels, launch]);
  });

  it("says why the host alone sees an answer, from when that began", () => {
    const v = readChannels({ ...ONLY_GENERAL, host_only: { m1: 50, m2: "soon" } })!;
    expect(v.host_only).toEqual({ m1: 50 });
    const line = "Only you can see this answer: an older Yoke didn't keep who its message was for.";
    expect([hostOnlyLine(v, "m1", 49), hostOnlyLine(v, "m1", 50), hostOnlyLine(v, "m2", 60), hostOnlyLine(ONLY_GENERAL, "m1", 60)]).toEqual([null, line, null, null]);
  });

  it("keeps a channel's chosen agents and names them as the agents panel does", () => {
    const v = readChannels({ channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "marks", at: 1, agents: ["app", 3, "gone"] }], placed: {} })!;
    expect(v.channels[1].agents).toEqual(["app", "gone"]);
    expect(v.channels[0].agents).toBeUndefined();
    expect(channelAgentsLine(v.channels[1], [{ name: "app", label: "App" }])).toBe("App, gone");
    expect(channelAgentsLine(v.channels[0], [])).toBe("");
  });

  it("gives a message naming no one to one of the channel's agents still in the project", () => {
    const cooks = [{ name: "app" }, { name: "rev" }, { name: "ops" }];
    expect(channelAgent(["rev", "ops"], cooks)?.name).toBe("rev");
    expect(channelAgent(["rev", "ops"], cooks, "ops")?.name).toBe("ops");
    // One that asked its question outside the channel doesn't catch what is said in it.
    expect(channelAgent(["rev", "ops"], cooks, "app")?.name).toBe("rev");
    expect(channelAgent(["gone", "ops"], cooks)?.name).toBe("ops");
    expect(channelAgent(["gone"], cooks)).toBeUndefined();
  });

  it("says who a channel is for: nothing for everyone, else you and the people chosen", () => {
    const v = readChannels({ channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "plans", at: 1, people: ["m1", 4, "gone"] }, { id: "c2", name: "me", at: 2, people: [] }], placed: {} })!;
    expect(v.channels[1].people).toEqual(["m1", "gone"]);
    const people = [{ id: "m1", label: "Bo" }];
    expect(channelPeopleLine(v.channels[0], people)).toBeNull();
    expect(channelPeopleLine(v.channels[1], people)).toEqual({ short: "+2", full: "you, Bo and someone who left" });
    expect(channelPeopleLine(v.channels[2], people)).toEqual({ short: "only you", full: "you" });
  });

  it("reads a channel's written name back as that channel, the longest name first", () => {
    const named = [...ONLY_GENERAL.channels, design, { id: "c-dr", name: "Design review", at: 4 }, { id: "c-cpp", name: "c++ (old)", at: 5 }];
    for (const c of named) expect(splitChannelTags(`see ${channelTag(c.name)}, ok`, named)).toEqual([{ text: "see " }, { text: channelTag(c.name), channel: c.id }, { text: ", ok" }]);
    const twin = { id: "c-dr2", name: "design-review", at: 6 };
    expect(splitChannelTags("see #Design-review", [...named, twin])).toEqual([{ text: "see #Design-review" }]);
    expect(splitChannelTags("#design-review.", named).map((r) => r.channel)).toEqual(["c-dr", undefined]);
    for (const plain of ["#designer", "#design-system", "a#design", "pull/#design", "design", "#1627"]) expect(splitChannelTags(plain, named)).toEqual([{ text: plain }]);
  });

  it("names a private channel's people whose Yoke can't read it", () => {
    const people = [{ id: "m1", label: "Bo", old: true }, { id: "m2", label: "Cy", old: true }, { id: "m3", label: "Di" }];
    const of = (...ids: string[]) => channelOldLine({ id: "c", name: "plans", at: 1, people: ids }, people);
    expect(of("m1", "m3")).toBe("Bo can't read this until they open this project in the newest Yoke for Mac.");
    expect(of("m1", "m2")).toBe("Bo and Cy can't read this until they open this project in the newest Yoke for Mac.");
    expect(of("m3")).toBeNull();
    expect(channelOldLine({ id: "c", name: "all", at: 1 }, people)).toBeNull();
  });

  it("names the agents a channel holds that have left the project", () => {
    const cooks = [{ name: "app" }];
    const of = (agents?: string[]) => channelGoneLine({ id: "c", name: "room", at: 1, ...(agents ? { agents } : {}) }, cooks);
    expect(of()).toBeNull();
    expect(of(["app"])).toBeNull();
    expect(of(["app", "dev"])).toBe("dev isn't in this project any more.");
    expect(of(["dev", "app", "rev"])).toBe("dev and rev aren't in this project any more.");
    expect(of(["dev", "rev", "ops"])).toBe("dev, rev and ops aren't in this project any more.");
  });
});

describe("who is in a public channel", () => {
  it("is read from the host's list, and there is no joining a private one or one everyone is in", () => {
    const v = readChannels({ channels: [
      { id: "general", name: "General", at: 0 },
      { id: "c1", name: "engineering", at: 1, joined: ["m1", 4] },
      { id: "c2", name: "old", at: 2, joined: null },
      { id: "c3", name: "plans", at: 3, people: ["m1"], joined: ["m1"] },
    ], placed: {} })!;
    expect(v.channels[1].joined).toEqual(["m1"]);
    expect(v.channels.map((c) => joinedIn(c, "m1"))).toEqual([null, true, null, null]);
    expect(joinedIn(v.channels[1], "m2")).toBe(false);
  });
});
