/**
 * Curated Canvas 2D and DOM bindings for Huygens Landing on Titan.
 *
 * Compiled directly by `titanc` into a typed `canvas` module + reflection
 * manifest; pixel-art surfaces upload through `browser.image_data_from_rgba`
 * and events use `browser.listen_raf` / `browser.listen_dom_events`.
 */

/** Options for `HTMLElement.focus`. @titan-options */
interface FocusOptions {
  preventScroll?: boolean;
}

/** Options for `HTMLCanvasElement.getContext("2d", options)`. @titan-options */
interface CanvasRenderingContext2DSettings {
  alpha?: boolean;
}

/** Inline style declaration on a mounted element. */
interface CSSStyleDeclaration {
  cssText: string;
}

/** Mounted HTML element. */
interface HTMLElement {
  textContent: string | null;
  readonly style: CSSStyleDeclaration;
  /**
   * Assign `el.style.cssText` in one bridge call without retaining a `CSSStyleDeclaration` handle.
   * @titan-path set style.cssText
   */
  setCssText(css: string): void;
  setAttribute(name: string, value: string): void;
  append(node: HTMLElement): void;
  prepend(node: HTMLElement): void;
  remove(): void;
  focus(options?: FocusOptions): void;
}

/** 2D canvas drawing context. */
interface CanvasRenderingContext2D {
  imageSmoothingEnabled: boolean;
  fillStyle: string;
  strokeStyle: string;
  globalAlpha: number;
  lineWidth: number;
  font: string;
  textAlign: string;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  putImageData(imageData: ImageData, dx: TitanInt, dy: TitanInt): void;
  /**
   * Blit an offscreen canvas at `(dx, dy)` at native size.
   * @titan-rename draw_image
   */
  drawImage(image: HTMLCanvasElement, dx: number, dy: number): void;
  /**
   * Blit an offscreen canvas scaled to `(dw, dh)`.
   * @titan-rename draw_image_scaled
   */
  drawImage(image: HTMLCanvasElement, dx: number, dy: number, dw: number, dh: number): void;
}

/** HTML `<canvas>` element. */
interface HTMLCanvasElement extends HTMLElement {
  width: TitanInt;
  height: TitanInt;
  /**
   * Acquire a 2D rendering context.
   * @titan-rename get_context_2d
   */
  getContext(contextId: "2d", options?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D | null;
}

/** Host Document factory. */
interface Document {
  /**
   * Create a DOM element with event observation and `preventDefault` rights.
   * @titan-caps domObserve domPrevent
   */
  createElement(tag: string): HTMLElement;
  /**
   * Create an offscreen `<canvas>` element for procedural pixel-art sprites.
   * @titan-rename create_canvas
   * @titan-caps domObserve domPrevent
   */
  createElement(tag: "canvas"): HTMLCanvasElement;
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
declare const stageCanvas: HTMLCanvasElement;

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
