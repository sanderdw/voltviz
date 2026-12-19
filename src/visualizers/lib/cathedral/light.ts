import { LENS, PROJECT_VERTEX, SCATTER } from '../interior';
import { FS_IO } from '../webgl2';
import { SLABS } from './masonry';

export const BURSTS = 8;
const fields = {
  res: 1, rres: 1, jit: 1,
  cam: 1, camR: 1, camU: 1, camF: 1,
  old: 1, oldR: 1, oldU: 1, oldF: 1,
  colA: 1, colB: 1, lens: 1, fx: 1,
  sun: 1, music: 1, joint: SLABS, burst: BURSTS,
};
export const offset = {} as Record<keyof typeof fields, number>;
let size = 0, block = 'layout(std140) uniform U {\n';
for (const [k, n] of Object.entries(fields)) {
  offset[k as keyof typeof fields] = size;
  size += n * 4;
  block += '  vec4 ' + k + (n === 1 ? '' : '[' + n + ']') + ';\n';
}
export const floats = size;
export const COMMON = block + /* glsl */ `
} u;
${LENS}
// Orthographic projection along the incoming light. z is distance along
// the nave, so a shaft ends at the first piece of masonry it encounters.
vec3 solar(vec3 p){
  return vec3((p.xy-u.sun.xy*p.z)*vec2(1./52.,1./36.)+vec2(.5,.04), (p.z+5.)/64.);
}
`;
const PROJECT = COMMON + /* glsl */ `
${PROJECT_VERTEX}
`;
const GEO = PROJECT + /* glsl */ `
layout(location=0) in vec4 pos;
layout(location=1) in vec4 nor;
void pose(out vec3 p,out vec3 n){
  p=pos.xyz; n=nor.xyz;
  if(pos.w<2.5){
    vec4 h=u.joint[int(nor.w)];
    mat2 hinge=mat2(h.z,h.w,-h.w,h.z);
    p.xz=hinge*(p.xz-vec2(h.x,0.7))+vec2(h.x+h.y,.7);
    n.xz=hinge*n.xz;
  }
}
`;
export const SUN_VS = GEO + /* glsl */ `
void main(){
  vec3 p,n;
  pose(p,n);
  gl_Position=vec4(solar(p)*2.-1.,1.);
}
`;
export const SUN_FS = COMMON + /* glsl */ `
out vec4 fragColor;
void main(){
  // Stepped overhangs on the outside of the light well. A moving sun
  // projects different parts of the opening onto the receiving surface.
  vec2 q=(gl_FragCoord.xy/u.sun.zw-vec2(.5,.04))*vec2(52.,36.);
  float y=q.y+.14*q.x+u.sun.y*5.+1.3*sin(u.fx.y*1.7);
  float mask=.59*sin(y*1.54+.7*sin(.44*y))+.39*cos(2.26*y)+.14*sin(7.*y);
  float aperture=.024+.51*smoothstep(.23,.89,mask)+.16*smoothstep(.89,1.,sin(1.63*y));
  aperture+=1.17*exp(-sq((y-7.5+.54*mask)/1.44))+.67*exp(-sq((y-21.7)/2.2));
  aperture+=.68*exp(-sq((q.y-3.1)/3.7))+.67*exp(-sq((y-12.4)/.61));
  fragColor=vec4(gl_FragCoord.z,aperture,0.,1.);
}
`;

export const STONE_VS = GEO + /* glsl */ `
out vec3 world,normal,local;
flat out vec2 surface;
void main(){
  pose(world,normal);
  local=pos.xyz;
  surface=vec2(pos.w,nor.w);
  gl_Position=project(world);
}
`;
const SHADOW = /* glsl */ `
uniform highp sampler2D shadowT;
float visible(vec3 q){
  if(any(greaterThan(abs(q.xy-.5),vec2(.499))))return 0.;
  vec2 m=textureLod(shadowT,q.xy,0.).rg;
  return step(q.z,m.x)*m.y;
}
`;
export const STONE_FS = COMMON + SHADOW + /* glsl */ `
uniform sampler2D stoneT;
in vec3 world,normal,local;
flat in vec2 surface;
out vec4 fragColor;
float irradiance(vec3 p,vec3 n){
  vec3 q=solar(p+n*.115);
  vec2 px=1./vec2(textureSize(shadowT,0));
  q.z-=.0008;
  float sum=0.;
  for(int j=-1;j<=1;j++)for(int i=-1;i<=1;i++)
    sum+=visible(q+vec3(vec2(i,j)*px,0.));
  return sum/9.;
}
void main(){
  vec3 p=world,n=normalize(normal),v=normalize(u.cam.xyz-p);
  float mat=surface.x,id=surface.y;
  bool stone=mat<2.5, floorTile=mat==3.;
  vec3 a=abs(n);
  vec2 uv=a.y>max(a.x,a.z)?local.xz:(a.x>a.z?local.zy:local.xy);
  uv*=stone?.13:.168;
  uv+=fract(id*vec2(.427,.791));
  // Cross two scales of limestone. Different registration on each block
  // keeps the grain fixed to the stone while it turns.
  float grit=texture(stoneT,uv,-.82).g;
  float detail=texture(stoneT,uv*3.1,-.74).g;
  float base=texture(stoneT,uv.yx*.426).r;
  float tone=clamp(.63+(grit-.56)*1.94+(base-.62)*1.11+(detail-.56)*1.49,.08,1.29);
  float shade=.86+.25*fract(id*17.73);
  float albedo=shade*tone*(stone?1.12:floorTile?.92:mat==4.?.61:.79);
  if(mat==2.) albedo*=.86;
  // Paired chisel cuts across several courses on the face of the portal.
  if(mat==1.){
    vec2 g=vec2(abs(local.x),local.y);
    float v=abs(g.y-10.4);
    float d=abs(v-.92*g.x);
    float groove=abs(d-.11);
    float edge=max(.008,fwidth(d)*.7);
    float mark=smoothstep(.83,1.42,g.x)*(1.-smoothstep(6.7,7.2,g.x));
    albedo*=1.-mark*.85*(1.-smoothstep(.012,.036+edge,groove));
    albedo+=mark*.23*exp(-sq((groove-.055)/edge));
  }
  vec3 l=-normalize(vec3(u.sun.xy,1.));
  vec3 h=normalize(l+v);
  float nl=max(0.,dot(n,l));
  float lit=nl>0.?irradiance(p,n):0.;
  // The deep joints face a bright light well. Their rough returns catch
  // diffuse light even at a glancing angle to the sun.
  float gap=abs(p.x)-u.music.x;
  float leak=exp(-.51*max(0.,gap)-.53*max(0.,p.z-1.6));
  float facing=mat==2.?max(0.,-sign(p.x)*n.x):0.;
  float well=leak*(.12+.89*facing+max(0.,-n.z)*.62);
  // Raking light from the aperture washes across the joints and picks out
  // one edge of each rib. Light falls off towards the back of the gallery.
  float rake=sat(dot(n,normalize(vec3(-p.x,4.-p.y,1.-p.z))));
  float portal=exp(-.095*abs(p.x)-.11*max(0.,p.z-2.));
  well+=portal*(.032+.68*rake*rake);
  float bounce=exp(-.072*p.z-.084*abs(p.x)-.034*p.y);
  float ao=.39+.61*smoothstep(-.05,1.8,p.y);
  if(floorTile){
    ao=(.25+.75*smoothstep(1.4,3.8,p.z))*(.48+.52*smoothstep(0.,2.8,abs(abs(p.x)-16.)-1.6));
    // Two pairs of narrow inlaid bronze rails along the processional path.
    float line=min(abs(abs(abs(p.x)-4.25)-.19),abs(abs(p.z-5.8)-.24));
    float rail=1.-smoothstep(.026,.062+fwidth(line),line);
    albedo=mix(albedo,.42,.29)*(1.-.72*rail);
    float reflected=exp(-abs(p.x-u.cam.x*p.z/max(1.,u.cam.z))*.72);
    well+=reflected*(.38+.62*rail)*exp(-.057*p.z);
  }
  if(mat==4.){
    float sideLight=exp(-.084*abs(p.z-6.));
    well+=sideLight*(.008+.098*sat(-n.x*sign(p.x))+.024*max(0.,-n.z));
    albedo*=.72;
  }
  float indirect=(.026+.036*bounce)*ao*(.58+.42*sat(n.y+.68));
  if(mat==5.) indirect+=.042;
  float spec=pow(max(0.,dot(n,h)),floorTile?52.:17.)*(.032+.21*base);
  vec3 c=albedo*u.colB.rgb*indirect*mix(.44,1.12,sat(n.y*.27+n.z*.45+.52));
  c+=u.colA.rgb*(albedo*(well*.66+bounce*.056)*ao*(.42+.37*u.music.x)+
       (albedo*(.86*nl+.08)+spec)*lit)*u.fx.x;
  fragColor=vec4(c,1./gl_FragCoord.w);
}
`;

// Integrate the visible part of each ray in the same shadow map as the stone.
// Jitter both across neighbouring rays and between temporal samples.
export const HAZE = FS_IO + COMMON + SHADOW + /* glsl */ `
uniform sampler2D sceneT,noiseT;
void main(){
  vec3 ray=viewRay(plane(vUv));
  float z=textureLod(sceneT,vUv,0.).a;
  float jitter=ign(gl_FragCoord.xy);
  // Restrict the integration to the interval in front of the light well.
  float endZ=min(z,(u.cam.z+.3)/max(.001,-ray.z));
  float stepZ=endZ/40.;
  vec3 d=ray*stepZ, p=u.cam.xyz+d*jitter;
  vec3 q=solar(p),dq=solar(d)-solar(vec3(0));
  float sum=0.;
  for(int i=0;i<40;i++){
    sum+=visible(q);
    q+=dq;
  }
  float len=length(ray);
  float g=sat(-dot(ray/len,normalize(vec3(u.sun.xy,1.))));
  float mist=sum*len*stepZ*(.054+.033*g*g+.045*pow(g,16.));
  mist=mist/(1.+4.8*mist);
  // A low cloud rolls along the foot of the wall after each impact.
  float t=clamp((3.7-u.cam.z)/min(-.001,ray.z),0.,z);
  vec3 b=u.cam.xyz+ray*t;
  vec2 uv=b.xy*.12-vec2(.045,.09)*u.fx.w;
  vec2 f=textureLod(noiseT,uv*.27,0.).xy;
  float smoke=textureLod(noiseT,uv*.77+.24*f,0.).z;
  float rise=u.music.y+.55*u.music.z;
  float fog=exp(-abs(b.x)*.31-abs(b.z-3.7)*.95-max(0.,b.y)*1.1/(.4+rise+f.x));
  float dust=fog*smoke*(.35+rise);
  mist*=.66+.6*f.y;
  fragColor=vec4(mist,dust,1.-exp(-.009*len*z),z);
}
`;

export const AIR = FS_IO + COMMON + SCATTER;

export const PARTICLE_VS = PROJECT + SHADOW + /* glsl */ `
out vec3 tint;
flat out vec2 chip;
float hash(float n){return fract(sin(n)*43758.5453);}
void main(){
  float i=float(gl_VertexID)+1.;
  vec3 r=vec3(hash(i*1.27),hash(i*7.52),hash(i*23.75));
  float t=u.fx.w;
  vec3 p=vec3(25.,21.,27.)*r-vec3(12.5,0.,-1.8);
  p+=vec3(.39*sin(t*.4+i),.34*cos(t*.62+i),.35*sin(t*.6+i));
  float radius=.011+.025*hash(i*41.7);
  float energy=.29+1.24*hash(211.*i)+1.2*u.music.w;
  chip=vec2(0.);
  if(gl_VertexID<${BURSTS * 48}){
    vec4 b=u.burst[gl_VertexID/48];
    float age=b.x;
    float vy=r.y*1.7;
    float land=(vy+sqrt(vy*vy+19.62*b.z))/9.81;
    float bounce=max(0.,age-land);
    p=vec3(b.y+(r.x-.5)*(.31+age*2.7),b.z+age*(vy-4.905*age),2.04+r.z*(.24+age*1.1));
    if(bounce>0.)p.y=bounce*(.22*land*9.81-4.905*bounce);
    radius=(.018+.064*hash(i*3.))*b.w;
    chip=vec2(1.,age*(r.z-.5)*15.+i);
    if(p.y<0. || age>3.){gl_Position=vec4(2.,2.,2.,1.);gl_PointSize=1.;return;}
  }
  gl_Position=project(p);
  float px=radius*u.cam.w*u.rres.y/max(.2,gl_Position.w);
  gl_PointSize=clamp(px,1.,9.);
  tint=u.colA.rgb*u.fx.x*energy*(.002+visible(solar(p)))*min(1.,px*px);
}
`;
export const PARTICLE_FS = /* glsl */ `
in vec3 tint;
flat in vec2 chip;
out vec4 fragColor;
void main(){
  vec2 v=gl_PointCoord*2.-1.;
  if(chip.x>0.){
    vec2 dir=vec2(cos(chip.y),sin(chip.y));
    vec2 p=vec2(dot(v,dir),dot(v,vec2(-dir.y,dir.x)));
    if(abs(p.x+.21*p.y)+1.4*abs(p.y)>.91) discard;
    fragColor=vec4(vec3(.012)+tint*(p.y>.0?.078:.015),1./gl_FragCoord.w);
  } else fragColor=vec4(tint*max(0.,1.-dot(v,v)),0.);
}
`;
