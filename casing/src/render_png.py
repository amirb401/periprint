"""Headless PNG snapshots of each concept (assembled + exploded) via matplotlib.

    python casing/src/render_png.py
"""
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import trimesh  # noqa: E402
from mpl_toolkits.mplot3d.art3d import Poly3DCollection  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out"
PREV = ROOT / "preview"


def hex2rgb(h):
    h = h.lstrip("#")
    return np.array([int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)])


def draw(ax, mesh, color, alpha, offset):
    v = mesh.vertices + np.asarray(offset)
    tris = v[mesh.faces]
    n = mesh.face_normals
    light = np.array([0.4, -0.6, 0.7])
    light /= np.linalg.norm(light)
    shade = 0.45 + 0.55 * np.clip(n @ light, 0, 1)
    cols = np.clip(hex2rgb(color)[None, :] * shade[:, None], 0, 1)
    cols = np.concatenate([cols, np.full((len(cols), 1), alpha)], axis=1)
    pc = Poly3DCollection(tris, facecolors=cols, edgecolors="none")
    ax.add_collection3d(pc)
    return v


def render(concept, exploded, path):
    fig = plt.figure(figsize=(7, 7), dpi=130)
    ax = fig.add_subplot(111, projection="3d")
    allv = []
    for part in concept["parts"]:
        if exploded is False and part["kind"] == "ghost":
            continue
        mesh = trimesh.load(OUT / part["file"], force="mesh")
        off = part["explode"] if exploded else (0, 0, 0)
        alpha = 0.55 if part["kind"] == "ghost" else 1.0
        allv.append(draw(ax, mesh, part["color"], alpha, off))
    v = np.vstack(allv)
    lo, hi = v.min(0), v.max(0)
    c, r = (lo + hi) / 2, (hi - lo).max() / 2
    ax.set_xlim(c[0] - r, c[0] + r)
    ax.set_ylim(c[1] - r, c[1] + r)
    ax.set_zlim(c[2] - r, c[2] + r)
    ax.view_init(elev=22, azim=-58)
    ax.set_box_aspect((1, 1, 1))
    ax.axis("off")
    s = concept["size_mm_WxTxH"]
    title = f"{concept['key']} - {concept['title']}  |  {s[0]:.0f} x {s[1]:.0f} x {s[2]:.0f} mm"
    ax.set_title(title + ("  (exploded)" if exploded else ""), fontsize=11)
    fig.tight_layout()
    fig.savefig(path, facecolor="white")
    plt.close(fig)


def main():
    PREV.mkdir(parents=True, exist_ok=True)
    man = json.loads((OUT / "manifest.json").read_text())
    for c in man["concepts"]:
        render(c, False, PREV / f"{c['slug']}_assembled.png")
        render(c, True, PREV / f"{c['slug']}_exploded.png")
        print("rendered", c["slug"])


if __name__ == "__main__":
    main()
