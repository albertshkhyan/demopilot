/**
 * Shader transitions.
 *
 * The three fragment shaders below (noise dissolve, zoom warp, lens look) are originals
 * from Curio Thread Studio's `shader-transitions` toolkit, reused here with permission
 * and credited in the README. They follow the gl-transitions contract: sample `uFrom`
 * and `uTo`, `uProgress` runs 0 → 1.
 *
 * Rendering happens in headless Chromium with WebGL (software rendering through
 * SwiftShader, so it works without a GPU). The page is DemoPilot's own fixed markup; the
 * only project data that reaches it is decoded video frames, passed in as image data.
 * When WebGL is unavailable, each shader falls back to a similar FFmpeg xfade transition.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium, type Browser, type Page } from 'playwright';
import type { Transition } from '@demopilot/contracts';

export type ShaderTransition = 'noise-dissolve' | 'zoom-warp' | 'lens';

const HEADER = `precision highp float;
uniform sampler2D uFrom, uTo;
uniform float uProgress;
uniform vec2 uRes;
varying vec2 vUv;
`;

/** Fragment shaders, without the shared header. © Curio Thread Studio, credited in the README. */
export const SHADERS: Readonly<Record<ShaderTransition, string>> = {
  // Noise dissolve with a glowing edge.
  'noise-dissolve': `
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(hash(i), hash(i+vec2(1,0)), f.x), mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y);
}
void main(){
  // Square noise cells in both formats (the original grid is tuned for 9:16).
  float n = noise(vUv * (uRes.y > uRes.x ? vec2(8.0, 14.0) : vec2(14.0, 8.0)));
  float edge = 0.06;
  float t = uProgress * (1.0 + edge);
  float m = smoothstep(t - edge, t, n);
  vec3 glow = vec3(1.0, 0.6, 0.2) * (1.0 - abs(m*2.0-1.0)) * step(0.001, uProgress) * step(uProgress, 0.999);
  vec3 col = mix(texture2D(uTo, vUv).rgb, texture2D(uFrom, vUv).rgb, m) + glow;
  gl_FragColor = vec4(col, 1.0);
}`,
  // Zoom warp: push into the outgoing shot while the next one arrives from far away.
  'zoom-warp': `
void main(){
  vec2 c = vec2(0.5);
  float p = uProgress;
  vec2 uvA = c + (vUv - c) / (1.0 + 3.0*p);
  vec2 uvB = c + (vUv - c) * (1.0 + 3.0*(1.0-p));
  vec3 a = vec3(0.0), b = vec3(0.0);
  for (int k = 0; k < 8; k++) {
    float s = 1.0 - float(k) * 0.015 * sin(p*3.14159);
    a += texture2D(uFrom, c + (uvA - c)*s).rgb;
    b += texture2D(uTo,   c + (uvB - c)*s).rgb;
  }
  gl_FragColor = vec4(mix(a, b, smoothstep(0.4, 0.6, p)) / 8.0, 1.0);
}`,
  // Gravitational-lens LOOK. Stylized: not a physical simulation.
  lens: `
void main(){
  vec2 c = vec2(0.5);
  vec2 d = vUv - c; d.x *= uRes.x / uRes.y;
  float r = max(length(d), 1e-4);
  float s = sin(uProgress * 3.14159);
  float k = 0.012 * s;
  vec2 bent = vUv - normalize(d) * (k / r) * vec2(uRes.y/uRes.x, 1.0);
  vec3 col = (uProgress < 0.5 ? texture2D(uFrom, bent) : texture2D(uTo, bent)).rgb;
  float horizon = 0.06 * s;
  col *= smoothstep(horizon, horizon + 0.01, r);
  gl_FragColor = vec4(col, 1.0);
}`,
};

/** The FFmpeg xfade transition used when WebGL is not available. */
export const XFADE_FALLBACK: Readonly<Record<ShaderTransition, Transition>> = {
  'noise-dissolve': 'dissolve',
  'zoom-warp': 'zoomin',
  lens: 'circleopen',
};

export function isShaderTransition(t: Transition): t is ShaderTransition {
  return t in SHADERS;
}

/** Ease-in-out cubic. */
export function ease(p: number): number {
  const x = Math.min(1, Math.max(0, p));
  return x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2;
}

/** Progress for frame i of n: strictly between 0 and 1, like an xfade overlap. */
export function progressAt(i: number, n: number): number {
  return ease((i + 1) / (n + 1));
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000;overflow:hidden}</style></head><body><canvas id="c"></canvas></body></html>`;

interface DrawArgs {
  readonly fragment: string;
  readonly from: string;
  readonly to: string;
  readonly progress: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Runs inside the browser. Kept free of closures: Playwright serialises it.
 * Returns a PNG data URL of the rendered frame, or an error message.
 */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
async function drawInPage(args: DrawArgs): Promise<string> {
  const g: any = globalThis;
  const doc = g.document;
  const canvas = doc.getElementById('c');
  canvas.width = args.width;
  canvas.height = args.height;
  const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, antialias: false });
  if (!gl) return 'error: WebGL is not available';
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const load = (src: string) =>
    new Promise<any>((resolve, reject) => {
      const img = new g.Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('frame did not decode'));
      img.src = src;
    });
  try {
    const program = gl.createProgram();
    gl.attachShader(
      program,
      compile(
        gl.VERTEX_SHADER,
        'attribute vec2 p; varying vec2 vUv; void main(){ vUv = (p + 1.0) / 2.0; gl_Position = vec4(p, 0.0, 1.0); }',
      ),
    );
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, args.fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const [from, to] = await Promise.all([load(args.from), load(args.to)]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    [from, to].forEach((img, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
    });
    gl.uniform1i(gl.getUniformLocation(program, 'uFrom'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'uTo'), 1);
    gl.uniform1f(gl.getUniformLocation(program, 'uProgress'), args.progress);
    gl.uniform2f(gl.getUniformLocation(program, 'uRes'), args.width, args.height);
    gl.viewport(0, 0, args.width, args.height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return canvas.toDataURL('image/png') as string;
  } catch (e) {
    return `error: ${String(e)}`;
  }
}
/* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */

const PNG_PREFIX = 'data:image/png;base64,';

/**
 * Renders shader transition frames in headless Chromium. JavaScript runs only for
 * DemoPilot's own fixed page; every network request is refused.
 */
export class ShaderRenderer {
  private browser: Browser | undefined;
  private page: Page | undefined;
  private webgl: boolean | undefined;

  /** True when WebGL works here. Checked once per renderer. */
  async available(): Promise<boolean> {
    if (this.webgl !== undefined) return this.webgl;
    if (!existsSync(chromium.executablePath())) return (this.webgl = false);
    try {
      const page = await this.open();
      this.webgl = await page.evaluate(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any
        () => !!(globalThis as any).document.createElement('canvas').getContext('webgl'),
      );
    } catch {
      this.webgl = false;
    }
    return this.webgl;
  }

  private async open(): Promise<Page> {
    if (this.page) return this.page;
    // SwiftShader: the same software renderer everywhere, so output does not depend on a GPU.
    this.browser ??= await chromium.launch({
      headless: true,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const context = await this.browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) => route.abort());
    const page = await context.newPage();
    await page.setContent(PAGE, { waitUntil: 'load' });
    this.page = page;
    return page;
  }

  /** Render one transition frame from two PNG frames to `output` (PNG). */
  async renderFrame(options: {
    readonly transition: ShaderTransition;
    readonly from: string;
    readonly to: string;
    readonly progress: number;
    readonly width: number;
    readonly height: number;
    readonly output: string;
  }): Promise<void> {
    const page = await this.open();
    const asData = async (path: string) => PNG_PREFIX + (await readFile(path)).toString('base64');
    const result = await page.evaluate(drawInPage, {
      fragment: HEADER + SHADERS[options.transition],
      from: await asData(options.from),
      to: await asData(options.to),
      progress: options.progress,
      width: options.width,
      height: options.height,
    });
    if (!result.startsWith(PNG_PREFIX)) {
      throw new Error(`shader ${options.transition} failed: ${result.slice(0, 200)}`);
    }
    await writeFile(options.output, Buffer.from(result.slice(PNG_PREFIX.length), 'base64'));
  }

  async close(): Promise<void> {
    await this.browser?.close();
    this.browser = undefined;
    this.page = undefined;
  }
}
