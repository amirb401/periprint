"""
Concept B production export (PETG, Bambu P1S).

    python casing/src/build_b_final.py

Writes
  casing/out/b_slab/final/      STL per part (print orientation), plate 3MFs, usbc + steel variants
  casing/out/b_slab/fit_test/   STL per coupon piece, one 3MF plate per coupon
  casing/out/b_slab/plates.json estimates (filament g / m, print time) per plate
  casing/out/k_fittest/         fit kit laid out for the preview + manifest entry "K"
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import trimesh
from build123d import Mesher, Pos, export_step

sys.path.insert(0, str(Path(__file__).parent))
import concept_b_slab  # noqa: E402
import fit_test_b  # noqa: E402
from fit_test_b import (ROT_CHEST_DOWN, ROT_FRONT_DOWN, ROT_HEAD_DOWN, ROT_NONE,  # noqa: E402
                        to_bed)
from params import petg  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out"
FINAL = OUT / "b_slab" / "final"
FIT = OUT / "b_slab" / "fit_test"
BED = 256.0
MARGIN = 14.0
SPACING = 8.0

# rough P1S PETG model (validate in Bambu Studio - shown as estimates only)
Q_MM3_S = 7.0          # effective average volumetric rate incl. slow outer walls / bridges
LAYER_OVERHEAD_S = 2.5  # z-move, wipe, retract, travel per layer
WARMUP_MIN = 5.0       # heat + auto bed level + purge line (reported separately)
FIL_AREA = math.pi * 0.875 ** 2   # 1.75 mm filament, mm2

PRINT_ORIENT = {
    "body": ROT_FRONT_DOWN, "back_cover": ROT_CHEST_DOWN, "roll_door": ROT_CHEST_DOWN,
    "tear_bar": ROT_NONE, "button_plunger": ROT_HEAD_DOWN,
}


def mesh_of(shape):
    m = Mesher()
    m.add_shape(shape, linear_deflection=0.03, angular_deflection=0.2)
    tmp = FINAL.parent / "_tmp.stl"
    m.write(str(tmp))
    mesh = trimesh.load(tmp, force="mesh")
    tmp.unlink()
    return mesh


def write_stl(shape, path: Path):
    m = Mesher()
    m.add_shape(shape, linear_deflection=0.03, angular_deflection=0.2)
    m.write(str(path))
    mesh = trimesh.load(path, force="mesh")
    return mesh


def petg_mass(mesh, p, shell=1.2):
    v = mesh.volume / 1000.0
    skin = min(v, mesh.area * shell / 1000.0)
    return p.pla_density * (skin + p.infill * max(0.0, v - skin)), (skin + p.infill * max(0.0, v - skin))


def arrange(items):
    """Shelf-pack (name, shape) items (already print-oriented, min z = 0) on the 256 bed."""
    placed, x, y, row_h = [], MARGIN, MARGIN, 0.0
    items = sorted(items, key=lambda it: -it[1].bounding_box().size.Y)
    for name, s in items:
        bb = s.bounding_box()
        w, h = bb.size.X, bb.size.Y
        if x + w > BED - MARGIN:
            x, y, row_h = MARGIN, y + row_h + SPACING, 0.0
        if y + h > BED - MARGIN:
            raise RuntimeError(f"plate overflow at {name}")
        placed.append((name, Pos(x - bb.min.X, y - bb.min.Y, -bb.min.Z) * s))
        x += w + SPACING
        row_h = max(row_h, h)
    # centre the whole layout on the bed
    xs = [s.bounding_box() for _, s in placed]
    minx, maxx = min(b.min.X for b in xs), max(b.max.X for b in xs)
    miny, maxy = min(b.min.Y for b in xs), max(b.max.Y for b in xs)
    dx, dy = BED / 2 - (minx + maxx) / 2, BED / 2 - (miny + maxy) / 2
    return [(n, Pos(dx, dy, 0) * s) for n, s in placed]


def name_3mf_objects(path: Path, names):
    """lib3mf leaves <object> unnamed; add name="" so Bambu Studio shows real part names."""
    import re
    import zipfile
    with zipfile.ZipFile(path) as z:
        files = {n: z.read(n) for n in z.namelist()}
    xml = files["3D/3dmodel.model"].decode("utf8")
    del names

    def sub(m):
        tag = m.group(0)
        pn = re.search(r'partnumber="([^"]+)"', tag)
        if " name=" in tag or not pn:
            return tag
        return tag.replace("<object ", f'<object name="{pn.group(1)}" ', 1)
    files["3D/3dmodel.model"] = re.sub(r"<object [^>]*>", sub, xml).encode("utf8")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for n, data in files.items():
            z.writestr(n, data)


def write_plate(items, path: Path, p, layer_h=0.2):
    for n, s in items:
        assert len(s.solids()) == 1, f"{n} has {len(s.solids())} solids - would print as loose pieces"
    placed = arrange(items)
    m = Mesher()
    for name, s in placed:
        m.add_shape(s, linear_deflection=0.03, angular_deflection=0.2, part_number=name)
    m.write(str(path))
    name_3mf_objects(path, [n for n, _ in placed])
    vol_cm3, grams, zmax, ok = 0.0, 0.0, 0.0, True
    for name, s in placed:
        mesh = mesh_of(s)
        ok &= bool(mesh.is_watertight and mesh.is_volume)
        g, v = petg_mass(mesh, p)
        grams += g
        vol_cm3 += v
        zmax = max(zmax, s.bounding_box().max.Z)
    layers = math.ceil(zmax / layer_h)
    t_min = (vol_cm3 * 1000 / Q_MM3_S + layers * LAYER_OVERHEAD_S) / 60.0
    return dict(file=str(path.relative_to(OUT)).replace("\\", "/"), objects=[n for n, _ in placed],
                grams=round(grams, 1), meters=round(vol_cm3 * 1000 / FIL_AREA / 1000, 2),
                height_mm=round(zmax, 1), layers=layers, layer_h=layer_h,
                print_min=round(t_min), warmup_min=WARMUP_MIN, watertight=ok)


def main():
    p = petg()
    FINAL.mkdir(parents=True, exist_ok=True)
    FIT.mkdir(parents=True, exist_ok=True)
    for d in (FINAL, FIT):
        for f in d.rglob("*"):
            if f.is_file():
                f.unlink()
    report = {"profile": "PETG / Bambu P1S 0.4", "params": {k: getattr(p, k) for k in (
        "clr", "fit_slide", "fit_seam", "fit_pin", "knuckle_clr", "knuckle_gap", "usb", "tear",
        "tear_pitch", "tear_tooth_h", "wall", "wall_face", "bed_chamfer")}, "parts": [], "plates": []}

    # ---------------- final parts ----------------
    con = concept_b_slab.build(p)
    oriented = {}
    for s in con.parts:
        if s.kind != "print":
            continue
        o = to_bed(s.shape, PRINT_ORIENT[s.name])
        oriented[s.name] = o
        mesh = write_stl(o, FINAL / f"B_{s.name}.stl")
        export_step(s.shape, str(FINAL / f"B_{s.name}.step"))
        g, _ = petg_mass(mesh, p)
        report["parts"].append(dict(name=s.name, file=f"b_slab/final/B_{s.name}.stl",
                                    extent=[round(v, 1) for v in (mesh.bounds[1] - mesh.bounds[0])],
                                    grams=round(g, 1), watertight=bool(mesh.is_watertight and mesh.is_volume),
                                    orient=s.print_orient))
    report["plates"].append(dict(name="B plate 1 - shell (micro-USB)", **write_plate(
        [(n, oriented[n]) for n in ("body", "back_cover", "roll_door")], FINAL / "B_plate1_shell_microUSB.3mf", p)))
    report["plates"].append(dict(name="B plate 2 - small parts (0.12 mm layers)", **write_plate(
        [("tear_bar", oriented["tear_bar"]), ("tear_bar_spare", oriented["tear_bar"]),
         ("button_plunger", oriented["button_plunger"]), ("button_plunger_spare", oriented["button_plunger"])],
        FINAL / "B_plate2_small_parts.3mf", p, layer_h=0.12)))

    # ---------------- variants ----------------
    vdir = FINAL / "variants"
    vdir.mkdir(exist_ok=True)
    con_c = concept_b_slab.build(petg(usb="usbc"))
    body_c = to_bed(next(s.shape for s in con_c.parts if s.name == "body"), ROT_FRONT_DOWN)
    mc = write_stl(body_c, vdir / "B_body_USBC.stl")
    report["parts"].append(dict(name="body (USB-C variant)", file="b_slab/final/variants/B_body_USBC.stl",
                                extent=[round(v, 1) for v in (mc.bounds[1] - mc.bounds[0])],
                                grams=round(petg_mass(mc, p)[0], 1), watertight=bool(mc.is_watertight and mc.is_volume),
                                orient="Outer face down"))
    report["plates"].append(dict(name="B plate 1 - shell (USB-C variant)", **write_plate(
        [("body_usbc", body_c), ("back_cover", oriented["back_cover"]), ("roll_door", oriented["roll_door"])],
        vdir / "B_plate1_shell_USBC.3mf", p)))
    con_s = concept_b_slab.build(petg(tear="steel"))
    carrier = to_bed(next(s.shape for s in con_s.parts if s.name == "tear_bar"), ROT_NONE)
    ms = write_stl(carrier, vdir / "B_tear_carrier_STEEL.stl")
    report["parts"].append(dict(name="tear carrier (steel-strip variant)", file="b_slab/final/variants/B_tear_carrier_STEEL.stl",
                                extent=[round(v, 1) for v in (ms.bounds[1] - ms.bounds[0])],
                                grams=round(petg_mass(ms, p)[0], 1), watertight=bool(ms.is_watertight and ms.is_volume),
                                orient="Flat, pocket up"))

    # ---------------- fit-test kit ----------------
    kit = fit_test_b.build(p)
    kit_parts_preview = []
    colors = {"a": "#c9b79c", "b": "#9fb4c7", "c": "#b9c9a3"}
    for key, cpn in kit.items():
        for name, shp in cpn["pieces"]:
            mesh = write_stl(shp, FIT / f"B_fit_{name}.stl")
            report["parts"].append(dict(name=f"fit {name}", file=f"b_slab/fit_test/B_fit_{name}.stl",
                                        extent=[round(v, 1) for v in (mesh.bounds[1] - mesh.bounds[0])],
                                        grams=round(petg_mass(mesh, p)[0], 1),
                                        watertight=bool(mesh.is_watertight and mesh.is_volume), orient="as exported"))
        layer = 0.2
        plate = write_plate(cpn["pieces"], FIT / f"B_fit_{key}_{cpn['title'].split()[0].lower()}.3mf", p, layer)
        report["plates"].append(dict(name=f"Fit test {key} - {cpn['title']}", checks=cpn["checks"], **plate))
        # preview layout: each coupon set as arranged on its plate (rows stacked below)
        for name, s in arrange(cpn["pieces"]):
            kit_parts_preview.append((key, name, s))

    (OUT / "b_slab" / "plates.json").write_text(json.dumps(report, indent=2))

    # ---------------- preview entry "K" ----------------
    kdir = OUT / "k_fittest"
    kdir.mkdir(exist_ok=True)
    for f in kdir.glob("*"):
        f.unlink()
    entries, allb = [], []
    by_key = {}
    for key, name, s in kit_parts_preview:
        by_key.setdefault(key, []).append((name, s))
    ycursor = 0.0
    for key in ("a", "b", "c"):                       # one row per coupon set
        items = by_key[key]
        bbs = [s.bounding_box() for _, s in items]
        minx, maxx = min(b.min.X for b in bbs), max(b.max.X for b in bbs)
        miny, maxy = min(b.min.Y for b in bbs), max(b.max.Y for b in bbs)
        for name, s in items:
            moved = Pos(-(minx + maxx) / 2, ycursor - maxy, 0) * s
            mesh = write_stl(moved, kdir / f"{name}.stl")
            allb.append(mesh.bounds)
            entries.append(dict(name=name, kind="print", color=colors[key], explode=[0, 0, 0],
                                file=f"k_fittest/{name}.stl", material="PETG", note=kit[key]["checks"],
                                print_orient="as laid out", extent_mm=[round(v, 2) for v in (mesh.bounds[1] - mesh.bounds[0])],
                                volume_cm3=round(mesh.volume / 1000, 2), triangles=int(len(mesh.faces)),
                                watertight=bool(mesh.is_watertight), winding_consistent=bool(mesh.is_winding_consistent),
                                is_volume=bool(mesh.is_volume), mass_g_pla15=round(petg_mass(mesh, p)[0], 1)))
        ycursor -= (maxy - miny) + 14.0
    span = -(ycursor + 14.0)
    mpath = OUT / "manifest.json"
    man = json.loads(mpath.read_text())
    man["concepts"] = [c for c in man["concepts"] if c["key"] != "K"]
    # bake the centring shift into the STLs (rows were laid out downwards from Y=0)
    for e in entries:
        f = OUT / e["file"]
        mesh = trimesh.load(f, force="mesh")
        mesh.apply_translation([0, span / 2, 0])
        mesh.export(f)
    allb = [[b[0] + [0, span / 2, 0], b[1] + [0, span / 2, 0]] for b in allb]
    import numpy as np
    lo = np.min([b[0] for b in allb], axis=0)
    hi = np.max([b[1] for b in allb], axis=0)
    size = [round(float(v), 1) for v in (hi - lo)]
    fit_plates = [pl for pl in report["plates"] if pl["name"].startswith("Fit")]
    man["concepts"].append(dict(
        key="K", slug="k_fittest", title="Fit-test kit", tagline="Concept B - print these first",
        pitch=("Three small coupons cut straight from Slab's production geometry. Print, test with the real "
               "print core, board and a 22 mm roll, then report each one as tight / OK / loose. "
               + " ".join(f"{pl['name'].split(' - ')[0].replace('Fit test ', '').upper()}: {pl['checks']}" for pl in fit_plates)),
        pros=[f"{pl['name']}: ~{pl['print_min']} min, ~{pl['grams']} g" for pl in fit_plates],
        cons=["Times/grams are estimates - slice in Bambu Studio for exact numbers",
              "Label text is the nominal (CAD) size - measure the print too"],
        risk="None", surgery="None - test before cutting anything",
        size_mm_WxTxH=size,
        tab_sub=f"3 plates · ~{sum(pl['print_min'] for pl in fit_plates)} min",
        stats=[["Plates", "3 (a · b · c)"],
               ["Print time", f"≈ {sum(pl['print_min'] for pl in fit_plates)} min total"],
               ["Filament", f"≈ {round(sum(pl['grams'] for pl in fit_plates))} g · {round(sum(pl['meters'] for pl in fit_plates), 1)} m"],
               ["Longest plate", f"≈ {max(pl['print_min'] for pl in fit_plates)} min"]],
        enclosure_volume_cm3=0, material="PETG", mass_g_pla15=round(sum(pl["grams"] for pl in fit_plates), 1),
        parts=entries, interference=[]))
    man["concepts"].sort(key=lambda c: c["key"])
    mpath.write_text(json.dumps(man, indent=2))

    # ---------------- console summary ----------------
    bad = [x["name"] for x in report["parts"] if not x["watertight"]] + \
          [x["name"] for x in report["plates"] if not x["watertight"]]
    for x in report["parts"]:
        print(f"  {'OK ' if x['watertight'] else 'BAD'} {x['name']:34s} {x['extent']} {x['grams']} g")
    for pl in report["plates"]:
        print(f"  PLATE {pl['name']:44s} {pl['grams']:6.1f} g {pl['meters']:5.2f} m  "
              f"~{pl['print_min']:3d} min (+{pl['warmup_min']:.0f} warm-up)  h={pl['height_mm']} {'OK' if pl['watertight'] else 'BAD'}")
    print("all watertight:", not bad, bad)
    return 0 if not bad else 1


if __name__ == "__main__":
    sys.exit(main())
