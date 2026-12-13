// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { phoneSection } from "./phone";

const flush = () => new Promise((r) => setTimeout(r, 0));

function fake(devices = [{ id: "0123456789abcdef", name: "iPhone 16 Pro", env: "production", created: 1 }]) {
  return vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "phone_devices") return devices;
    if (cmd === "phone_pair") return { link: "yoke://pair/r#k=secret&r=https://relay", svg: "<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>" };
    if (cmd === "phone_unpair") {
      devices = devices.filter((d) => d.id !== args?.device);
      return null;
    }
    throw new Error(cmd);
  });
}

describe("Your phone", () => {
  it("shows the pairing code as an image, never as markup, and not the link's key as text", async () => {
    const call = fake([]);
    const el = phoneSection(call as never);
    await flush();
    el.querySelector<HTMLButtonElement>("button.primary")!.click();
    await flush();
    const img = el.querySelector<HTMLImageElement>("img.phone-qr")!;
    expect(img.src.startsWith("data:image/svg+xml")).toBe(true);
    expect(el.querySelector("svg, script")).toBeNull();
    expect(el.textContent).not.toContain("secret");
  });

  it("lists paired phones and unpairs one", async () => {
    const call = fake();
    const el = phoneSection(call as never);
    await flush();
    expect(el.querySelector(".phone-list")!.textContent).toContain("iPhone 16 Pro");
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Unpair")!.click();
    await flush();
    await flush();
    expect(call).toHaveBeenCalledWith("phone_unpair", { device: "0123456789abcdef" });
    expect(el.querySelector(".phone-list")).toBeNull();
    expect(el.textContent).toContain("won't get alerts");
  });

  it("says why pairing failed", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "phone_devices") return [];
      throw { kind: "failed", message: "Sign in first to pair a phone." };
    });
    const el = phoneSection(call as never);
    await flush();
    el.querySelector<HTMLButtonElement>("button.primary")!.click();
    await flush();
    expect(el.textContent).toContain("Sign in first to pair a phone.");
  });
});
