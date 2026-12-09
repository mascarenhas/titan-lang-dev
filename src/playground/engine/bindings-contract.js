// Shared host-bindings normalization contract used by both the opaque preview
// frame (`preview-frame.js`) and exported standalone ZIPs (`bundle.ts`).
// Keeps custom-only, generated-only, and mixed `.d.ts` + `bindings.js`
// validation, envelope handling, and duplicate-reflection rejection identical.

export function resolveHostBindings(genMod, customMod, host, providerMods = [], providerRoots = {}) {
  const ENVELOPE = Symbol.for('titan.browser.bindingsEnvelope');
  const isPlainMap = value => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  };

  let composeFn = null;
  const parts = [];

  if (Array.isArray(providerMods)) {
    for (const mod of providerMods) {
      if (!mod) continue;
      if (typeof mod.createGenerated !== 'function' || typeof mod.composeBindings !== 'function') {
        throw new Error('provider bindings module is missing createGenerated / composeBindings');
      }
      composeFn ??= mod.composeBindings;
      const allowAmbient = Array.isArray(mod.requestedGlobalAnchors) ? mod.requestedGlobalAnchors : [];
      parts.push(mod.createGenerated(providerRoots, { allowAmbient }));
    }
  }

  let hasGenerated = false;
  if (genMod !== null && genMod !== undefined) {
    if (typeof genMod.createGenerated !== 'function' || typeof genMod.composeBindings !== 'function') {
      throw new Error('generated bindings module is missing createGenerated / composeBindings');
    }
    composeFn ??= genMod.composeBindings;
    parts.push(genMod.createGenerated(host, { allowAmbient: true }));
    hasGenerated = true;
  }
  let customBindings;
  let customReflection;
  if (customMod !== null && customMod !== undefined) {
    if (typeof customMod.default !== 'function') {
      throw new Error('bindings.js must export default function createBindings(host)');
    }
    customBindings = customMod.default(host);
    if (!isPlainMap(customBindings)) {
      throw new Error('createBindings(host) must return a plain object of bindings');
    }
    if (typeof customMod.createReflection === 'function') {
      customReflection = customMod.createReflection(host);
    } else if (customMod.reflection !== undefined) {
      customReflection = customMod.reflection;
    }
  }

  if (parts.length > 0 && composeFn !== null) {
    const composed = composeFn(parts.length === 1 ? parts[0] : parts, customBindings, customReflection);
    return { bindings: composed.bindings, reflection: composed.reflection, hasGenerated: hasGenerated || parts.length > 0 };
  }

  if (customBindings !== undefined) {
    if (customBindings[ENVELOPE] === true) {
      if (customReflection !== undefined) {
        throw new Error('bindings.js: pass reflection either inside bindingsEnvelope() or as a named export, not both');
      }
      const inner = customBindings.bindings === undefined ? {} : customBindings.bindings;
      if (!isPlainMap(inner)) {
        throw new Error('bindings.js: bindingsEnvelope().bindings must be a plain object');
      }
      return { bindings: inner, reflection: customBindings.reflection, hasGenerated: false };
    }
    return { bindings: customBindings, reflection: customReflection, hasGenerated: false };
  }

  return { bindings: {}, reflection: undefined, hasGenerated: false };
}
