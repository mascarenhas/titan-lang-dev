// Huygens Landing on Titan — Thin primitive-only browser bindings (29 raw primitives).
// Titan owns pixel-art surfaces, physics, particle pool, HUD, CSS, and input policy.

export default function createBindings(host) {
  const { root, canvas, signal } = host;

  function listen(subscribe) {
    return {
      kind: "listener",
      subscribe(emit) {
        if (signal.aborted) return () => {};
        let active = true, stop = () => {};
        const unregister = () => {
          if (!active) return;
          active = false;
          signal.removeEventListener("abort", unregister);
          stop();
        };
        stop = subscribe((...args) => { if (active && !signal.aborted) emit(...args); });
        signal.addEventListener("abort", unregister, { once: true });
        return unregister;
      },
    };
  }

  return {
    // Host & DOM (11)
    host_root() { return root; },
    host_canvas() { return canvas; },
    host_reduced_motion() {
      return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
    },
    dom_create(tag) { return document.createElement(tag); },
    dom_set_text(el, s) { el.textContent = s; },
    dom_set_attr(el, k, v) { el.setAttribute(k, v); },
    dom_set_css(el, css) { el.style.cssText = css; },
    dom_append(parent, child) { parent.append(child); },
    dom_prepend(parent, child) { parent.prepend(child); },
    dom_remove(el) { el.remove(); },
    dom_focus(el) { el.focus({ preventScroll: true }); },

    // Canvas 2D (13)
    canvas_get_2d(c, alpha) { return c.getContext("2d", { alpha: Boolean(alpha) }); },
    canvas_set_size(c, w, h) { c.width = Number(w); c.height = Number(h); },
    canvas_from_rgba(w, h, rgba) {
      const iw = Number(w), ih = Number(h), c = document.createElement("canvas");
      c.width = iw; c.height = ih;
      const bytes = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
      c.getContext("2d").putImageData(new ImageData(bytes, iw, ih), 0, 0);
      return c;
    },
    ctx_set_smoothing(ctx, on) { ctx.imageSmoothingEnabled = Boolean(on); },
    ctx_save(ctx) { ctx.save(); },
    ctx_restore(ctx) { ctx.restore(); },
    ctx_transform_pose(ctx, x, y, angleRad) { ctx.translate(x, y); ctx.rotate(angleRad); },
    ctx_draw_image(ctx, img, dx, dy, dw, dh) {
      if (dw == null || dh == null) ctx.drawImage(img, dx, dy); else ctx.drawImage(img, dx, dy, dw, dh);
    },
    ctx_fill_style_alpha(ctx, color, alpha) { ctx.fillStyle = color; ctx.globalAlpha = alpha; },
    ctx_fill_rect(ctx, x, y, w, h) { ctx.fillRect(x, y, w, h); },
    ctx_stroke_line(ctx, x1, y1, x2, y2, color, width) {
      ctx.strokeStyle = color; ctx.lineWidth = width;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    },
    ctx_fill_circle(ctx, x, y, r, color) {
      ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    },
    ctx_fill_text(ctx, text, x, y, color, font, align) {
      ctx.fillStyle = color; ctx.font = font; ctx.textAlign = align || "left"; ctx.fillText(text, x, y);
    },

    // Raw Listeners (5)
    on_raf() {
      return listen((emit) => {
        let id = 0, alive = true;
        const tick = (now) => { if (!alive) return; emit(now); if (alive) id = requestAnimationFrame(tick); };
        id = requestAnimationFrame(tick);
        return () => { alive = false; if (id) cancelAnimationFrame(id); id = 0; };
      });
    },
    on_window_key(preventCodesCsv, ignoreSelector) {
      const prevent = new Set(preventCodesCsv ? String(preventCodesCsv).split(",").filter(Boolean) : []);
      const sel = ignoreSelector || "";
      return listen((emit) => {
        const fn = (e) => {
          const el = e.target instanceof Element ? e.target : null;
          const ignored = Boolean(sel && el?.closest(sel));
          if (!ignored && prevent.has(e.code)) e.preventDefault();
          emit(e.type, e.code || "", e.key || "", Boolean(e.repeat), Boolean(e.shiftKey), el ? el.tagName : "", ignored);
        };
        window.addEventListener("keydown", fn); window.addEventListener("keyup", fn);
        return () => { window.removeEventListener("keydown", fn); window.removeEventListener("keyup", fn); };
      });
    },
    on_pointer(el, trackMove, preventDefault) {
      const types = trackMove
        ? ["pointerdown", "pointermove", "pointerup", "pointerleave", "pointercancel"]
        : ["pointerdown", "pointerup", "pointerleave", "pointercancel"];
      return listen((emit) => {
        const fn = (e) => {
          if (preventDefault && (e.type === "pointerdown" || e.type === "pointermove")) e.preventDefault();
          emit(e.type, BigInt(Math.trunc(e.button || 0)), e.clientX ?? 0, e.clientY ?? 0, BigInt(Math.trunc(e.pointerId || 0)));
        };
        for (const t of types) el.addEventListener(t, fn);
        return () => { for (const t of types) el.removeEventListener(t, fn); };
      });
    },
    on_click(el) {
      return listen((emit) => {
        const fn = (e) => emit(BigInt(Math.trunc(e.detail || 0)));
        el.addEventListener("click", fn);
        return () => el.removeEventListener("click", fn);
      });
    },
    on_focus_loss() {
      return listen((emit) => {
        const onBlur = () => emit(), onVis = () => { if (document.hidden) emit(); };
        window.addEventListener("blur", onBlur); document.addEventListener("visibilitychange", onVis);
        return () => { window.removeEventListener("blur", onBlur); document.removeEventListener("visibilitychange", onVis); };
      });
    },
  };
}
