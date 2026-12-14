"""
Concept B fit-test kit: small coupons cut straight from the production geometry, so a
coupon that fits means the real part fits. Every piece is returned in PRINT orientation
(bed = Z 0) with a label tab that shows its key dimension(s) in raised text.

  a  core / hinge   : left 20 mm of the print-core bay (front wall, side wall, top wall +
                      slot), the roll door's hinge end and nip/pad end, and a back-cover
                      hinge stub. Pin with 1.75 mm filament. Checks core
                      envelope, motor pocket, pin fit, knuckle clearance, door swing.
  b  cradle / tear  : lower half of the roll cradle (end walls + saddle ribs on the divider),
                      2.6 mm top-edge slices of body and door (exit slot, finger scallop, tear recess), tear
                      plate. Checks 22 mm roll fit, slot width, tear-plate press fit + tear.
  c  electronics    : right 22 mm of the board/battery bay (charge-port cut-out, button
                      guard, LED hole, boss + insert) + matching back-cover slice + plunger.
                      Checks board height, stack depth, port position, button reach.
"""
from build123d import Align, Box, Pos, Rot, Text, extrude

from common import box
from params import P, petg
import concept_b_slab

ROT_FRONT_DOWN = Rot(90, 0, 0)      # +Y -> +Z : outer face (Y=0) on the bed
ROT_CHEST_DOWN = Rot(-90, 0, 0)     # -Y -> +Z : chest face (Y=T) on the bed
ROT_TOP_DOWN = Rot(180, 0, 0)       # top face (Z=H) on the bed
ROT_NONE = Rot(0, 0, 0)
ROT_HEAD_DOWN = Rot(0, 90, 0)       # +X -> -Z : plunger head on the bed


def to_bed(shape, rot):
    s = rot * shape
    bb = s.bounding_box()
    return Pos(-(bb.min.X + bb.max.X) / 2, -(bb.min.Y + bb.max.Y) / 2, -bb.min.Z) * s


def label_tab(text, length, size=3.6, thick=1.0, relief=0.6):
    tab = Box(length, size + 4.0, thick, align=(Align.CENTER, Align.CENTER, Align.MIN))
    t = Text(text, font_size=size, align=(Align.CENTER, Align.CENTER))
    return tab + Pos(0, 0, thick) * extrude(t, amount=relief)


def with_label(piece, text, overlap=4.5):
    """Attach a label tab on the bed beside the piece; try each side until it fuses into one solid."""
    bb = piece.bounding_box()
    length = max(26.0, min(60.0, 2.4 * len(text) + 6))
    tabw = 3.6 + 4.0
    for side in ("-Y", "+Y", "-X", "+X"):
        if side in ("-Y", "+Y"):
            tab = label_tab(text, length)
            y = bb.min.Y - tabw / 2 + overlap if side == "-Y" else bb.max.Y + tabw / 2 - overlap
            placed = Pos((bb.min.X + bb.max.X) / 2, y, 0) * tab
        else:
            tab = Rot(0, 0, 90) * label_tab(text, length)
            x = bb.min.X - tabw / 2 + overlap if side == "-X" else bb.max.X + tabw / 2 - overlap
            placed = Pos(x, (bb.min.Y + bb.max.Y) / 2, 0) * tab
        fused = piece + placed
        if len(fused.solids()) == 1:
            return fused
    return piece  # no solid contact found - keep piece unlabelled rather than make 2 bodies


def build(p: P = None):
    p = p or petg()
    con = concept_b_slab.build(p)
    d = con.dims
    parts = {s.name: s.shape for s in con.parts}
    body, back, door = parts["body"], parts["back_cover"], parts["roll_door"]
    W, H = d["W"], d["H"]
    big = 500

    pin_d = 1.75 + 2 * p.fit_pin
    core_t = d["ys"] - d["yi0"]
    core_h = d["z_c1"] - d["z_r1"]
    kit = {}

    # ---- a: core bay + hinge (left slab) ----
    xa0, xa1 = -big, -20.0
    a_body = body & box(xa0, xa1, -big, big, d["z_r1"] - 2, big)
    a_door = door & box(xa0, xa1, -big, big, -big, d["z_div"] + 12)          # hinge end
    a_dtop = door & box(xa0, xa1, -big, big, d["z_c1"] - 9, big)             # nip / pad end
    a_back = back & box(xa0, xa1, -big, big, d["z_div"] - 10, big)
    kit["a"] = dict(
        title="Core bay + hinge",
        checks=f"Core bay depth {core_t:.1f} mm (front wall to nip) x height {core_h:.1f} mm; motor pocket; "
               f"hinge pin hole {pin_d:.2f} mm for 1.75 filament; knuckle clearance {p.knuckle_clr:.2f}/{p.knuckle_gap:.2f} mm.",
        pieces=[
            ("a1_core_bay", with_label(to_bed(a_body, ROT_FRONT_DOWN), f"a CORE {core_t:.1f}x{core_h:.1f}")),
            ("a2_door_hinge", with_label(to_bed(a_door, ROT_CHEST_DOWN), f"a PIN {pin_d:.2f}")),
            ("a3_back_knuckle", with_label(to_bed(a_back, ROT_CHEST_DOWN), f"a KN {p.knuckle_clr:.2f}")),
            ("a4_door_nip", with_label(to_bed(a_dtop, ROT_CHEST_DOWN), "a DOOR NIP")),
        ])

    # ---- b: cradle + exit slot + tear ----
    # lower half of the cradle standing on the divider (front wall dropped: ribs stand on divider)
    b_cradle = body & box(-big, big, d["yi0"] + 0.01, big, d["z_div"] - 1.2, d["roll_z"] + 2)
    # coupon-only base plate bridging the divider's wire notch so the slice is one solid
    b_cradle += box(-d["Wi"] / 2 - 0.5, d["Wi"] / 2 + 0.5, d["yi0"] + 0.01, d["ys"] - d["g"],
                    d["z_div"] - 1.2, d["z_div"])
    b_top = body & box(-big, big, -big, big, H - 2.6, big)
    b_dtop = door & box(-big, big, -big, big, H - 2.6, big)
    roll_d = 2 * d["bay_r"]
    kit["b"] = dict(
        title="Roll cradle + exit slot + tear",
        checks=f"Roll bay {roll_d:.1f} mm dia x {d['bay_w']:.1f} mm between end walls (22 mm roll); "
               f"exit slot {p.exit_slot_gap:.1f} mm; tear recess press fit; tear test on real paper.",
        pieces=[
            ("b1_cradle", with_label(to_bed(b_cradle, ROT_NONE), f"b ROLL {roll_d:.1f}x{d['bay_w']:.1f}")),
            ("b2_top_edge", with_label(to_bed(b_top, ROT_TOP_DOWN), f"b SLOT {p.exit_slot_gap:.1f}")),
            ("b3_door_top", with_label(to_bed(b_dtop, ROT_TOP_DOWN), "b DOOR TOP")),
            ("b4_tear_plate", to_bed(parts["tear_bar"], ROT_NONE)),
        ])

    # ---- c: electronics bay (right slab) ----
    xc0 = W / 2 - 22
    c_body = body & box(xc0, big, -big, big, -big, d["z_div"] + 0.6)
    c_back = back & box(xc0, big, -big, big, -big, 30.0)                     # screw + stack depth
    pcb_bay = d["z_e1"] - d["z_e0"] - 5.0
    stack = d["ys"] - d["yi0"]
    port = d["port"]
    usb_tag = "uUSB" if p.usb == "micro" else "USB-C"
    kit["c"] = dict(
        title="Board / battery bay",
        checks=f"Board bay height {pcb_bay:.1f} mm (board {p.pcb_h} + 2x{p.clr}); stack depth {stack:.1f} mm "
               f"(body) + {d['yi1'] - d['ys']:.1f} mm (cover); {usb_tag} opening {port['open_w']}x{port['open_h']} at "
               f"Y {d['usb_y']:.1f} / Z {d['usb_z']:.1f}; button + LED position; M2 insert.",
        pieces=[
            ("c1_board_bay", with_label(to_bed(c_body, ROT_FRONT_DOWN), f"c PCB {pcb_bay:.1f} {usb_tag}")),
            ("c2_cover", with_label(to_bed(c_back, ROT_CHEST_DOWN), f"c STACK {stack:.1f}")),
            ("c3_plunger", to_bed(parts["button_plunger"], ROT_HEAD_DOWN)),
        ])
    return kit


if __name__ == "__main__":
    k = build()
    for key, cpn in k.items():
        print(key, cpn["title"])
        for name, shp in cpn["pieces"]:
            bb = shp.bounding_box()
            print(f"   {name:16s} solids={len(shp.solids())} {bb.size.X:.1f} x {bb.size.Y:.1f} x {bb.size.Z:.1f}")
