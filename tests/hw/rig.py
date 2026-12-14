"""Native BLE test rig for the PeriPage (Windows/macOS/Linux via bleak).

Prints jobs produced by tests/hw/gen.html (the app's real render pipeline),
using the same bytes as src/protocol.js, and can cut the link mid-print to
test the print queue's recovery strategies on real hardware.

  python -I tests/hw/rig.py info
  python -I tests/hw/rig.py print  <jobs.html> [index]
  python -I tests/hw/rig.py drop   <jobs.html> <fill|restartStripe> [pct]
  python -I tests/hw/rig.py feed   <mm>
"""
import asyncio, base64, json, re, sys, time
from bleak import BleakClient, BleakScanner

NAME = "PeriPage"
WRITE = "49535343-8841-43f4-a8d4-ecbe34729bb3"
NOTIFY = "49535343-1e4d-4bd9-ba61-23c647249616"
import os
RESP = os.environ.get("RESP", "1") == "1"
CHUNK = int(os.environ.get("CHUNK", 20)); DELAY = float(os.environ.get("DELAY", 0.005))
SLACK = int(os.environ.get("SLACK", 480))
RESET = bytes.fromhex("10fffe01000000000000000000000000")
ROWB, STRIPE = 48, 48

def conc(c): return bytes.fromhex("10ff1000") + bytes([c])
def feed(dots):
    out = b""
    while dots > 0:
        s = min(255, dots); out += b"\x1b\x4a" + bytes([s]); dots -= s
    return out
def stripe(raster, frm, n):
    return RESET + bytes.fromhex("1d763000") + bytes([ROWB, 0, n, 0]) + raster[frm*ROWB:(frm+n)*ROWB]

def set_rowb(n):
    global ROWB; ROWB = n

def load(path):
    txt = open(path, encoding="utf8").read()
    m = re.search(r"JOBS:(\[.*?\]):END", txt, re.S)
    jobs = json.loads(m.group(1))
    for j in jobs:
        j["raster"] = base64.b64decode(j["raster"]); j["full"] = base64.b64decode(j["full"])
        set_rowb(j.get("rowBytes", 48)); j["msgs"] = plan(j)
        built = b"".join(j["msgs"])
        assert built == j["full"], f"byte mismatch vs protocol.js for {j['name']}"
    return jobs

def plan(j):
    msgs = [RESET + conc(1)]
    h = j["height"]
    for y in range(0, h, STRIPE):
        msgs.append(stripe(j["raster"], y, min(STRIPE, h - y)))
    msgs.append(feed(j["feedDots"]))
    return msgs

class Rig:
    def __init__(self): self.client = None; self.rx = []
    async def connect(self):
        t0 = time.time()
        dev = await BleakScanner.find_device_by_filter(lambda d, a: bool(d.name) and NAME.lower() in d.name.lower(), timeout=15)
        if not dev: raise SystemExit("printer not found (on? phone disconnected?)")
        self.client = BleakClient(dev)
        await self.client.connect()
        for s in self.client.services:
            for ch in s.characteristics:
                if "notify" in ch.properties:
                    await self.client.start_notify(ch, lambda _, b: self.rx.append(bytes(b)))
        await asyncio.sleep(0.4)
        print(f"connected {dev.name} {dev.address} mtu={self.client.mtu_size} in {time.time()-t0:.1f}s")
    async def write(self, data, stop_at=None):
        sent = 0
        while sent < len(data):
            if stop_at is not None and sent >= stop_at: return sent
            c = data[sent:sent+CHUNK]
            await self.client.write_gatt_char(WRITE, c, response=RESP)
            sent += len(c)
            if DELAY: await asyncio.sleep(DELAY)
        return sent
    async def ask(self, hexs):
        self.rx.clear(); await self.write(bytes.fromhex(hexs)); await asyncio.sleep(0.8)
        return b"".join(self.rx)
    async def close(self):
        if self.client and self.client.is_connected: await self.client.disconnect()

async def info(r):
    for k, h in [("name","10ff3011"),("firmware","10ff20f1"),("serial","10ff20f2"),("battery","10ff50f1")]:
        b = await r.ask(h)
        print(f"{k:9}: {b!r} {b.hex(' ')}" + (f"  -> {b[1]}%" if k=="battery" and len(b)>=2 else ""))

async def print_job(r, j):
    data = b"".join(j["msgs"]); t0 = time.time()
    await r.write(data)
    dt = time.time() - t0
    print(f"printed '{j['name']}' {len(data)} B in {dt:.1f}s ({len(data)/dt/1024:.2f} KB/s), {j['height']} rows, feed {j['feedDots']} dots")

async def drop(r, j, strategy, pct):
    msgs = j["msgs"]; data = b"".join(msgs)
    cut = int(len(data) * pct / 100)
    sent = await r.write(data, stop_at=cut)
    # locate the interrupted message
    off = 0
    for i, m in enumerate(msgs):
        if off + len(m) > sent: break
        off += len(m)
    inmsg = sent - off; remaining = msgs[i][inmsg:]
    print(f"cut link after {sent} B, inside message {i} ({inmsg}/{len(msgs[i])} B) -> strategy {strategy}")
    await r.client.disconnect(); await asyncio.sleep(3)
    await r.connect()
    if strategy == "fill":
        rest = remaining + RESET + conc(1) + b"".join(msgs[i+1:])
    else:  # restartStripe: close the open block with zeros, re-send from first un-acked row
        hdr = len(RESET) + 8
        rows_done = max(0, (inmsg - hdr) // ROWB) if 0 < i < len(msgs) - 1 else 0
        frm = (i - 1) * STRIPE + rows_done if 0 < i < len(msgs) - 1 else 0
        tail = b""
        if 0 < i < len(msgs) - 1:
            n_in = min(STRIPE, j["height"] - (i - 1) * STRIPE) - rows_done
            tail = stripe(j["raster"], frm, n_in)
        rest = bytes(len(remaining) + SLACK) + RESET + conc(1) + tail + b"".join(msgs[i+1:])
    await r.write(rest)
    print(f"resumed and finished ({len(rest)} B after reconnect)")

async def main():
    cmd = sys.argv[1]; r = Rig(); await r.connect()
    try:
        if cmd == "info": await info(r)
        elif cmd == "feed": await r.write(feed(int(float(sys.argv[2]) * 8)))
        elif cmd == "print":
            jobs = load(sys.argv[2]); idx = sys.argv[3:] or range(len(jobs))
            for k in idx:
                await print_job(r, jobs[int(k)]); await asyncio.sleep(2.5)
        elif cmd == "power":
            await r.close(); await power_test(sys.argv[2], int(os.environ.get("JOB", 0))); return
        elif cmd == "drop":
            j = load(sys.argv[2])[int(os.environ.get("JOB", 0))]
            await drop(r, j, sys.argv[3], float(sys.argv[4]) if len(sys.argv) > 4 else 45)
    finally:
        await r.close()



async def power_test(path, job_index=0):
    """Print a job; when the link dies (printer switched off), wait for it to
    come back, reconnect and finish with restartStripe (zero-fill + slack,
    step back SLACK bytes because unacked writes over-count)."""
    j = load(path)[job_index]; msgs = j["msgs"]; data = b"".join(msgs)
    r = Rig(); await r.connect()
    sent = 0
    try:
        while sent < len(data):
            c = data[sent:sent+CHUNK]
            await r.client.write_gatt_char(WRITE, c, response=RESP)
            sent += len(c)
            if DELAY: await asyncio.sleep(DELAY)
        print("finished without interruption — switch it off sooner next time"); return
    except Exception as e:
        print(f"link lost after {sent}/{len(data)} B: {type(e).__name__}")
    t0 = time.time()
    while True:
        try:
            r = Rig(); await r.connect(); break
        except BaseException as e:
            print(f"  waiting for printer… {time.time()-t0:.0f}s"); await asyncio.sleep(2)
    print(f"back after {time.time()-t0:.0f}s")
    eff = max(0, sent - (0 if RESP else SLACK))
    off = 0
    for i, m in enumerate(msgs):
        if off + len(m) > eff: break
        off += len(m)
    inmsg = eff - off
    hdr = len(RESET) + 8
    tail = b""
    if 0 < i < len(msgs) - 1:
        rows_done = max(0, (inmsg - hdr) // ROWB)
        frm = (i - 1) * STRIPE + rows_done
        n_in = min(STRIPE, j["height"] - (i - 1) * STRIPE) - rows_done
        tail = stripe(j["raster"], frm, n_in) if n_in > 0 else b""
        rest_msgs = msgs[i+1:]
    else:
        rest_msgs = msgs[i:] if i > 0 else msgs[1:]
    rest = bytes(SLACK) + RESET + conc(1) + tail + b"".join(rest_msgs)
    await r.write(rest); await r.close()
    print(f"resumed from message {i} (+{inmsg} B) and finished ({len(rest)} B)")


if __name__ == "__main__":
    asyncio.run(main())
