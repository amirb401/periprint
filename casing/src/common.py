"""Geometry helpers shared by the concepts (build123d algebra API)."""
from __future__ import annotations

from dataclasses import dataclass, field

from build123d import (Align, Axis, Box, Cone, Cylinder, Plane, Polygon, Pos,
                       Rot, Sphere, extrude, fillet)

MIN = Align.MIN
CEN = Align.CENTER


def box(x0, x1, y0, y1, z0, z1):
    """Axis-aligned box from min/max coordinates."""
    return Pos(x0, y0, z0) * Box(x1 - x0, y1 - y0, z1 - z0, align=(MIN, MIN, MIN))


def cbox(sx, y0, y1, z0, z1, cx=0.0):
    """Box centred on X (width sx) spanning y0..y1, z0..z1."""
    return box(cx - sx / 2, cx + sx / 2, y0, y1, z0, z1)


def rbox(sx, sy, sz, r, at=(0, 0, 0), edges="all"):
    """Rounded box centred in X, min corner at Y=at[1], Z=at[2]."""
    b = Box(sx, sy, sz, align=(CEN, MIN, MIN))
    if r > 0:
        sel = b.edges() if edges == "all" else b.edges().filter_by(getattr(Axis, edges.upper()))
        b = fillet(sel, r)
    return Pos(*at) * b


def slab_box(sx, sy, sz, r_corner, chamfer, at=(0, 0, 0)):
    """Box centred in X (min Y/Z at `at`): the 4 edges running along Y get radius
    r_corner, and both Y-face loops get a 45 deg chamfer. Either Y face can sit on the
    bed with no overhang steeper than 45 deg (PETG-friendly, nothing droops)."""
    b = Box(sx, sy, sz, align=(CEN, MIN, MIN))
    b = fillet(b.edges().filter_by(Axis.Y), r_corner)
    faces = b.faces().sort_by(Axis.Y)
    from build123d import chamfer as _chamfer
    b = _chamfer(faces[0].edges() + faces[-1].edges(), chamfer)
    return Pos(*at) * b


def cyl_x(r, length, cx=0.0, y=0.0, z=0.0):
    """Cylinder along X centred at (cx, y, z)."""
    return Pos(cx, y, z) * Rot(0, 90, 0) * Cylinder(r, length)


def cyl_y(r, y0, y1, x=0.0, z=0.0):
    """Cylinder along Y from y0 to y1 at (x, z)."""
    return Pos(x, (y0 + y1) / 2, z) * Rot(90, 0, 0) * Cylinder(r, abs(y1 - y0))


def cyl_z(r, z0, z1, x=0.0, y=0.0):
    return Pos(x, y, z0) * Cylinder(r, z1 - z0, align=(CEN, CEN, MIN))


def cone_y(r0, r1, y0, y1, x=0.0, z=0.0):
    """Cone along +Y: radius r0 at y0, r1 at y1 (y1 > y0)."""
    return Pos(x, y0, z) * Rot(-90, 0, 0) * Cone(r0, r1, y1 - y0, align=(CEN, CEN, MIN))


def cone_x(r0, r1, x0, x1, y=0.0, z=0.0):
    """Cone along +X: radius r0 at x0, r1 at x1."""
    return Pos(x0, y, z) * Rot(0, 90, 0) * Cone(r0, r1, x1 - x0, align=(CEN, CEN, MIN))


def sphere(r, x, y, z):
    return Pos(x, y, z) * Sphere(r)


def yz_prism(pts, width, cx=0.0):
    """Extrude a polygon drawn in the (Y, Z) plane symmetrically along X."""
    face = Plane.YZ * Polygon(*pts, align=None)
    return Pos(cx - width / 2, 0, 0) * extrude(face, amount=width)


def tear_bar(p, length, height, thick):
    """Serrated tear bar: sawtooth plate in XZ (teeth on the top edge, Z 0..height),
    thickness along +Y from 0."""
    pitch, th = p.tear_pitch, p.tear_tooth_h
    n = int(length // pitch)
    x0 = -n * pitch / 2
    pts = [(x0, 0.0), (-x0, 0.0)]
    base = height - th
    # teeth from right to left
    for i in range(n, 0, -1):
        xr = x0 + i * pitch
        pts.append((xr, base))
        pts.append((xr - pitch / 2, height))
    pts.append((x0, base))
    face = Plane.XZ * Polygon(*pts, align=None)   # (u, v) -> (X, Z)
    solid = extrude(face, amount=thick)
    bb = solid.bounding_box()
    return Pos(0, -bb.min.Y, -bb.min.Z) * solid   # spans Y 0..thick, Z 0..height


def tear_plate(p, length, depth, thick, teeth="+Y"):
    """Flat serrated tear plate lying in XY (Z 0..thick). Tooth tips sit on Y=0 and
    point towards `teeth` ('+Y' or '-Y'); the plate body extends the other way."""
    bar = tear_bar(p, length, depth, thick)            # XZ plate, teeth at Z=depth
    flat = Rot(90, 0, 0) * bar                          # teeth now at Y=-depth, Z 0..thick
    flat = Pos(0, depth, 0) * flat                      # tips on Y=0, body Y 0..depth
    if teeth == "+Y":
        flat = Rot(0, 0, 180) * flat                    # tips on Y=0 pointing +Y, body Y<0
    bb = flat.bounding_box()
    return Pos(0, 0, -bb.min.Z) * flat


@dataclass
class PartSpec:
    name: str
    shape: object
    kind: str = "print"          # print | ghost | hardware
    color: str = "#d9d4cc"
    explode: tuple = (0, 0, 0)
    material: str = "PLA / PETG"
    note: str = ""
    print_orient: str = ""


@dataclass
class Concept:
    key: str
    title: str
    tagline: str
    pitch: str
    pros: list
    cons: list
    parts: list = field(default_factory=list)
    risk: str = ""
    surgery: str = ""
    dims: dict = field(default_factory=dict)
