// The example gallery: a popover from the serif example title, one column per
// category, each entry naming what it teaches and linking its Book chapter.
import { copy } from "../content/copy";
import type { ExampleDefinition } from "../types";
import { el } from "./dom";
import { bindPopover, type Popover } from "./popover";

const CATEGORIES: ExampleDefinition["category"][] = ["Language", "Runtime", "Browser"];

export interface GalleryController extends Popover {
  select(slug: string | null): void;
  setModified(slugs: ReadonlySet<string>): void;
}

export function createGallery(
  popover: HTMLElement,
  trigger: HTMLButtonElement,
  examples: readonly ExampleDefinition[],
  choose: (example: ExampleDefinition) => void,
): GalleryController {
  const items = new Map<string, HTMLElement>();
  const disclosure = bindPopover(popover, trigger, () =>
    popover.querySelector<HTMLElement>("li[aria-current] .pg-gallery-pick, .pg-gallery-pick")?.focus(),
  );
  const columns = CATEGORIES.map((category) => {
    const group = examples.filter((candidate) => candidate.category === category);
    const list = el("ul", {});
    for (const example of group) {
      const badge = el("em", { class: "pg-gallery-badge", hidden: "" }, copy.gallery.edited);
      const pick = el(
        "button",
        { type: "button", class: "pg-gallery-pick" },
        el("b", {}, example.title, badge),
        el("span", {}, example.summary),
      );
      pick.addEventListener("click", () => {
        disclosure.close();
        choose(example);
      });
      const item = el(
        "li",
        {},
        pick,
        el("a", { class: "pg-gallery-book", href: example.bookLink }, `${copy.gallery.openBook} ↗`),
      );
      items.set(example.slug, item);
      list.append(item);
    }
    return el(
      "div",
      { class: group.length > 4 ? "pg-gallery-col pg-gallery-col--wide" : "pg-gallery-col" },
      el("h4", { class: "pg-kicker" }, category),
      list,
    );
  });
  popover.replaceChildren(
    el("div", { class: "pg-gallery-grid" }, ...columns),
    el("div", { class: "pg-gallery-foot" }, copy.gallery.footnote),
  );

  return {
    ...disclosure,
    select(slug) {
      for (const [key, item] of items) item.toggleAttribute("aria-current", key === slug);
    },
    setModified(slugs) {
      for (const [key, item] of items) {
        const modified = slugs.has(key);
        item.toggleAttribute("data-modified", modified);
        const badge = item.querySelector<HTMLElement>(".pg-gallery-badge");
        if (badge) badge.hidden = !modified;
      }
    },
  };
}
