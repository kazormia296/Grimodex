import { render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ShaderMountUniforms } from "@paper-design/shaders";
import { ZEN_SHADER_DEFAULTS } from "./zenShaderConfig";
import { ZenUiSurfaceUniformBuffer } from "./zenShaderUniformBuffer";
import { ZenMultipassCanvas } from "./ZenMultipassCanvas";
import { ZenBlurResearchCanvas } from "./ZenBlurResearchCanvas";
import type { ZenPostProcessRuntime } from "./zenPostProcessing";
import {
  buildZenMultipassCompositeFragment,
  buildZenMultipassCompositeUniforms,
} from "./zenMultipassPipeline";
import { buildZenMultipassCompositeFragment as buildZenResearchCompositeFragment } from "./zenBlurResearchPipeline";

/**
 * Stripe (36px 級の細長いカード) の屈折が連続した場を作ることを、実 GL で確かめる。
 *
 * 屈折の深さが stripe の厚みの半分を超えると、向かい合う縁の屈折帯が重なる。
 * 向きは中軸で反転するため、標本位置が中軸を境に段差になって線状に見える。
 * scene に座標を焼き込み、描画結果から「各画素が実際に標本した位置」を読み戻して、
 * 隣り合う画素の標本位置の跳びを測る。
 */

const SIZING_UNIFORMS: ShaderMountUniforms = {
  u_fit: 2,
  u_scale: 1,
  u_rotation: 0,
  u_offsetX: 0,
  u_offsetY: 0,
  u_originX: 0.5,
  u_originY: 0.5,
  u_worldWidth: 0,
  u_worldHeight: 0,
  u_imageAspectRatio: 1,
};

// 1 軸分の座標（CSS px）を 2 つの成分で焼き込む。R は 1px 刻みの粗い値、G は周期 8px の
// 細かい値（分解能 約 0.04px）。粗い値で周期の番号を決め、細かい値で位置を詰める。
// scene も出力も 8bit なので、粗い値の誤差は最大 ±1px まで見込む。
// G の折り返し（双一次補間が壊れる位置）は u_probePhase で動かせる。折り返しが違う
// 2 回の描画を重ねれば、どの標本位置もどちらかで復号できる。
// G は [0.1, 0.9] に収める。Glass は色に (c - 0.5) * 1.03 + 0.5 を掛けて clamp するので、
// 端の値を使うと復号できなくなる。
const COORDINATE_SCENE = `#version 300 es
precision highp float;
uniform float u_pixelRatio;
uniform vec2 u_probeAxis;
uniform float u_probePhase;
out vec4 fragColor;
void main() {
  vec2 cssPosition = gl_FragCoord.xy / max(u_pixelRatio, 0.0001);
  float value = dot(cssPosition, u_probeAxis);
  float fine = 0.1 + 0.8 * fract((value + u_probePhase) / 8.0);
  fragColor = vec4(value / 255.0, fine, 0.5, 1.0);
}`;

const WEBGL_ATTRIBUTES = {
  alpha: false,
  antialias: false,
  preserveDrawingBuffer: true,
} satisfies WebGLContextAttributes;

const RUNTIME_BASE: Omit<ZenPostProcessRuntime, "uiSurfaces"> = {
  rect: [0, 0, 0, 0],
  feather: [0, 0, 0, 0],
  glassRect: [0, 0, 0, 0],
  glassCornerRadius: 0,
  textColor: [1, 1, 1],
  uiTextColor: [1, 1, 1],
  backdropColor: [0, 0, 0],
};

interface StripeCase {
  name: string;
  width: number;
  height: number;
  /** [x0, y0, x1, y1]、左上原点の CSS px。 */
  rect: readonly [number, number, number, number];
  cornerRadius: number;
}

// 実機の stripe: center/bottom は 35px 厚・半径 17.5px、左右は 36px 幅・半径 18px。
// どちらも短辺の半分以上の半径なので pill になる。
const HORIZONTAL_STRIPE: StripeCase = {
  name: "horizontal",
  width: 256,
  height: 64,
  rect: [8, 14.5, 248, 49.5],
  cornerRadius: 17.5,
};
const VERTICAL_STRIPE: StripeCase = {
  name: "vertical",
  width: 64,
  height: 256,
  rect: [14, 8, 50, 248],
  cornerRadius: 18,
};
// 角丸が短辺の半分より小さい surface。内側の矩形が残り、角の円弧の中心から内側へ
// 対角線（45°）が延びる。ここで法線が x 向きと y 向きで入れ替わると線状に見える。
const PANEL: StripeCase = {
  name: "panel",
  width: 256,
  height: 256,
  rect: [8, 8, 248, 248],
  cornerRadius: 18,
};
const SMALL_RADIUS_STRIPE: StripeCase = {
  name: "small-radius stripe",
  width: 256,
  height: 64,
  rect: [8, 14.5, 248, 49.5],
  cornerRadius: 8,
};
function compositeUniforms(stripe: StripeCase, refraction: number) {
  const [x0, y0, x1, y1] = stripe.rect;
  const runtime: ZenPostProcessRuntime = {
    ...RUNTIME_BASE,
    uiSurfaces: [
      {
        // shader の gl_FragCoord は左下原点。
        rect: [
          x0 / stripe.width,
          1 - y1 / stripe.height,
          x1 / stripe.width,
          1 - y0 / stripe.height,
        ],
        feather: [0, 0, 0, 0],
        cornerRadius: stripe.cornerRadius,
        refracts: true,
      },
    ],
  };
  return buildZenMultipassCompositeUniforms(
    {
      ...ZEN_SHADER_DEFAULTS,
      opacity: 100,
      glass: {
        ...ZEN_SHADER_DEFAULTS.glass,
        enabled: true,
        blur: 0,
        saturation: 1,
        refraction,
        shine: 0,
      },
      contrastGuard: { mode: "none", strength: 0, toolMix: 0 },
    },
    runtime,
    new ZenUiSurfaceUniformBuffer(1),
  );
}

// mask の AA が及ぶ縁の帯（最大 約 1.9px）。ここは色が混ざるので測定から外す。
const EDGE_BAND_PX = 3;

type Pipeline = "multipass" | "research";

type Axis = "x" | "y";
/** G の折り返しを置く位置: 0 なら value ≡ 0 (mod 8)、4 なら value ≡ 4 (mod 8)。 */
type Phase = 0 | 4;

function StripeProbe({
  pipeline,
  stripe,
  refraction,
  axis,
  phase,
}: {
  pipeline: Pipeline;
  stripe: StripeCase;
  refraction: number;
  axis: Axis;
  phase: Phase;
}) {
  const common = {
    "data-paper-shader": `stripe-${pipeline}-${stripe.name}-${axis}-${phase}-${refraction}`,
    sceneFragment: COORDINATE_SCENE,
    sceneUniforms: {
      ...SIZING_UNIFORMS,
      u_probeAxis: axis === "x" ? [1, 0] : [0, 1],
      u_probePhase: phase,
    },
    compositeUniforms: compositeUniforms(stripe, refraction),
    minPixelRatio: 1,
    maxPixelCount: stripe.width * stripe.height,
    speed: 0,
    style: {
      position: "relative" as const,
      width: stripe.width,
      height: stripe.height,
    },
    webGlContextAttributes: WEBGL_ATTRIBUTES,
  };
  return pipeline === "multipass" ? (
    <ZenMultipassCanvas
      {...common}
      compositeFragment={buildZenMultipassCompositeFragment(1)}
    />
  ) : (
    <ZenBlurResearchCanvas
      {...common}
      compositeFragment={buildZenResearchCompositeFragment(1)}
      blurTargetPrecision="rgba8"
    />
  );
}

function readCanvas(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("WebGL2 context is unavailable");
  const pixels = new Uint8Array(canvas.width * canvas.height * 4);
  gl.readPixels(
    0,
    0,
    canvas.width,
    canvas.height,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixels,
  );
  return pixels;
}

interface OffsetField {
  width: number;
  height: number;
  /** 画素ごとの標本位置のずれ（CSS px）。左上原点。復号できない画素は NaN。 */
  dx: Float32Array;
  dy: Float32Array;
}

/** Glass の色補正 (c - 0.5) * 1.03 + 0.5 を戻す（0..1）。 */
function undoGlassContrast(channel: number) {
  return (channel / 255 - 0.5) / 1.03 + 0.5;
}

/**
 * 粗い値（1px 刻み）と細かい値（周期 8px）から標本位置を復元する。
 * 細かい値の折り返し（value ≡ -phase mod 8）をまたぐ双一次補間は壊れた値になる。
 * 粗い値の誤差（±1px）を見込んで折り返しの近傍（±1.5px）は NaN にし、もう一方の
 * phase の復号に任せる。2 つの phase で、どの位置もどちらかが有効になる。
 */
function decodeCoordinate(coarseByte: number, fineByte: number, phase: Phase) {
  const coarse = undoGlassContrast(coarseByte) * 255;
  const wrapAt = (8 - phase) % 8;
  const distanceToWrap = Math.abs(((((coarse - wrapAt) % 8) + 12) % 8) - 4);
  if (distanceToWrap <= 1.5) return Number.NaN;
  const fine = ((undoGlassContrast(fineByte) - 0.1) / 0.8) * 8;
  return fine + 8 * Math.round((coarse + phase - fine) / 8) - phase;
}

async function renderProbe(
  pipeline: Pipeline,
  stripe: StripeCase,
  refraction: number,
  axis: Axis,
  phase: Phase,
) {
  const { container } = render(
    <StripeProbe
      pipeline={pipeline}
      stripe={stripe}
      refraction={refraction}
      axis={axis}
      phase={phase}
    />,
  );
  const canvas = container.querySelector("canvas");
  if (!(canvas instanceof HTMLCanvasElement)) {
    throw new Error("Zen canvas was not mounted");
  }
  await waitFor(() => {
    const gl = canvas.getContext("webgl2");
    const pixel = new Uint8Array(4);
    gl?.readPixels(
      Math.floor(canvas.width / 2),
      Math.floor(canvas.height / 2),
      1,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixel,
    );
    expect(pixel[3]).toBe(255);
    expect(pixel[0]).toBeGreaterThan(0);
  });
  expect(canvas.width).toBe(stripe.width);
  expect(canvas.height).toBe(stripe.height);
  return readCanvas(canvas);
}

/** 折り返しが違う 2 回の描画から、画素ごとに標本位置（左下原点の CSS px）を復元する。 */
async function sampleAxis(
  pipeline: Pipeline,
  stripe: StripeCase,
  refraction: number,
  axis: Axis,
): Promise<Float32Array> {
  const phases = [0, 4] as const;
  const renders = await Promise.all(
    phases.map((phase) =>
      renderProbe(pipeline, stripe, refraction, axis, phase),
    ),
  );
  const samples = new Float32Array(stripe.width * stripe.height);
  for (let pixel = 0; pixel < samples.length; pixel += 1) {
    let value = Number.NaN;
    for (const [index, phase] of phases.entries()) {
      const pixels = renders[index];
      value = decodeCoordinate(
        pixels?.[pixel * 4] ?? 0,
        pixels?.[pixel * 4 + 1] ?? 0,
        phase,
      );
      if (!Number.isNaN(value)) break;
    }
    samples[pixel] = value;
  }
  return samples;
}

async function measureOffsets(
  pipeline: Pipeline,
  stripe: StripeCase,
  refraction: number,
): Promise<OffsetField> {
  const [flatSamples, bentXSamples, bentYSamples] = await Promise.all([
    sampleAxis(pipeline, stripe, 0, "x"),
    sampleAxis(pipeline, stripe, refraction, "x"),
    sampleAxis(pipeline, stripe, refraction, "y"),
  ]);
  const dx = new Float32Array(stripe.width * stripe.height);
  const dy = new Float32Array(stripe.width * stripe.height);
  let flatError = 0;
  let flatChecked = 0;
  for (let row = 0; row < stripe.height; row += 1) {
    // readPixels は左下原点。左上原点へ並べ替える。
    const top = stripe.height - 1 - row;
    for (let x = 0; x < stripe.width; x += 1) {
      const source = row * stripe.width + x;
      const out = top * stripe.width + x;
      const flat = flatSamples[source] ?? Number.NaN;
      // 復号は Glass の内側だけで成り立つ。縁の AA 帯は色が混ざるので外す。
      const depth = insideDepth(stripe, x + 0.5, top + 0.5);
      if (depth >= EDGE_BAND_PX) {
        flatChecked += 1;
        flatError = Math.max(flatError, Math.abs(flat - (x + 0.5)));
      }
      dx[out] = (bentXSamples[source] ?? Number.NaN) - (x + 0.5);
      // y は左下原点の座標を符号化しているので、左上原点では符号が逆になる。
      dy[out] = -((bentYSamples[source] ?? Number.NaN) - (row + 0.5));
    }
  }
  // 屈折なしでは標本位置が画素中心に一致する（符号化が忠実で、全画素が復号できる）。
  expect(flatChecked).toBeGreaterThan(1000);
  expect(flatError).toBeLessThan(0.1);
  return { width: stripe.width, height: stripe.height, dx, dy };
}

/** 短辺の半分を半径にした capsule（pill）までの、内側への深さ。縁で 0。 */
function insideDepth(stripe: StripeCase, x: number, y: number) {
  const [x0, y0, x1, y1] = stripe.rect;
  const halfShort = Math.min(x1 - x0, y1 - y0) / 2;
  const radius = Math.min(stripe.cornerRadius, halfShort);
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const halfX = (x1 - x0) / 2 - radius;
  const halfY = (y1 - y0) / 2 - radius;
  const qx = Math.abs(x - cx) - halfX;
  const qy = Math.abs(y - cy) - halfY;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return -(outside + inside - radius);
}

/** 中軸（pill の芯の線分）からの距離。 */
function distanceToAxis(stripe: StripeCase, x: number, y: number) {
  const [x0, y0, x1, y1] = stripe.rect;
  const halfShort = Math.min(x1 - x0, y1 - y0) / 2;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const horizontal = x1 - x0 >= y1 - y0;
  const halfLong = Math.max(x1 - x0, y1 - y0) / 2 - halfShort;
  const along = horizontal ? x - cx : y - cy;
  const across = horizontal ? y - cy : x - cx;
  return Math.hypot(Math.max(Math.abs(along) - halfLong, 0), across);
}

function analyze(stripe: StripeCase, field: OffsetField) {
  const at = (x: number, y: number) => y * field.width + x;
  let maxJump = 0;
  let maxAxisJump = 0;
  let maxOffset = 0;
  let comparedPairs = 0;
  let axisPairs = 0;
  for (let y = 0; y < field.height - 1; y += 1) {
    for (let x = 0; x < field.width - 1; x += 1) {
      // 縁の AA 帯は、屈折ではなく mask の遷移なので除く。
      if (insideDepth(stripe, x + 0.5, y + 0.5) < EDGE_BAND_PX) continue;
      const ox = field.dx[at(x, y)] ?? Number.NaN;
      const oy = field.dy[at(x, y)] ?? Number.NaN;
      if (Number.isNaN(ox) || Number.isNaN(oy)) continue;
      maxOffset = Math.max(maxOffset, Math.hypot(ox, oy));
      for (const [nx, ny] of [
        [x + 1, y],
        [x, y + 1],
      ] as const) {
        if (insideDepth(stripe, nx + 0.5, ny + 0.5) < EDGE_BAND_PX) continue;
        const px = field.dx[at(nx, ny)] ?? Number.NaN;
        const py = field.dy[at(nx, ny)] ?? Number.NaN;
        if (Number.isNaN(px) || Number.isNaN(py)) continue;
        comparedPairs += 1;
        const jump = Math.hypot(px - ox, py - oy);
        maxJump = Math.max(maxJump, jump);
        if (
          distanceToAxis(stripe, x + 0.5, y + 0.5) <= 1.5 &&
          distanceToAxis(stripe, nx + 0.5, ny + 0.5) <= 1.5
        ) {
          axisPairs += 1;
          maxAxisJump = Math.max(maxAxisJump, jump);
        }
      }
    }
  }
  return { maxJump, maxAxisJump, maxOffset, comparedPairs, axisPairs };
}

const CASES = [
  { pipeline: "multipass", stripe: HORIZONTAL_STRIPE, hasAxis: true },
  { pipeline: "multipass", stripe: VERTICAL_STRIPE, hasAxis: true },
  { pipeline: "research", stripe: HORIZONTAL_STRIPE, hasAxis: true },
  { pipeline: "multipass", stripe: PANEL, hasAxis: false },
  { pipeline: "research", stripe: PANEL, hasAxis: false },
  { pipeline: "multipass", stripe: SMALL_RADIUS_STRIPE, hasAxis: false },
] satisfies ReadonlyArray<{
  pipeline: Pipeline;
  stripe: StripeCase;
  /** pill の芯（中軸）が検査対象か。pill でない surface では中軸の検査をしない。 */
  hasAxis: boolean;
}>;

describe("Zen surface refraction", () => {
  it.each(CASES)(
    "keeps $pipeline refraction continuous across the $stripe.name",
    async ({ pipeline, stripe, hasAxis }) => {
      const field = await measureOffsets(pipeline, stripe, 24);
      const result = analyze(stripe, field);

      // 復号できた画素が十分にある（比較が空振りで通らない）。
      expect(result.comparedPairs).toBeGreaterThan(500);
      // 屈折は縁で実際に効いている（直した結果、屈折が消えていない）。
      expect(result.maxOffset).toBeGreaterThan(2);
      if (hasAxis) {
        // 中軸の近傍で比較できた対が十分にある（中軸の検査が空振りで通らない）。
        expect(result.axisPairs).toBeGreaterThan(50);
        // 中軸の左右で標本位置が跳ばない。修正前は 11px（±5.5px の反転）、修正後は 0.06px。
        expect(result.maxAxisJump).toBeLessThanOrEqual(0.5);
      }
      // 面全体でも、隣り合う画素の標本位置は滑らかに動く。縁の勾配は pill で約 0.9px、
      // 角のある surface でも 1.7px 以下。継ぎ目（中軸の反転・角の対角線）は 5px 超。
      expect(result.maxJump).toBeLessThanOrEqual(2.2);
    },
  );
});
