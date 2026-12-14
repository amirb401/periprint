"""Motor-noise A/B test: the same slip printed three ways.
  A  stripes of 48 rows, reset before each stripe (current app), 8 ms pacing
  B  stripes of 255 rows, ONE reset at the start only, 8 ms pacing
  C  as B, 3 ms pacing (faster data so the motor never starves)"""
import asyncio, sys, os, time
sys.path.insert(0, os.path.dirname(__file__))
import rig
def build(j, stripe_rows, reset_each):
    rb = j["rowBytes"]; h = j["height"]; r = j["raster"]
    out = rig.RESET + rig.conc(1)
    for y in range(0, h, stripe_rows):
        n = min(stripe_rows, h - y)
        out += (rig.RESET if reset_each else b"") + bytes.fromhex("1d763000") + bytes([rb, 0, n, 0]) + r[y*rb:(y+n)*rb]
    return out + rig.feed(j["feedDots"])
async def main():
    j = rig.load(sys.argv[1])[0]
    variants = [("A", build(j, 48, True), 0.008), ("B", build(j, 255, False), 0.008), ("C", build(j, 255, False), 0.003)]
    r = rig.Rig(); await r.connect(); rig.RESP = False
    try:
        for name, data, delay in variants:
            rig.DELAY = delay; t0 = time.time()
            await r.write(data)
            print(f"{name}: {len(data)} B in {time.time()-t0:.1f}s", flush=True)
            await asyncio.sleep(5)
    finally:
        await r.close()
asyncio.run(main())
