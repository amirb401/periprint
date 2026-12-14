"""Scale test: measures mm per raster row vs mm per ESC J feed unit, and head offset.
Layout (in print order):
  BAR A (full width, 12 rows) with tick marks at left/centre/right
  240 blank raster rows
  BAR B
  ESC J feed of 240 units
  BAR C
  feed 200 units to clear the tear bar
Expected at 12 dots/mm with square pixels: A->B = 20 mm, B->C = 20 mm (bar tops)."""
import asyncio, sys, os
sys.path.insert(0, os.path.dirname(__file__))
import rig
RB = 72; W = RB * 8
def rows(n, fn):
    out = bytearray()
    for y in range(n):
        row = bytearray(RB)
        for x in range(W):
            if fn(x, y): row[x >> 3] |= 0x80 >> (x & 7)
        out += row
    return bytes(out)
def gsv(r, n): return rig.RESET + bytes.fromhex("1d763000") + bytes([RB, 0, n, 0]) + r
bar = rows(12, lambda x, y: True)
ticks = rows(36, lambda x, y: x < 4 or x >= W - 4 or abs(x - W // 2) < 2)
blank = rows(240, lambda x, y: False)
job = (rig.RESET + rig.conc(1) + gsv(ticks, 36) + gsv(bar, 12) + gsv(blank, 240) + gsv(bar, 12)
       + rig.feed(240) + gsv(bar, 12) + rig.feed(200))
async def main():
    r = rig.Rig(); await r.connect()
    try: await r.write(job); print("scale slip sent", len(job), "B")
    finally: await r.close()
rig.RESP = False; rig.DELAY = 0.008
asyncio.run(main())
