// 3D Gravity Assist Simulator — Thin raw Three.js + DOM/event primitive bridge.
// All orbital physics, procedural RGBA textures, scene construction, camera orbit,
// HUD layout/styles, controls, and resource disposal live in Titan modules.

import * as THREE from "three";

const toF32 = (bytes, count) => bytes.byteOffset % 4 === 0
  ? new Float32Array(bytes.buffer, bytes.byteOffset, count)
  : new Float32Array(bytes.slice(0, count * 4).buffer);

export default function createBindings(host) {
  const { root, canvas, signal } = host;

  function listen(attach) {
    return {
      kind: "listener",
      subscribe(emit) {
        let active = true;
        const alive = () => active && !signal.aborted;
        const detach = attach(emit, alive);
        const off = () => {
          if (!active) return;
          active = false;
          signal.removeEventListener("abort", off);
          detach();
        };
        signal.addEventListener("abort", off, { once: true });
        return off;
      },
    };
  }

  return {
    // Host & DOM (13)
    host_root: () => root,
    host_canvas: () => canvas,
    host_reduced_motion: () =>
      Boolean(typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches),
    dom_create: (tag) => document.createElement(tag),
    dom_set_text(el, s) { el.textContent = s; },
    dom_set_attr(el, k, v) { v == null ? el.removeAttribute(k) : el.setAttribute(k, v); },
    dom_set_prop_str(el, k, v) { el[k] = v; },
    dom_set_prop_bool(el, k, v) { el[k] = Boolean(v); },
    dom_set_css(el, css) { el.style.cssText = css; },
    dom_append(parent, child) { parent.appendChild(child); },
    dom_prepend(parent, child) { parent.prepend(child); },
    dom_remove(el) { el.remove(); },
    dom_focus(el) { el.focus({ preventScroll: true }); },

    // Three.js Core, Camera, Lights & Textures (13)
    webgl_renderer(canvasEl, w, h, clearHex) {
      const r = new THREE.WebGLRenderer({ canvas: canvasEl, antialias: true, alpha: false });
      r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      r.setSize(Number(w), Number(h), false);
      r.setClearColor(Number(clearHex), 1);
      return r;
    },
    webgl_set_size(r, w, h) { r.setSize(Number(w), Number(h), false); },
    webgl_render(r, scene, cam) { r.render(scene, cam); },
    webgl_dispose(r) { r.dispose(); },
    scene_new: () => new THREE.Scene(),
    group_new: () => new THREE.Group(),
    camera_perspective: (fov, aspect, near, far) => new THREE.PerspectiveCamera(fov, aspect, near, far),
    camera_set_aspect(cam, aspect) { cam.aspect = aspect; cam.updateProjectionMatrix(); },
    light_ambient: (hex, intensity) => new THREE.AmbientLight(Number(hex), intensity),
    light_directional: (hex, intensity) => new THREE.DirectionalLight(Number(hex), intensity),
    light_point: (hex, intensity, dist) => new THREE.PointLight(Number(hex), intensity, dist),
    texture_rgba(w, h, bytes, repeatX) {
      const tex = new THREE.DataTexture(new Uint8Array(bytes), Number(w), Number(h), THREE.RGBAFormat);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.magFilter = tex.minFilter = THREE.LinearFilter;
      tex.wrapS = repeatX ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      return tex;
    },
    texture_dispose(tex) { tex.dispose(); },

    // Three.js Object3D (8)
    obj_add(parent, child) { parent.add(child); },
    obj_remove(parent, child) { parent.remove(child); },
    obj_set_pos(obj, x, y, z) { obj.position.set(x, y, z); },
    obj_set_rot(obj, x, y, z) { obj.rotation.set(x, y, z); },
    obj_set_scale(obj, x, y, z) { obj.scale.set(x, y, z); },
    obj_set_visible(obj, on) { obj.visible = Boolean(on); },
    obj_set_frustum_culled(obj, on) { obj.frustumCulled = Boolean(on); },
    obj_look_at(obj, x, y, z) { obj.lookAt(x, y, z); },

    // Three.js Geometries (10)
    geom_sphere: (r, wSeg, hSeg) => new THREE.SphereGeometry(r, Number(wSeg), Number(hSeg)),
    geom_cylinder: (rTop, rBot, h, segs) => new THREE.CylinderGeometry(rTop, rBot, h, Number(segs)),
    geom_cone: (r, h, segs, openEnded) => new THREE.ConeGeometry(r, h, Number(segs), 1, Boolean(openEnded)),
    geom_torus: (r, tube, radSeg, tubSeg) => new THREE.TorusGeometry(r, tube, Number(radSeg), Number(tubSeg)),
    geom_ring: (innerR, outerR, segs) => new THREE.RingGeometry(innerR, outerR, Number(segs), 1),
    geom_buffer_new(maxVerts, hasColors) {
      const n = Number(maxVerts), g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
      if (hasColors) g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
      return g;
    },
    geom_buffer_set_uv(geom, f32Bytes) {
      const src = toF32(f32Bytes, f32Bytes.byteLength >> 2), uv = geom.attributes.uv;
      if (!uv || uv.array.length !== src.length) {
        geom.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(src), 2));
      } else { uv.array.set(src); uv.needsUpdate = true; }
    },
    geom_buffer_write(geom, startVert, countVerts, posF32Bytes, colF32BytesOrNull) {
      const s = Number(startVert), c = Number(countVerts), pos = geom.attributes.position;
      if (!Number.isInteger(s) || !Number.isInteger(c) || s < 0 || c < 0 || s + c > pos.count) {
        throw new RangeError(`geom_buffer_write out of range: start=${s} count=${c} max=${pos.count}`);
      }
      if (c === 0) return;
      if (posF32Bytes.byteLength < c * 12) throw new RangeError("posF32Bytes too short");
      pos.array.set(toF32(posF32Bytes, c * 3), s * 3);
      pos.addUpdateRange(s * 3, c * 3);
      pos.needsUpdate = true;
      if (colF32BytesOrNull != null && geom.attributes.color) {
        if (colF32BytesOrNull.byteLength < c * 12) throw new RangeError("colF32Bytes too short");
        const col = geom.attributes.color;
        col.array.set(toF32(colF32BytesOrNull, c * 3), s * 3);
        col.addUpdateRange(s * 3, c * 3);
        col.needsUpdate = true;
      }
    },
    geom_set_draw_range(geom, start, count) { geom.setDrawRange(Number(start), Number(count)); },
    geom_dispose(geom) { geom.dispose(); },

    // Three.js Materials (7)
    mat_standard(hex, roughness, metalness, emissiveHex, emissiveInt, mapTex, doubleSide) {
      const opts = { color: Number(hex), roughness, metalness, side: doubleSide ? THREE.DoubleSide : THREE.FrontSide };
      if (emissiveInt > 0) { opts.emissive = Number(emissiveHex); opts.emissiveIntensity = emissiveInt; }
      if (mapTex != null) opts.map = mapTex;
      return new THREE.MeshStandardMaterial(opts);
    },
    mat_basic(hex, opacity, mapTex, sideCode, depthWrite) {
      const sc = Number(sideCode);
      const side = sc === 1 ? THREE.BackSide : sc === 2 ? THREE.DoubleSide : THREE.FrontSide;
      const opts = { color: Number(hex), transparent: opacity < 1 || mapTex != null, opacity, side, depthWrite: Boolean(depthWrite) };
      if (mapTex != null) opts.map = mapTex;
      return new THREE.MeshBasicMaterial(opts);
    },
    mat_line_basic(hex, opacity, vertexColors) {
      const opts = { transparent: opacity < 1, opacity, vertexColors: Boolean(vertexColors) };
      if (!vertexColors) opts.color = Number(hex);
      return new THREE.LineBasicMaterial(opts);
    },
    mat_points: (hex, size, opacity) => new THREE.PointsMaterial({ color: Number(hex), size, transparent: opacity < 1, opacity }),
    mat_set_opacity(mat, opacity) { mat.opacity = opacity; },
    mat_set_color(mat, hex) { mat.color.setHex(Number(hex)); },
    mat_dispose(mat) { mat.dispose(); },

    // Three.js Renderables (3)
    mesh_new: (geom, mat) => new THREE.Mesh(geom, mat),
    line_new: (geom, mat, isLoop) => (isLoop ? new THREE.LineLoop(geom, mat) : new THREE.Line(geom, mat)),
    points_new: (geom, mat) => new THREE.Points(geom, mat),

    // Raw Listeners (8)
    on_raf: () => listen((emit, alive) => {
      let raf = 0;
      const tick = (now) => { if (!alive()) return; emit(now); if (alive()) raf = requestAnimationFrame(tick); };
      raf = requestAnimationFrame(tick);
      return () => { if (raf) cancelAnimationFrame(raf); raf = 0; };
    }),
    on_resize: (el) => listen((emit, alive) => {
      const send = () => { if (!alive()) return; const r = el.getBoundingClientRect(); emit(r.width, r.height); };
      if (typeof ResizeObserver !== "undefined") { const ro = new ResizeObserver(send); ro.observe(el); return () => ro.disconnect(); }
      window.addEventListener("resize", send);
      return () => window.removeEventListener("resize", send);
    }),
    on_window_key(preventCodesCsv, ignoreSelector) {
      const prevent = new Set(preventCodesCsv ? preventCodesCsv.split(",") : []), sel = ignoreSelector || "";
      return listen((emit, alive) => {
        const handle = (e) => {
          if (!alive()) return;
          const el = e.target instanceof Element ? e.target : document.activeElement;
          const ignored = Boolean(sel && el?.closest?.(sel));
          if (e.type === "keydown" && !ignored && prevent.has(e.code)) e.preventDefault();
          emit(e.type, e.code || "", e.key || "", Boolean(e.repeat), Boolean(e.shiftKey), el?.tagName || "", ignored);
        };
        window.addEventListener("keydown", handle);
        window.addEventListener("keyup", handle);
        return () => { window.removeEventListener("keydown", handle); window.removeEventListener("keyup", handle); };
      });
    },
    on_pointer(el, trackMove, preventDefault) {
      const types = trackMove
        ? ["pointerdown", "pointermove", "pointerup", "pointerleave", "pointercancel"]
        : ["pointerdown", "pointerup", "pointerleave", "pointercancel"];
      return listen((emit, alive) => {
        const handle = (e) => {
          if (!alive()) return;
          if (preventDefault && e.type === "pointerdown") e.preventDefault();
          emit(e.type, BigInt(e.button ?? 0), Number(e.clientX ?? 0), Number(e.clientY ?? 0), BigInt(e.pointerId ?? 0));
        };
        for (const t of types) el.addEventListener(t, handle);
        return () => { for (const t of types) el.removeEventListener(t, handle); };
      });
    },
    on_click: (el) => listen((emit, alive) => {
      const handle = (e) => { if (alive()) emit(BigInt(e.detail ?? 0)); };
      el.addEventListener("click", handle);
      return () => el.removeEventListener("click", handle);
    }),
    on_wheel: (el, preventDefault) => listen((emit, alive) => {
      const handle = (e) => { if (!alive()) return; if (preventDefault) e.preventDefault(); emit(Number(e.deltaY ?? 0)); };
      el.addEventListener("wheel", handle, { passive: !preventDefault });
      return () => el.removeEventListener("wheel", handle);
    }),
    on_input: (el) => listen((emit, alive) => {
      const handle = () => { if (alive()) emit(String(el.value ?? "")); };
      el.addEventListener("input", handle);
      return () => el.removeEventListener("input", handle);
    }),
    on_focus_loss: () => listen((emit, alive) => {
      const onBlur = () => { if (alive()) emit(); };
      const onVis = () => { if (alive() && document.hidden) emit(); };
      window.addEventListener("blur", onBlur);
      document.addEventListener("visibilitychange", onVis);
      return () => { window.removeEventListener("blur", onBlur); document.removeEventListener("visibilitychange", onVis); };
    }),
  };
}
