"""Kleuren van het printerscherm, afgeleid van de kleur van het filament.

De app rekent in web/theme.js met dezelfde kleurruimte, maar heeft een licht ontwerp.
"""
import math

DEFAULT = "#f97316"
SWATCHES = ["#f97316", "#3d7eff", "#26a69a", "#8b5cf6", "#ec4899", "#ef4444", "#f5b81f", "#4fae4e", "#e8e8e6", "#6b7280"]


def _to_oklch(hexa):
    rgb = [int(hexa[i:i + 2], 16) / 255.0 for i in (1, 3, 5)]
    r, g, b = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb]
    l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b) ** (1 / 3.0)
    m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b) ** (1 / 3.0)
    s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b) ** (1 / 3.0)
    a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
    bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    return 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, math.hypot(a, bb), math.atan2(bb, a)


def _linear(L, C, h):
    a, b = C * math.cos(h), C * math.sin(h)
    l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
    return (4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)


def _rgb(L, C, h):
    while True:                       # past de kleur niet op het scherm, dan iets minder fel
        v = _linear(L, C, h)
        if C <= 0.001 or all(-0.002 <= x <= 1.002 for x in v):
            break
        C *= 0.94
    v = [max(0.0, min(1.0, x)) for x in v]
    return tuple(int(round(255 * (12.92 * x if x <= 0.0031308 else 1.055 * x ** (1 / 2.4) - 0.055))) for x in v)


def theme(hexa):
    try:
        L, C, h = _to_oklch(hexa)
    except (ValueError, IndexError, TypeError):
        L, C, h = _to_oklch(DEFAULT)
    C = 0.0 if C < 0.02 else min(C, 0.19)
    s = max(0.68, min(0.93, L + 0.03))       # op een donker scherm mag het model nooit wegvallen
    grey = {"key": ((51, 55, 62), (36, 39, 44), (82, 87, 95)), "pan": ((36, 39, 44), (27, 29, 33), (56, 60, 66)), "off": ((32, 34, 39), (27, 29, 33), (42, 45, 50)),
            "down": ((78, 84, 94), (62, 67, 75), (110, 116, 126)), "on": ((66, 72, 81), (47, 51, 58), (104, 110, 120)), "well": ((14, 15, 17), (17, 18, 21), (14, 15, 17))}
    return {
        "ink": (243, 244, 245), "dim": (154, 160, 168), "mute": (92, 97, 105), "track": (52, 56, 63), "tick": (74, 79, 87),
        "accent": _rgb(max(s, 0.74), C * 0.95, h), "arc0": _rgb(s - 0.08, C * 1.08, h), "arc1": _rgb(min(0.95, s + 0.1), C * 0.75, h - 0.0),
        "go_ink": _rgb(0.2, C * 0.35, h),
        "slab": dict(grey, go=(_rgb(min(0.95, s + 0.06), C * 0.88, h), _rgb(s - 0.035, C, h), _rgb(min(0.98, s + 0.17), C * 0.5, h)),
                     godown=(_rgb(s - 0.06, C, h), _rgb(s - 0.1, C, h), _rgb(s, C * 0.9, h))),
        "outer": _rgb(s, C, h), "inner": _rgb(s - 0.08, C * 0.95, h), "skin": _rgb(min(0.96, s + 0.08), C * 0.8, h),
        "fill": _rgb(s - 0.15, C * 0.85, h), "aid": (110, 116, 124), "shade": _rgb(s - 0.36, C * 0.6, h), "ghost": (62, 67, 75),
    }
