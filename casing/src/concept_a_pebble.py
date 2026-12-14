"""
Concept A - "PEBBLE": zero-surgery re-shell.

Keeps the PeriPage's black inner chassis (roll bay + head + motor + gears) and the black
lid frame (platen roller + latch) completely intact, so print-head / platen / tear alignment
is exactly factory. Only the white skin is replaced by a tighter, fully rounded two-piece
shell that adds the performance features:

  * exit trough at the top edge, so the slip rises up the pocket instead of out of the face
  * flush serrated tear plate on the trough's chest-side edge (pull towards chest to tear)
  * lid lock slider on the left flank (lid cannot pop open in a moving pocket)
  * recessed power button with guard ring + plunger, blindable LED pin-hole, USB recess
  * grip-pad recess + 2 magnet pockets on the outer face, thumb dimple on the chest face

Pocket orientation: stock lid faces the chest (+Y), lid hinge at the bottom, the lid's free
edge (where the stock printer ejects paper) at the top.
"""
from build123d import Pos

from common import (Concept, PartSpec, box, cbox, cone_y, cyl_x, cyl_y, rbox,
                    sphere, tear_plate)
from params import P


def build(p: P = P()) -> Concept:
    c, w = p.clr, p.wall
    cw, ch, ct, lt = p.stock_core_w, p.stock_core_h, p.stock_core_t, p.stock_lid_t

    W = cw + 2 * (c + w)
    H = ch + 2 * (c + w)
    y0 = p.wall_face + c                 # chassis front face
    y1 = y0 + ct                         # stock lid outer face
    T = y1 + c + p.lid_skin
    split = y1 - lt                      # chassis / lid seam
    g = p.fit_seam / 2
    zc0, zc1 = w + c, w + c + ch         # chassis Z span

    outer = rbox(W, T, H, p.r_outer)

    # --- features shared by both shells -------------------------------------------
    sl = p.exit_slot_w
    exit_slot = cbox(sl, split - 1.4, split - 1.4 + p.exit_slot_gap, H - w - 2, H + 2)
    # concave trough on the outer side of the slot: paper sits in a channel, no protrusion
    trough = cyl_x(11.0, sl + 4, 0, split - 10.5, H + 8.4)
    # thumb dimple on chest face (orientation by touch)
    dimple = sphere(14, 0, T + 14 - 1.0, H * 0.52)

    # --- BODY (outer half, holds chassis) ----------------------------------------
    body = outer & box(-W, W, -1, split - g, -1, H + 1)
    body -= cbox(cw + 2 * c, y0, split + 5, zc0 - c, zc1 + c)
    body -= exit_slot
    body -= trough
    # grip pad recess + magnet pockets on the outer face
    body -= rbox(52, p.pad_depth + 1, 44, 4.0, at=(0, -1, H / 2 - 22), edges="y")
    for mx in (-15.0, 15.0):
        body -= cyl_y(p.magnet_d / 2 + 0.15, -1, p.pad_depth + p.magnet_t + 0.1, mx, H / 2)
    # 4x countersunk M2 into the chassis' screw bosses (positions = [GUESS]), outside the pad
    for sx in (-1, 1):
        for zz in (zc0 + 7, zc1 - 7):
            x = sx * (cw / 2 - 7)
            body -= cyl_y(p.m2_clear_d / 2, -1, y0 + 1, x, zz)
            body -= cone_y(p.m2_csk_d / 2, p.m2_clear_d / 2 - 0.1, -0.01, 1.1, x, zz)
    # right flank: USB-C / micro-USB opening + cable-boot recess, button, LED
    usb_y, usb_z = y0 + 5.0, H * 0.34                  # [GUESS]
    body -= box(W / 2 - w - 1, W / 2 + 1, usb_y - 2.6, usb_y + 2.6, usb_z - 5.0, usb_z + 5.0)
    body -= box(W / 2 - 1.0, W / 2 + 1, usb_y - 3.9, usb_y + 3.9, usb_z - 6.8, usb_z + 6.8)
    btn_y, btn_z = y0 + 9.0, H * 0.70                  # [GUESS]
    body -= cyl_x_hole(4.4 / 2, W / 2 - w - 1, W / 2 + 1, btn_y, btn_z)
    body -= cyl_x_hole(8.4 / 2, W / 2 - 1.3, W / 2 + 1, btn_y, btn_z)   # guard counterbore
    body -= cyl_x_hole(0.9, W / 2 - w - 1, W / 2 + 1, btn_y, btn_z - 9)  # LED pin-hole
    # left flank: lid-lock slider track spanning the seam
    lock_z = H * 0.62
    track = box(-W / 2 - 1, -W / 2 + 1.4, split - 8.2, split + 4.2, lock_z - 3.7, lock_z + 3.7)
    body -= track

    # --- LID CAP (chest half, bonds onto the stock black lid frame) ---------------
    lid = outer & box(-W, W, split + g, T + 1, -1, H + 1)
    lid -= cbox(cw + 2 * c, split - 1, y1 + c, zc0 - c, zc1 + c)
    lid -= exit_slot
    lid -= dimple
    lid -= track
    # hinge relief: lid rotates about the stock hinge near the bottom edge
    lid -= box(-W, W, split - 1, split + 3.0, -1, w + c + 1.0)
    # flush tear-plate recess in the lid's top wall; teeth overhang the slot by 0.6 mm
    seat_y0 = split - 1.4 + p.exit_slot_gap
    tp_depth, tp_t = 4.5, 1.2
    lid -= cbox(sl + 1.0, seat_y0 - 0.01, seat_y0 + tp_depth - 0.6 + 0.2, H - tp_t - 0.1, H + 1)
    # 2x countersunk M2 into the lid frame [GUESS positions] (or VHB tape)
    for x in (-24, 24):
        lid -= cyl_y(p.m2_clear_d / 2, y1 - 1, T + 1, x, H * 0.3)
        lid -= cone_y(p.m2_clear_d / 2 - 0.1, p.m2_csk_d / 2, T - 1.1, T + 0.01, x, H * 0.3)

    # --- small printed parts --------------------------------------------------------
    tb = Pos(0, seat_y0 - 0.6, H - tp_t - 0.1) * tear_plate(p, sl, tp_depth, tp_t, teeth="-Y")
    slider = box(-W / 2 + 0.05, -W / 2 + 1.4 - 0.05, split - 8.2 + 4.2 + 0.0,
                 split + 4.2 - 0.2, lock_z - 3.7 + 0.2, lock_z + 3.7 - 0.2)
    slider += box(-W / 2 - 0.4, -W / 2 + 0.2, split - 1.5, split + 1.0, lock_z - 2.0, lock_z + 2.0)
    plunger = cyl_x(4.0 / 2, w + c - 1.1, W / 2 - (w + c - 1.1) / 2 - 0.8, btn_y, btn_z)
    plunger += cyl_x(7.6 / 2, 0.8, W / 2 - 1.3 + 0.4, btn_y, btn_z)

    # --- ghosts (what goes inside) ---------------------------------------------------
    chassis = cbox(cw, y0, split - 0.2, zc0, zc1)
    lidframe = cbox(cw, split + 0.2, y1, zc0, zc1)
    roll_y, roll_z = y0 + p.roll_d / 2 + 1.0, zc0 + p.roll_d / 2 + 4   # rides up into lid frame
    roll = cyl_x(p.roll_d / 2, p.roll_w, 0, roll_y, roll_z)
    pcb = cbox(p.pcb_w, y0 + 0.6, y0 + 0.6 + p.pcb_t, H / 2 - p.pcb_h / 2 + 8, H / 2 + p.pcb_h / 2 + 8)
    bat = cbox(p.bat_w, y0 + 6, y0 + 6 + p.bat_t, H * 0.62 - p.bat_h / 2, H * 0.62 + p.bat_h / 2, cx=8)
    head = cbox(66, split - 11, split - 1, zc1 - 14, zc1 - 2)

    e = 26.0
    parts = [
        PartSpec("body", body, "print", "#e7e2da", (0, -e, 0), "PETG / ASA",
                 "Holds the stock black chassis. 4x M2 countersunk self-tappers into chassis bosses.",
                 "Outer face down, open side up; no supports (USB/button holes bridge <11 mm)."),
        PartSpec("lid_cap", lid, "print", "#cfc8bd", (0, e, 0), "PETG / ASA",
                 "Bonds to the stock black lid frame (2x M2 + VHB). Opens with the stock hinge.",
                 "Chest face down; seat for the tear bar prints as a vertical slot."),
        PartSpec("tear_bar", tb, "print", "#8f8a82", (0, e * 1.3, 16), "PETG / CF-PETG (or stainless insert)",
                 "Flush serrated plate, 1.6 mm pitch, teeth overhang the slot 0.6 mm. Pull the slip towards the chest to tear. CA-glued into the lid recess.",
                 "Flat, teeth in-plane (sharpest possible teeth)."),
        PartSpec("lock_slider", slider, "print", "#b7462f", (-18, 0, 0), "PETG",
                 "Slide towards the chest to lock the lid shut for performance.",
                 "Flat, nub up."),
        PartSpec("button_plunger", plunger, "print", "#b7462f", (16, 0, 0), "PETG (or TPU 95A)",
                 "Captive plunger, sits below the guard ring so it cannot be bumped.",
                 "Head down."),
        PartSpec("ghost_chassis", chassis, "ghost", "#1d1f22", (0, -e * 0.4, 0), "",
                 "Stock black inner chassis (roll bay, head, motor, gears) - re-used as-is."),
        PartSpec("ghost_lidframe", lidframe, "ghost", "#2a2d31", (0, e * 0.6, 0), "",
                 "Stock black lid frame with platen roller + latch - re-used as-is."),
        PartSpec("ghost_roll", roll, "ghost", "#f4f1ea", (0, -e * 0.4, 0), "", "58 x 30 mm roll"),
        PartSpec("ghost_pcb", pcb, "ghost", "#2f7d4f", (0, -e * 0.4, 0), "", "Mainboard ~71 x 39"),
        PartSpec("ghost_battery", bat, "ghost", "#d8a72c", (0, -e * 0.4, 0), "", "1000 mAh LiPo"),
        PartSpec("ghost_head", head, "ghost", "#6b7280", (0, -e * 0.4, 0), "", "Thermal head assembly"),
    ]
    return Concept(
        key="A", title="Pebble", tagline="Zero-surgery re-shell",
        pitch=("The stock print engine stays factory-aligned; only the skin changes. "
               "A soft, fully radiused two-piece shell adds an upward exit trough, "
               "a serrated tear bar, a lid lock and a guarded power button."),
        pros=["No mechanism disassembly - head, platen and tear alignment stay factory",
              "Lowest build risk; first-time-right even with guessed dimensions",
              "Full 30 mm roll (~3.6 m, 40+ slips)",
              "Lid lock slider makes it pocket-proof"],
        cons=["Thickest concept (~44 mm) - roughly stock size",
              "Square footprint is less natural in a narrow inside pocket",
              "Needs stock chassis screw-boss positions measured"],
        risk="Low", surgery="None - unscrew skin, keep black chassis + lid frame",
        parts=parts,
    )


def cyl_x_hole(r, x0, x1, y, z):
    return cyl_x(r, x1 - x0, (x0 + x1) / 2, y, z)
