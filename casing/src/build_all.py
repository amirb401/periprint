"""
Build every concept, export STL (+ STEP for print parts), validate meshes, write manifest.

    python casing/src/build_all.py            # all concepts
    python casing/src/build_all.py A C        # subset
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import trimesh
from build123d import Mesher, export_step

sys.path.insert(0, str(Path(__file__).parent))
import concept_a_pebble  # noqa: E402
import concept_b_slab  # noqa: E402
import concept_c_feeder  # noqa: E402
from params import P, petg  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out"
BUILDERS = {"A": concept_a_pebble.build, "B": concept_b_slab.build, "C": concept_c_feeder.build}
SLUG = {"A": "a_pebble", "B": "b_slab", "C": "c_feeder"}


def export_mesh(shape, path: Path, lin=0.04, ang=0.25):
    m = Mesher()
    m.add_shape(shape, linear_deflection=lin, angular_deflection=ang)
    m.write(str(path))


def pla_mass(mesh: trimesh.Trimesh, p: P) -> float:
    """Rough FDM mass: solid skin of ~shell_depth on every surface, infill inside."""
    v = mesh.volume / 1000.0                       # cm3
    skin = min(v, mesh.area * p.shell_depth / 1000.0)
    return p.pla_density * (skin + p.infill * max(0.0, v - skin))


def check_interference(concept):
    prints = [s for s in concept.parts if s.kind == "print"]
    ghosts = [s for s in concept.parts if s.kind == "ghost"]
    issues = []
    for gpart in ghosts:
        for pp in prints:
            try:
                vol = (gpart.shape & pp.shape).volume
            except Exception:  # noqa: BLE001
                vol = float("nan")
            if vol > 1.0:
                issues.append(f"{gpart.name} x {pp.name}: {vol:.1f} mm3")
    return issues


def main(keys):
    p = P()
    manifest = {"generated": time.strftime("%Y-%m-%d %H:%M"), "concepts": []}
    mpath = OUT / "manifest.json"
    if mpath.exists() and keys != list(BUILDERS):
        old = json.loads(mpath.read_text())
        manifest["concepts"] = [c for c in old.get("concepts", []) if c["key"] not in keys]
    ok_all = True
    for k in keys:
        t0 = time.time()
        con = BUILDERS[k](petg() if k == "B" else p)
        d = OUT / SLUG[k]
        d.mkdir(parents=True, exist_ok=True)
        for f in d.glob("*"):
            if f.is_file():
                f.unlink()
        parts_out = []
        overall = None
        mass_total = 0.0
        for s in con.parts:
            stl = d / f"{s.name}.stl"
            export_mesh(s.shape, stl)
            mesh = trimesh.load(stl, force="mesh")
            bb = mesh.bounds
            ext = (bb[1] - bb[0]).round(2).tolist()
            info = {
                "name": s.name, "kind": s.kind, "color": s.color, "explode": list(s.explode),
                "file": f"{SLUG[k]}/{s.name}.stl", "material": s.material, "note": s.note,
                "print_orient": s.print_orient, "extent_mm": ext,
                "volume_cm3": round(mesh.volume / 1000, 2), "triangles": int(len(mesh.faces)),
                "watertight": bool(mesh.is_watertight),
                "winding_consistent": bool(mesh.is_winding_consistent),
                "is_volume": bool(mesh.is_volume),
            }
            if s.kind == "print":
                export_step(s.shape, str(d / f"{s.name}.step"))
                info["mass_g_pla15"] = round(pla_mass(mesh, p), 1)
                mass_total += info["mass_g_pla15"]
                ok_all &= info["watertight"] and info["is_volume"]
                overall = bb if overall is None else [
                    [min(overall[0][i], bb[0][i]) for i in range(3)],
                    [max(overall[1][i], bb[1][i]) for i in range(3)]]
            parts_out.append(info)
        size = [round(overall[1][i] - overall[0][i], 1) for i in range(3)]
        issues = check_interference(con)
        manifest["concepts"].append({
            "key": con.key, "slug": SLUG[k], "title": con.title, "tagline": con.tagline,
            "pitch": con.pitch, "pros": con.pros, "cons": con.cons, "risk": con.risk,
            "surgery": con.surgery, "size_mm_WxTxH": size,
            "enclosure_volume_cm3": round(size[0] * size[1] * size[2] / 1000, 1),
            "mass_g_pla15": round(mass_total, 1), "parts": parts_out,
            "material": "PETG" if k == "B" else "PLA",
            "interference": issues,
        })
        print(f"[{k}] {con.title}: {size[0]} x {size[1]} x {size[2]} mm, "
              f"printed mass ~{mass_total:.0f} g, {time.time() - t0:.1f}s")
        for i in parts_out:
            flag = "OK " if (i["watertight"] and i["is_volume"]) else "BAD"
            extra = f" {i.get('mass_g_pla15', '')} g" if i["kind"] == "print" else ""
            print(f"     {flag} {i['kind']:6s} {i['name']:16s} {i['extent_mm']} "
                  f"{i['volume_cm3']} cm3 {i['triangles']} tri{extra}")
        for msg in issues:
            print("     INTERFERENCE", msg)
    manifest["concepts"].sort(key=lambda c: c["key"])
    mpath.write_text(json.dumps(manifest, indent=2))
    print("all print parts watertight:", ok_all)
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:] or list(BUILDERS)))
