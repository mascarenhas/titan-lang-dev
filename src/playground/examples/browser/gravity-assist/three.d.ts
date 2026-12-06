/**
 * Curated Three.js bindings for the 3D Gravity Assist Simulator.
 *
 * Uses bare ES module import (`import * as THREE from "three"`),
 * cross-file `HTMLCanvasElement` resolution from `dom.d.ts`, `@titan-options`
 * constructor parameter bags, `@titan-path` 1-hop `position.set`/`rotation.set`/
 * `scale.set`/`color.setHex` calls, and retained `Float32Array` buffer writes.
 */
import * as THREE from "three";

/** Options bag for `new THREE.WebGLRenderer(params)`. @titan-options */
interface WebGLRendererParameters {
  canvas?: HTMLCanvasElement;
  antialias?: boolean;
  alpha?: boolean;
}

/** Options bag for `new THREE.MeshStandardMaterial(params)`. @titan-options */
interface MeshStandardMaterialParameters {
  color?: TitanInt;
  roughness?: number;
  metalness?: number;
  emissive?: TitanInt;
  emissiveIntensity?: number;
  map?: THREE.DataTexture;
  side?: TitanInt;
}

/** Options bag for `new THREE.MeshBasicMaterial(params)`. @titan-options */
interface MeshBasicMaterialParameters {
  color?: TitanInt;
  transparent?: boolean;
  opacity?: number;
  side?: TitanInt;
  depthWrite?: boolean;
  map?: THREE.DataTexture;
}

/** Options bag for `new THREE.LineBasicMaterial(params)`. @titan-options */
interface LineBasicMaterialParameters {
  color?: TitanInt;
  transparent?: boolean;
  opacity?: number;
  vertexColors?: boolean;
}

/** Options bag for `new THREE.PointsMaterial(params)`. @titan-options */
interface PointsMaterialParameters {
  color?: TitanInt;
  size?: number;
  transparent?: boolean;
  opacity?: number;
}

declare namespace THREE {
  const RGBAFormat: TitanInt;
  const SRGBColorSpace: string;
  const LinearFilter: TitanInt;
  const RepeatWrapping: TitanInt;
  const ClampToEdgeWrapping: TitanInt;
  const FrontSide: TitanInt;
  const BackSide: TitanInt;
  const DoubleSide: TitanInt;

  class Vector3 {
    set(x: number, y: number, z: number): void;
  }

  class Euler {
    set(x: number, y: number, z: number): void;
  }

  class Color {
    setHex(hex: TitanInt): void;
  }

  class Object3D {
    readonly position: Vector3;
    readonly rotation: Euler;
    readonly scale: Vector3;
    visible: boolean;
    frustumCulled: boolean;
    /** @titan-path call position.set */
    setPosition(x: number, y: number, z: number): void;
    /** @titan-path call rotation.set */
    setRotation(x: number, y: number, z: number): void;
    /** @titan-path call scale.set */
    setScale(x: number, y: number, z: number): void;
    add(child: Object3D): void;
    remove(child: Object3D): void;
    lookAt(x: number, y: number, z: number): void;
  }

  class Scene extends Object3D {
    constructor();
  }

  class Group extends Object3D {
    constructor();
  }

  class PerspectiveCamera extends Object3D {
    aspect: number;
    constructor(fov: number, aspect: number, near: number, far: number);
    updateProjectionMatrix(): void;
  }

  class AmbientLight extends Object3D {
    constructor(color: TitanInt, intensity: number);
  }

  class DirectionalLight extends Object3D {
    constructor(color: TitanInt, intensity: number);
  }

  class PointLight extends Object3D {
    constructor(color: TitanInt, intensity: number, distance: number);
  }

  abstract class Texture {
    colorSpace: string;
    magFilter: TitanInt;
    minFilter: TitanInt;
    wrapS: TitanInt;
    wrapT: TitanInt;
    set needsUpdate(value: boolean);
    dispose(): void;
  }

  class DataTexture extends Texture {
    constructor(data: Uint8Array, width: TitanInt, height: TitanInt, format: TitanInt);
  }

  class BufferAttribute {
    set needsUpdate(value: boolean);
    constructor(array: Float32Array, itemSize: TitanInt);
    addUpdateRange(start: TitanInt, count: TitanInt): void;
  }

  class BufferGeometry {
    constructor();
    setAttribute(name: string, attribute: BufferAttribute): void;
    setDrawRange(start: TitanInt, count: TitanInt): void;
    dispose(): void;
  }

  class SphereGeometry extends BufferGeometry {
    constructor(radius: number, widthSegments: TitanInt, heightSegments: TitanInt);
  }

  class CylinderGeometry extends BufferGeometry {
    constructor(radiusTop: number, radiusBottom: number, height: number, radialSegments: TitanInt);
  }

  class ConeGeometry extends BufferGeometry {
    constructor(radius: number, height: number, radialSegments: TitanInt, heightSegments: TitanInt, openEnded: boolean);
  }

  class TorusGeometry extends BufferGeometry {
    constructor(radius: number, tube: number, radialSegments: TitanInt, tubularSegments: TitanInt);
  }

  class RingGeometry extends BufferGeometry {
    constructor(innerRadius: number, outerRadius: number, thetaSegments: TitanInt, phiSegments: TitanInt);
  }

  class Material {
    opacity: number;
    dispose(): void;
  }

  class MeshStandardMaterial extends Material {
    constructor(params?: MeshStandardMaterialParameters);
  }

  class MeshBasicMaterial extends Material {
    readonly color: Color;
    /** @titan-path call color.setHex */
    setColorHex(hex: TitanInt): void;
    constructor(params?: MeshBasicMaterialParameters);
  }

  class LineBasicMaterial extends Material {
    constructor(params?: LineBasicMaterialParameters);
  }

  class PointsMaterial extends Material {
    constructor(params?: PointsMaterialParameters);
  }

  class Mesh extends Object3D {
    constructor(geometry: BufferGeometry, material: Material);
  }

  class Line extends Object3D {
    constructor(geometry: BufferGeometry, material: Material);
  }

  class LineLoop extends Object3D {
    constructor(geometry: BufferGeometry, material: Material);
  }

  class Points extends Object3D {
    constructor(geometry: BufferGeometry, material: Material);
  }

  /** Three.js WebGL renderer (defines its public API as own instance functions). */
  class WebGLRenderer {
    constructor(params?: WebGLRendererParameters);
    /** @titan-own */
    setPixelRatio(value: number): void;
    /** @titan-own */
    setSize(width: TitanInt, height: TitanInt, updateStyle: boolean): void;
    /** @titan-own */
    setClearColor(color: TitanInt, alpha: number): void;
    /** @titan-own */
    render(scene: Scene, camera: PerspectiveCamera): void;
    /** @titan-own */
    dispose(): void;
  }
}
