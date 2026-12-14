"""Geometry slip (print order):
  SQ1  square outline 240 dots wide x 120 raster rows (=20x20 mm if rows are 1/6 mm)
  80 blank raster rows (13.3 mm)
  SQ2  same square, immediately after blank rows
  ESC J 120 (10 mm)
  SQ3  same square, immediately after a feed  -> checks row pitch after feed
  480 NUL bytes                                -> must print nothing
  SQ4  same square, immediately after the NULs -> must look identical
  ESC J 200
Each square has 1-4 notches on its left side so you can tell them apart."""
import asyncio, sys, os
sys.path.insert(0, os.path.dirname(__file__))
import rig
RB = 72; W = RB * 8
def block(n, fn):
    out = bytearray()
    for y in range(n):
        row = bytearray(RB)
        for x in range(W):
            if fn(x, y): row[x >> 3] |= 0x80 >> (x & 7)
        out += row
    return bytes(out)
def gsv(r):
    n = len(r) // RB; out = b""
    for y in range(0, n, 48):
        k = min(48, n - y)
        out += rig.RESET + bytes.fromhex("1d763000") + bytes([RB, 0, k, 0]) + r[y*RB:(y+k)*RB]
    return out
def square(label):
    x0, x1 = (W - 240) // 2, (W + 240) // 2
    def f(x, y):
        edge = (x0 <= x < x0 + 6 or x1 - 6 <= x < x1) or (y < 3 or y >= 117)
        inside = x0 <= x < x1
        notch = x0 - 30 <= x < x0 - 6 and any(10 + 20*i <= y < 16 + 20*i for i in range(label))
        return (inside and edge) or notch
    return block(120, f)
blank = block(80, lambda x, y: False)
job = (rig.RESET + rig.conc(1) + gsv(square(1)) + gsv(blank) + gsv(square(2)) + rig.feed(120)
       + gsv(square(3)) + bytes(480) + gsv(square(4)) + rig.feed(200))
async def main():
    r = rig.Rig(); await r.connect()
    try: await r.write(job); print("geometry slip sent", len(job), "B")
    finally: await r.close()
rig.RESP = False; rig.DELAY = 0.008
asyncio.run(main())
