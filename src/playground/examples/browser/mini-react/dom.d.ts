/**
 * Curated DOM bindings for Titan Mini-React.
 *
 * `titanc` compiles this `.d.ts` file directly into a typed `dom` Titan module
 * and a capability-attenuated reflection manifest — zero handwritten `bindings.js`.
 */

/** Base DOM node for text and element tree reconciliation. */
interface Node {
  /** Text payload of a DOM Text node. */
  nodeValue: string | null;
  /** Current parent node, or `null` when detached. */
  readonly parentNode: Node | null;
  /** Insert `node` before `before` (or append when `before` is `null`). */
  insertBefore(node: Node, before: Node | null): void;
  /** Detach `child` from this parent node. */
  removeChild(child: Node): void;
}

/** DOM Text leaf node. */
interface Text extends Node {}

/** Generic DOM element with attributes and children management. */
interface Element extends Node {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  replaceChildren(): void;
}

/** Mounted HTML element. */
interface HTMLElement extends Element {
  textContent: string | null;
}

/** HTML `<input>` element with live `value`, `checked`, and `disabled` properties. */
declare abstract class HTMLInputElement extends HTMLElement {
  value: string;
  checked: boolean;
  disabled: boolean;
}

/** HTML `<button>` element with live `disabled` property. */
declare abstract class HTMLButtonElement extends HTMLElement {
  disabled: boolean;
}

/** Host Document factory for elements and text nodes. */
interface Document {
  /**
   * Create an HTML element with DOM event observation and `preventDefault` rights.
   * @titan-caps domObserve domPrevent
   */
  createElement(tag: string): HTMLElement;
  /** Create a DOM Text node initialized to `content`. */
  createTextNode(content: string): Text;
}

/**
 * Preview stage root container supplied by the playground host.
 * @titan-root roots.root
 */
declare const root: HTMLElement;

/**
 * Ambient browser Document.
 * @titan-root globalThis.document
 */
declare const doc: Document;
