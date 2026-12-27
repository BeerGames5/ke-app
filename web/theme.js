"use strict";
// Kleuren van de app, afgeleid van de kleur van je filament. Het printerscherm
// gebruikt dezelfde filamentkleur in een donker ontwerp (bridge/ke_theme.py).
const Theme = (() => {
  const DEFAULT = "#3d7eff";
  const SWATCHES = [["#f97316", "Oranje"], ["#3d7eff", "Blauw"], ["#26a69a", "Teal"], ["#8b5cf6", "Paars"], ["#ec4899", "Roze"], ["#ef4444", "Rood"],
    ["#f5b81f", "Geel"], ["#4fae4e", "Groen"], ["#e8e8e6", "Wit"], ["#6b7280", "Grijs of zwart"]];

  function toOklch(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    const bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, Math.hypot(a, bb), Math.atan2(bb, a)];
  }
  function linear(L, C, h) {
    const a = C * Math.cos(h), b = C * Math.sin(h);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
  }
  function rgb(L, C, h) {
    let v = linear(L, C, h);
    while (C > 0.001 && !v.every((x) => x >= -0.002 && x <= 1.002)) { C *= 0.94; v = linear(L, C, h); }
    return v.map((x) => Math.max(0, Math.min(1, x))).map((x) => Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)));
  }
  const valid = (hex) => /^#[0-9a-f]{6}$/i.test(hex || "");

  function make(hex) {
    let [L, C, h] = toOklch(valid(hex) ? hex : DEFAULT);
    C = C < 0.02 ? 0 : Math.min(C, 0.2);
    const m = Math.max(0.42, Math.min(0.95, L));                  // het model zelf
    const s = L > 0.86 ? 0.82 : 0.905, k = Math.min(C, 0.055);     // podium: iets donkerder bij wit of geel filament
    return {
      "stage-a": rgb(s, k, h), "stage-b": rgb(s + 0.05, k * 0.55, h), "stage-c": rgb(s + 0.015, k * 0.85, h),
      "stage-ink": rgb(0.42, Math.min(C, 0.07), h), glow: rgb(s - 0.3, Math.min(C, 0.12), h),
      fil: rgb(Math.max(0.5, Math.min(0.9, L)), C, h), "fil-ink": L > 0.58 ? [22, 24, 29] : [255, 255, 255], "fil-soft": rgb(0.94, Math.min(C, 0.03), h),
      outer: rgb(m, C, h), inner: rgb(m - 0.07, C * 0.95, h), skin: rgb(Math.min(0.98, m + 0.07), C * 0.8, h), fill: rgb(m - 0.13, C * 0.85, h),
      aid: rgb(0.72, 0.012, h), shade: rgb(m - 0.3, C * 0.75, h), plate: rgb(s - 0.05, k, h), grid: rgb(s + 0.01, k, h),
    };
  }

  const api = { DEFAULT, SWATCHES, make, valid, hex: DEFAULT, now: null };
  api.apply = (hex) => {
    api.hex = valid(hex) ? hex.toLowerCase() : DEFAULT;
    api.now = make(api.hex);
    const root = document.documentElement.style;
    for (const [k, v] of Object.entries(api.now)) root.setProperty("--" + k, `rgb(${v.join(" ")})`);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = `rgb(${api.now["stage-a"].join(",")})`;
    window.dispatchEvent(new Event("themechange"));
  };
  return api;
})();
if (typeof document !== "undefined") { let c = null; try { c = localStorage.getItem("ke.kleur"); } catch {} Theme.apply(c); }
if (typeof module !== "undefined") module.exports = Theme;
