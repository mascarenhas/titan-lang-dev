// Titan Mini-React — Thin primitive-only browser bindings (12 raw DOM primitives).
// Titan owns CSS, shell layout, VNode diffing, property reconciliation, hooks, and event projection.

export default function createBindings(host) {
  const { root, signal } = host;

  return {
    // DOM (11)
    dom_root() { return root; },
    dom_element(tag) { return document.createElement(tag); },
    dom_text(s) { return document.createTextNode(s); },
    dom_set_text(node, s) { node.nodeValue = s; },
    dom_set_attr(node, k, v) { node.setAttribute(k, v); },
    dom_remove_attr(node, k) { node.removeAttribute(k); },
    dom_set_prop_str(node, k, v) { node[k] = v; },
    dom_set_prop_bool(node, k, v) { node[k] = Boolean(v); },
    dom_insert(parent, node, before) { parent.insertBefore(node, before ?? null); },
    dom_remove(parent, node) { if (node.parentNode === parent) parent.removeChild(node); },
    dom_clear(node) { node.replaceChildren(); },

    // Raw Listener (1)
    dom_event(node, type, preventDefault) {
      return {
        kind: "listener",
        subscribe(emit) {
          if (signal.aborted) return () => {};
          let active = true;
          const fn = (ev) => {
            if (!active || signal.aborted) return;
            if (preventDefault) ev.preventDefault();
            const target = ev.target;
            emit(
              ev.type,
              typeof ev.key === "string" ? ev.key : "",
              target && typeof target.value === "string" ? target.value : "",
              Boolean(target && target.checked)
            );
          };
          const unregister = () => {
            if (!active) return;
            active = false;
            node.removeEventListener(type, fn);
            signal.removeEventListener("abort", unregister);
          };
          node.addEventListener(type, fn);
          signal.addEventListener("abort", unregister, { once: true });
          return unregister;
        },
      };
    },
  };
}
