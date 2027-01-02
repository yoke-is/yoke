// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { Pin, User } from "lucide";
import { filterControl, type Filter } from "./filterMenu";

const press = (el: Element | null) => (el as HTMLElement).click();
const names = () => [...document.querySelectorAll(".filter-menu .filter-name")].map((e) => e.textContent);

it("is an icon until pressed, reads its filters only then, and lists those on before the rest", () => {
  const on = new Set(["b"]);
  const draw = () => document.body.replaceChildren(document.createElement("p"), filterControl("x", on.size, filters, () => { on.clear(); draw(); }));
  const flag = (key: string, label: string): Filter => ({ key, label, icon: Pin, on: on.has(key), press: () => { if (!on.delete(key)) on.add(key); draw(); } });
  const from = vi.fn();
  const filters = vi.fn((): Filter[] => [flag("a", "First"), flag("b", "Second"), { key: "c", label: "From", icon: User, on: false, options: [{ key: "l", label: "Lena", on: false, press: from }, { key: "m", label: "Marcus", on: false, press: () => {} }] }]);
  const opener = () => document.querySelector(".filter-open")!;
  draw();
  expect(filters).not.toHaveBeenCalled();
  expect(opener().getAttribute("aria-label")).toBe("Filter, 1 on");
  expect(document.querySelector(".filter-count")!.textContent).toBe("1");

  press(opener());
  expect(opener().getAttribute("aria-expanded")).toBe("true");
  expect(names()).toEqual(["Second", "First", "From"]);

  // Stays open over a press, which the view answers by drawing everything again.
  press([...document.querySelectorAll(".filter-row")].find((r) => r.textContent === "First")!);
  expect(names()).toEqual(["First", "Second", "From"]);
  press(document.querySelector(".filter-clear"));
  expect(document.querySelector(".filter-count")).toBeNull();
  expect(opener().getAttribute("aria-label")).toBe("Filter");
  expect(document.querySelector(".filter-clear")).toBeNull();

  // One with several values lists them, and comes back once one is picked.
  press([...document.querySelectorAll(".filter-row")].at(-1)!);
  expect(names()).toEqual(["Lena", "Marcus"]);
  press(document.querySelector(".filter-row"));
  expect(from).toHaveBeenCalledOnce();

  press(document.querySelector("p"));
  expect(document.querySelector(".filter-menu")).toBeNull();
  expect(opener().getAttribute("aria-expanded")).toBe("false");
});
