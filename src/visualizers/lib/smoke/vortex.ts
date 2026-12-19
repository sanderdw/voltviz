/** Unit vortex in its own frame. The renderer supplies a turbulence field
 * eddy(p) and projects the rolled sheet into its own lighting environment. */
export const VORTEX = /* glsl */ `
vec3 vortexPoint(float a, float k, float seed, float t, float breakup, float gust, out vec2 density) {
  vec2 axis = vec2(cos(a),sin(a));
  float roll = t + seed + .32*sin(a*3.+seed+.37*t);
  // Differential rotation wraps a radial sheet into the core. The outer
  // edge lags behind and tears as it meets the cross-draft.
  float skirt = k*k*k;
  float winding = 17.*k + roll + 1.8*sin(roll*.7+4.*k);
  float minor = .017+.121*k+.175*skirt;
  vec2 slice = minor*vec2(cos(winding),sin(winding));
  float shed = skirt*skirt;
  slice.y += shed*(.24+.19*sin(4.*a+roll));
  float lobe = sin(a*3.+roll)*.021 + sin(a*5.-seed-.8*t)*.012;
  vec3 q = vec3(axis*(1.+slice.x+lobe),slice.y);
  vec3 drift = vec3(seed,.23*t,-.26*t);
  vec3 n = eddy(q*2.7+drift);
  vec3 m = eddy(q*7.+n*1.6-drift);
  vec3 f = eddy(q*18.+m*1.4+drift);
  float loose = .037+.32*skirt + breakup*(.18+.92*k);
  q += loose*(n+ .54*m + .22*f + .09*eddy(q*46.+f+drift));
  q.y += gust*sin(2.*a+seed+t)*(.14+skirt);
  density = vec2((.78+.39*n.x+.25*m.y)*(1.-.28*skirt), n.y);
  return q;
}
`;
