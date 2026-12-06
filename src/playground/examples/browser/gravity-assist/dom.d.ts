/**
 * Curated DOM bindings for the 3D Gravity Assist Simulator.
 *
 * Shared across `hud.titan`, `scene.titan`, `main.titan`, and cross-referenced
 * by `three.d.ts` (`HTMLCanvasElement` in `WebGLRendererParameters`).
 */

/** Options for `HTMLElement.focus`. @titan-options */
interface FocusOptions {
  preventScroll?: boolean;
}

/** Inline style declaration on a mounted element. */
interface CSSStyleDeclaration {
  cssText: string;
}

/** Mounted HTML element with `inert`, attributes, and zero-handle `style.cssText` setter. */
interface HTMLElement {
  textContent: string | null;
  inert: boolean;
  readonly style: CSSStyleDeclaration;
  /**
   * Assign `el.style.cssText` in one bridge call without retaining a `CSSStyleDeclaration` handle.
   * @titan-path set style.cssText
   */
  setCssText(css: string): void;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  append(node: HTMLElement): void;
  prepend(node: HTMLElement): void;
  remove(): void;
  focus(options?: FocusOptions): void;
}

/** HTML `<input>` element for range sliders. */
declare abstract class HTMLInputElement extends HTMLElement {
  value: string;
}

/** HTML `<canvas>` element bound to the Three.js WebGLRenderer. */
interface HTMLCanvasElement extends HTMLElement {}

/** Host Document factory. */
interface Document {
  /**
   * Create a DOM element with event observation and `preventDefault` rights.
   * @titan-caps domObserve domPrevent
   */
  createElement(tag: string): HTMLElement;
  /**
   * Create an `<input>` element with event observation and `preventDefault` rights.
   * @titan-rename create_input
   * @titan-caps domObserve domPrevent
   */
  createElement(tag: "input"): HTMLInputElement;
}

/** Result of `window.matchMedia(...)`. */
interface MediaQueryList {
  readonly matches: boolean;
}

/** Browser Window global (WebIDL `[Global=Window]` own method). */
interface Window {
  /** @titan-own */
  matchMedia(query: string): MediaQueryList;
}

/**
 * Preview stage root container supplied by the playground host.
 * @titan-root roots.root
 */
declare const root: HTMLElement;

/**
 * Preview `<canvas>` supplied by the playground host.
 * @titan-root roots.canvas
 * @titan-caps domObserve domPrevent
 */
declare const canvas: HTMLCanvasElement;

/**
 * Ambient browser Document for element creation and `visibilitychange` events.
 * @titan-root globalThis.document
 * @titan-caps domObserve
 */
declare const doc: Document;

/**
 * Ambient browser Window for keyboard, blur, and reduced-motion queries.
 * @titan-root globalThis.window
 * @titan-caps domObserve domPrevent domExtract
 */
declare const win: Window;
