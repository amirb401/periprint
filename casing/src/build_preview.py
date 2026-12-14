"""Embed every STL (base64) + manifest into one self-contained preview page.

    python casing/src/build_preview.py   ->  casing/preview/index.html
"""
import base64
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out"
TEMPLATE = Path(__file__).with_name("preview_template.html")
DEST = ROOT / "preview" / "index.html"


def main():
    man = json.loads((OUT / "manifest.json").read_text())
    for c in man["concepts"]:
        for part in c["parts"]:
            part["stl_b64"] = base64.b64encode((OUT / part["file"]).read_bytes()).decode()
    html = TEMPLATE.read_text(encoding="utf8").replace("/*__DATA__*/null", json.dumps(man))
    DEST.parent.mkdir(parents=True, exist_ok=True)
    DEST.write_text(html, encoding="utf8")
    print(f"wrote {DEST} ({DEST.stat().st_size / 1024 / 1024:.2f} MB)")


if __name__ == "__main__":
    main()
