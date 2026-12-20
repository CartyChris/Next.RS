# A seeded "beacon": a twisted torus-knot tube whose winding, twist and ribbing come from the
# seed. Returns flat lists (positions x,y,z per vertex; indices three per triangle) that the
# page validates and renders. Pure Python: runs on MicroPython in the page and on CPython.
import math

MAX_VERTICES = 50000


class Rng:
    # xorshift32: same sequence on every Python, no dependency on `random`.
    def __init__(self, seed):
        self.s = (int(seed) & 0xFFFFFFFF) or 0x9E3779B9

    def next(self):
        s = self.s
        s ^= (s << 13) & 0xFFFFFFFF
        s ^= s >> 17
        s ^= (s << 5) & 0xFFFFFFFF
        self.s = s
        return s / 4294967296.0

    def range(self, lo, hi):
        return lo + (hi - lo) * self.next()

    def choice(self, items):
        return items[int(self.next() * len(items)) % len(items)]


def knot(u, p, q, radius):
    qu = q / p * u
    cs = math.cos(qu)
    return (radius * (2 + cs) * 0.5 * math.cos(u), radius * (2 + cs) * 0.5 * math.sin(u), radius * math.sin(qu) * 0.5)


def sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def unit(a):
    n = math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) or 1.0
    return (a[0] / n, a[1] / n, a[2] / n)


def build(seed, params=None):
    params = params or {}
    tubular = int(params.get("tubular", 220))
    radial = int(params.get("radial", 18))
    if tubular < 3 or radial < 3:
        raise ValueError("tubular and radial must be at least 3")
    if (tubular + 1) * (radial + 1) > MAX_VERTICES:
        raise ValueError("mesh would have more than %d vertices" % MAX_VERTICES)
    rng = Rng(seed)
    p, q = rng.choice([(2, 3), (3, 5), (2, 5), (3, 7), (4, 7), (5, 8)])
    radius = float(params.get("radius", 1.0))
    tube = radius * rng.range(0.12, 0.22)
    twist = rng.range(-3.0, 3.0)
    ribs = int(rng.range(3, 12))
    rib_depth = rng.range(0.08, 0.35)
    phase = rng.range(0.0, 2 * math.pi)

    positions = []
    span = p * 2 * math.pi
    for i in range(tubular + 1):
        u = i / tubular * span
        p1 = knot(u, p, q, radius)
        p2 = knot(u + 0.01, p, q, radius)
        t = sub(p2, p1)
        n = (p2[0] + p1[0], p2[1] + p1[1], p2[2] + p1[2])
        b = unit(cross(t, n))
        n = unit(cross(b, t))
        swell = 1 + rib_depth * math.sin(ribs * u + phase)
        for j in range(radial + 1):
            v = j / radial * 2 * math.pi + twist * u / p
            cx = -tube * swell * math.cos(v)
            cy = tube * swell * math.sin(v)
            positions.append(p1[0] + cx * n[0] + cy * b[0])
            positions.append(p1[1] + cx * n[1] + cy * b[1])
            positions.append(p1[2] + cx * n[2] + cy * b[2])

    indices = []
    row = radial + 1
    for i in range(1, tubular + 1):
        for j in range(1, radial + 1):
            a = row * (i - 1) + (j - 1)
            b = row * i + (j - 1)
            c = row * i + j
            d = row * (i - 1) + j
            indices.extend((a, b, d, b, c, d))

    return {
        "positions": positions,
        "indices": indices,
        "info": {"seed": int(seed), "p": p, "q": q, "twist": twist, "ribs": ribs, "vertices": len(positions) // 3},
    }
