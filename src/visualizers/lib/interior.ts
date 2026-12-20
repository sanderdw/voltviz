/** Filming architecture in HDR. View-space depth in alpha limits the
 * participating medium and keeps it off foreground silhouettes. */
import { createFilm, filmPrograms } from './film';
import type { Mesh } from './mesh';
import { createTarget, deleteTarget, type GL, type Passes, type Target, type Program } from './webgl2';

export const LENS = /* glsl */ `
const float NEAR=0.07, FAR=96.0;
float sat(float x){return clamp(x,0.,1.);}
float sq(float x){return x*x;}
float ign(vec2 p){return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715)))+.618*u.res.w);}
vec2 plane(vec2 uv){return vec2((2.*uv.x-1.)*u.res.z,1.-2.*uv.y);}
vec3 viewRay(vec2 q){return (q.x*u.camR.xyz+q.y*u.camU.xyz)/u.cam.w+u.camF.xyz;}
`;
export const PROJECT_VERTEX = /* glsl */ `
vec4 project(vec3 p){
  vec3 d=p-u.cam.xyz;
  float z=dot(d,u.camF.xyz);
  vec2 q=vec2(dot(d,u.camR.xyz)/u.res.z,dot(d,u.camU.xyz))*u.cam.w+u.jit.xy*z;
  return vec4(q.x, -q.y, ((FAR+NEAR)*z-2.*NEAR*FAR)/(FAR-NEAR),z);
}
`;

// Screen-space contact shadows with opposite samples to reject planar slopes.
export const SCATTER = /* glsl */ `
uniform sampler2D sceneT,hazeT;
float horizon(vec2 uv,float z,float r){
  float dz=z-textureLod(sceneT,uv,0.).a;
  return clamp(dz/r,-1.,1.)*(1.-smoothstep(1.,4.,abs(dz)));
}
void main(){
  vec4 s=textureLod(sceneT,vUv,0.);
  // Filter the undersampled shafts before the temporal resolve. Use
  // depth to avoid smearing light around foreground pillars.
  vec2 px=1./vec2(textureSize(hazeT,0));
  vec3 fog=2.*textureLod(hazeT,vUv,0.).rgb;
  float weight=2.;
  for(int i=0;i<4;i++){
    vec2 d=vec2(i%2,i/2)*2.-1.;
    vec4 tap=textureLod(hazeT,vUv+.95*d*px,0.);
    float w=1./(1.+sq(tap.a-s.a));
    fog+=tap.rgb*w;
    weight+=w;
  }
  fog/=weight;
  float r=min(.48,s.a*.028);
  vec2 d=u.cam.w*r*vec2(1./u.res.z,1.)*.5/s.a;
  float ao=0.;
  for(int i=0;i<5;i++){
    float a=2.4*float(i);
    vec2 h=d*vec2(cos(a),sin(a))*(.35+.24*float(i));
    ao+=sat(horizon(vUv+h,s.a,r)+horizon(vUv-h,s.a,r)-.07);
  }
  vec3 c=s.rgb*(1.-ao*.18);
  c=mix(c,.038*u.colB.rgb,fog.z);
  c+=u.colA.rgb*u.fx.x*(fog.x+fog.y*(.38+1.6*fog.x));
  fragColor=vec4(c,s.a);
}
`;

export const QUALITY = [[1, .92, .45], [1, .76, .35], [.9, .69, .31], [.8, .61, .28], [.7, .55, .25]];

export function depthBuffer(gl: GL, t: Target) {
  const d = gl.createRenderbuffer()!;
  gl.bindRenderbuffer(gl.RENDERBUFFER, d);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, t.w, t.h);
  gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
  return d;
}

export function uploadMesh(gl: GL, passes: Passes, mesh: Mesh) {
  const buffers: WebGLBuffer[] = [];
  function upload(target: number, data: Float32Array | Uint32Array) {
    const b = gl.createBuffer()!;
    gl.bindBuffer(target, b);
    gl.bufferData(target, data, gl.STATIC_DRAW);
    buffers.push(b);
  }
  const vao = passes.vertexArray(() => {
    [mesh.pos, mesh.nrm].forEach((a, i) => {
      upload(gl.ARRAY_BUFFER, new Float32Array(a));
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 0, 0);
      gl.enableVertexAttribArray(i);
    });
    upload(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(mesh.idx));
  });
  const count = mesh.idx.length;
  return {
    draw(instances = 1) {
      gl.bindVertexArray(vao);
      gl.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_INT, 0, instances);
      gl.bindVertexArray(null);
    },
    dispose() { for (const b of buffers) gl.deleteBuffer(b); },
  };
}

type Programs = Record<keyof ReturnType<typeof filmPrograms> | 'air', Program>;

export function interior(gl: GL, passes: Passes, prog: Programs, width: number, height: number, dpr: number, quality: number) {
  const [out, scale, fog] = QUALITY[quality];
  const factor = Math.min(dpr, Math.sqrt(1920 * 1080 / Math.max(1, width * height))) * out;
  const w = gl.canvas.width = Math.max(2, Math.round(width * factor));
  const h = gl.canvas.height = Math.max(2, Math.round(height * factor));
  const film = createFilm(gl, passes, prog, w, h);
  const target = (s: number) => createTarget(gl, Math.ceil(w * s), Math.ceil(h * s), 'rgba16f');
  const scene = target(scale), depth = depthBuffer(gl, scene);
  const air = target(scale), haze = target(fog), history = [target(1), target(1)];
  return {
    scene, haze,
    finish(frame: number, blur = false) {
      passes.draw(air, prog.air, [scene.tex, haze.tex]);
      const image = history[frame & 1];
      passes.draw(image, prog.taa, [air.tex, history[1 - (frame & 1)].tex]);
      film.render(image, blur);
    },
    dispose() {
      film.dispose();
      for (const t of [scene, air, haze, ...history]) deleteTarget(gl, t);
      gl.deleteRenderbuffer(depth);
    },
  };
}
