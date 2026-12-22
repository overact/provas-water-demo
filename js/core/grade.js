/**
 * grade.js — the display grade, shared by the terrain blit (main.js) and the water shader (water.js).
 *
 * Contrast and saturation work on display-encoded values. Applied to linear light, a contrast of 1.1
 * around 0.5 sends everything darker than about 67/255 to pure black: shaded hills, roads and deep water.
 */
export const GRADE = { saturation: 1.36, contrast: 1.14, lift: 0.0 };

export const GRADE_GLSL = /* glsl */`
vec3 displayGrade(vec3 c, float saturation, float contrast, float lift) {
  c = pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, saturation);
  c = clamp((c - 0.45) * contrast + 0.45 + lift * (1.0 - l), 0.0, 1.0);
  return pow(c, vec3(2.2));
}
`;
