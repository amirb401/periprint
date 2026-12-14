"""
Concept B - "SLAB": the thinnest possible build, for an inside breast pocket.
Production version, tuned for PETG on a Bambu P1S (see params.petg()).

Everything is laid out in one plane (a stack only ~25 mm deep):
    top    : print core (head + motor + gears), exit slot in the top edge
    middle : roll cradle (saddle ribs) for a reduced 22 mm roll (~1.6 m, 15-20 slips)
    bottom : mainboard + battery stacked flat
The rear is two pieces: a fixed back cover over the electronics, and a hinged roll door
that carries the platen roller (transplanted stock lid-frame strip). Opening the door lifts
the platen off the head exactly like the stock lid, so paper loading is unchanged.

PETG choices: 45 deg chamfers on both bed-side face loops (no fillet droop), R6 corners,
saddle-rib cradle instead of a thin half-pipe (no hidden overhangs), no large recesses on
bed faces, all holes either vertical or bridges <= 13.2 mm, looser fits from petg().

Variants: p.usb = "micro" | "usbc", p.tear = "printed" | "steel".
"""
from build123d import Pos

from common import (Concept, PartSpec, box, cbox, cone_y, cyl_x, cyl_y, slab_box,
                    tear_plate)
from params import USB_PORTS, P, petg


def build(p: P = None) -> Concept:
    p = p or petg()
    c, w, wb = p.clr, p.wall, p.wall_face
    g = p.fit_seam / 2
    bay_r = p.roll_d_slim / 2 + p.bay_radial_clr
    bay_w = p.roll_w + 2 * p.bay_axial_clr

    elec_t = p.pcb_comp_bot + p.pcb_t + p.pcb_comp_top + p.bat_t + p.bat_swell + 3 * c
    Ti = max(2 * bay_r + 0.5, p.core_t + 2 * c, elec_t)
    Wi = max(p.core_w, p.pcb_w, bay_w + 2.4) + 2 * c
    yi0, yi1 = w, w + Ti
    T = yi1 + wb
    W = Wi + 2 * w

    z_e0 = w
    z_e1 = z_e0 + 5.0 + p.pcb_h + 2 * c           # 5 mm strip below PCB for screw bosses
    z_div = z_e1 + 1.2
    z_r0 = z_div
    z_r1 = z_r0 + 2 * bay_r + 0.5
    z_c1 = z_r1 + p.core_h + 2 * c
    H = z_c1 + 2.0

    ys = T - wb - p.platen_d - 2.0                # rear split = nip plane (platen rides in door)
    outer = slab_box(W, T, H, p.r_outer, p.bed_chamfer)

    roll_y, roll_z = yi0 + bay_r + 0.25, z_r0 + bay_r + 0.25
    nip_y = ys
    sl = p.exit_slot_w
    gap = p.exit_slot_gap
    exit_slot = cbox(sl, nip_y - gap / 2, nip_y + gap / 2, z_c1 - 1, H + 2)
    notch = cyl_y(9.0, -1, nip_y - gap / 2 - 5.2, 0, H + 6.2)   # finger scallop -> find exit blind

    # ---------------- BODY ---------------------------------------------------------
    body = outer & box(-W, W, -1, ys - g, -1, H + 1)
    body -= cbox(Wi, yi0, ys + 1, w, z_c1)
    # divider between electronics and roll (wire notch on the right)
    body += cbox(Wi, yi0, ys - g, z_e1, z_div) - box(Wi / 2 - 14, Wi / 2, yi0, ys, z_e1 - 1, z_div + 1)
    # roll cradle: 2 end walls + 2 saddle ribs (each prints as a narrowing V - no overhang)
    bay = cyl_x(bay_r, bay_w + 40, 0, roll_y, roll_z)
    for sx in (-1, 1):
        xe = sx * (bay_w / 2 + 0.6)
        end_wall = box(xe - 0.6, xe + 0.6, yi0, ys - g, z_r0, z_r1 - 1.5)
        body += end_wall - cyl_x(p.roll_core_d / 2 - 1, 3, xe, roll_y, roll_z)   # finger hole
        body += box(sx * 14 - 0.8, sx * 14 + 0.8, yi0, ys - g, z_r0, roll_z) - bay
    body -= exit_slot
    body -= notch
    # 2x screw bosses (bottom corners, below the PCB) with heat-set inserts
    bosses = []
    for sx in (-1, 1):
        bx, bz = sx * (Wi / 2 - 2.2), z_e0 + 2.2
        bosses.append((bx, bz))
        body += cyl_y(2.5, yi0 - 0.5, ys - g, bx, bz) & box(-W, W, 0, T, 0, H)
        body -= cyl_y(p.insert_hole_d / 2, ys - g - p.insert_depth - 0.5, ys + 1, bx, bz)
    # slots under the divider for the back cover's hook tabs
    for sx in (-1, 1):
        body -= box(sx * 22 - 6, sx * 22 + 6, ys - g - 1.2, ys, z_div - 1.2, z_div + 0.01)
    # right flank: charge port + cable-boot recess, guarded button, LED light-pipe hole
    port = USB_PORTS[p.usb]
    usb_y = yi0 + c + p.pcb_comp_bot + p.pcb_t + 1.6       # [GUESS] port centre above PCB
    usb_z = z_e0 + 5 + c + p.pcb_h * 0.5                    # [GUESS] centred on board edge
    body -= box(W / 2 - w - 1, W / 2 + 1, usb_y - port["open_h"] / 2, usb_y + port["open_h"] / 2,
                usb_z - port["open_w"] / 2, usb_z + port["open_w"] / 2)
    body -= box(W / 2 - port["boot_d"], W / 2 + 1, usb_y - port["boot_h"] / 2,
                min(usb_y + port["boot_h"] / 2, ys - g - 1.2),
                usb_z - port["boot_w"] / 2, usb_z + port["boot_w"] / 2)
    btn_y, btn_z = yi0 + 6.0, z_e1 - 7.0                    # [GUESS]
    led_z = btn_z - 9.0                                     # [GUESS]
    body -= cyl_x(2.2 + 0.05, w + 2, W / 2 - w / 2, btn_y, btn_z)
    body -= cyl_x(4.2, 2.6, W / 2, btn_y, btn_z)            # guard counterbore 1.3 deep
    body -= cyl_x(1.75 / 2 + p.fit_pin, w + 2, W / 2 - w / 2, btn_y, led_z)   # 1.75 PETG light pipe

    # ---------------- BACK COVER (fixed, electronics) --------------------------------
    rear = outer & box(-W, W, ys + g, T + 1, -1, H + 1)
    back = rear & box(-W, W, -1, T + 1, -1, z_div - g)
    back -= cbox(Wi, ys - 1, yi1, w, z_div + 1)
    for bx, bz in bosses:
        back -= cyl_y(p.m2_clear_d / 2, ys - 1, T + 1, bx, bz)
        back -= cone_y(p.m2_clear_d / 2 - 0.1, p.m2_csk_d / 2, T - 1.2, T + 0.01, bx, bz)
    for sx in (-1, 1):                               # hook tabs
        back += box(sx * 22 - 5.7, sx * 22 + 5.7, ys - 1.0, ys + g + 0.5, z_div - 1.0, z_div - g)
        back += box(sx * 22 - 5.7, sx * 22 + 5.7, ys + g, yi1, z_div - 3.0, z_div - g)
    for mx in (-18.0, 18.0):                         # magnet pockets from inside, 0.6 skin
        back -= cyl_y(p.magnet_d / 2 + 0.15, yi1 - 0.01, T - 0.6, mx, z_div * 0.5)

    # ---------------- ROLL DOOR (hinged at its bottom edge, carries platen) -----------
    door = rear & box(-W, W, -1, T + 1, z_div + g, H + 1)
    door -= cbox(Wi, ys - 1, yi1, z_div - 1, z_c1)
    door -= exit_slot
    hinge_y, hinge_z = T - 3.3, z_div
    kn_r, k_out, kc, kg = 2.9, 13.0, p.knuckle_clr, p.knuckle_gap
    for sx in (-1, 1):                               # outer knuckles belong to the back cover
        xa, xb = sx * (Wi / 2 - 0.5), sx * (Wi / 2 - 0.5 - k_out)
        x0, x1 = min(xa, xb), max(xa, xb)
        back += cyl_x(kn_r, x1 - x0, (x0 + x1) / 2, hinge_y, hinge_z) & box(-W, W, ys + g, T, -1, H)
        door -= cyl_x(kn_r + kc, x1 - x0 + 2 * kg, (x0 + x1) / 2, hinge_y, hinge_z)
    kin = Wi - 1 - 2 * k_out - 2 * kg
    door += cyl_x(kn_r, kin, 0, hinge_y, hinge_z) & box(-W, W, ys + g, T, -1, H)
    back -= cyl_x(kn_r + kc, kin + 2 * kg, 0, hinge_y, hinge_z)
    pin = cyl_x(1.75 / 2 + p.fit_pin, W + 2, 0, hinge_y, hinge_z)   # through both flanks: pin slides in from the side
    back -= pin
    door -= pin
    # platen-carrier mount pads (stock lid-frame strip screws on here) [GUESS positions]
    pads = []
    for sx in (-1, 1):
        px, pz = sx * 34.5, z_c1 - 4.5
        pads.append((px, pz))
        pad = box(px - 3, px + 3, ys + g, yi1, z_c1 - 8, z_c1 - 1)
        door += pad - cyl_y(p.insert_hole_d / 2, ys - 1, ys + g + p.insert_depth, px, pz)
    # roll retainer rib on the door (closes the cradle; 1 mm off the roll)
    rib = cyl_x(bay_r + 1.2, bay_w - 2, 0, roll_y, roll_z) - cyl_x(bay_r, bay_w, 0, roll_y, roll_z)
    door += rib & box(-W, W, ys + g, yi1 + 0.01, roll_z - 6, roll_z + 8)
    for mx in (-18.0, 18.0):
        door -= cyl_y(p.magnet_d / 2 + 0.15, yi1 - 0.01, T - 0.6, mx, (z_div + H) / 2)

    # ---------------- tear plate (outer edge of slot, flush in the 2 mm top wall) -----
    seat_y1 = nip_y - gap / 2
    tp_depth, tp_t = 4.5, 1.2
    body -= cbox(sl + 1.0, seat_y1 + 0.6 - tp_depth - 0.2, seat_y1 + 0.01, H - tp_t - 0.1, H + 1)
    if p.tear == "steel":
        # straight-edged PETG carrier set back 0.2 mm; 0.6 deep pocket takes a 4.6 mm wide
        # serrated steel strip (cut from a tape-dispenser / foil-box blade), teeth overhang 0.8
        carrier = cbox(sl, -tp_depth + 0.6, -0.2, 0, tp_t)
        carrier -= cbox(sl - 2, -3.8, 1.0, tp_t - 0.6, tp_t + 1)               # blade pocket
        tb = Pos(0, seat_y1 + 0.6 - 0.6, H - tp_t - 0.1) * carrier
        tear_note = ("Steel option: printed carrier + 58 x 4.6 x <=0.5 mm serrated steel strip "
                     "(cut from a tape-dispenser or foil-box blade), epoxy/CA, teeth overhang the slot 0.8 mm.")
    else:
        tb = Pos(0, seat_y1 + 0.6, H - tp_t - 0.1) * tear_plate(p, sl, tp_depth, tp_t, teeth="+Y")
        tear_note = ("PETG serrated plate, 2.0 mm pitch / 1.2 mm teeth (coarser = stays sharp in PETG), "
                     "teeth overhang the slot 0.6 mm. Print at 0.12 mm layers. Pull the slip towards the outer face.")

    # ---------------- button plunger (captive, sits 0.5 below the guard) --------------
    pl_len = w + c + 0.6
    plunger = cyl_x(2.2 - p.fit_slide, pl_len, W / 2 - 0.5 - 0.8 - pl_len / 2, btn_y, btn_z)
    plunger += cyl_x(4.2 - p.fit_slide - 0.1, 0.8, W / 2 - 0.5 - 0.4, btn_y, btn_z)

    # ---------------- ghosts --------------------------------------------------------
    pcb_y0 = yi0 + c + p.pcb_comp_bot
    pcb = cbox(p.pcb_w, pcb_y0, pcb_y0 + p.pcb_t, z_e0 + 5 + c, z_e0 + 5 + c + p.pcb_h)
    bat_y0 = pcb_y0 + p.pcb_t + p.pcb_comp_top + c
    bat = cbox(p.bat_w, bat_y0, bat_y0 + p.bat_t, z_e0 + 5.3, z_e0 + 5.3 + p.bat_h)
    roll = cyl_x(p.roll_d_slim / 2, p.roll_w, 0, roll_y, roll_z)
    core_y0 = ys - (p.core_t - p.platen_d - 1)
    core = cbox(p.core_w, core_y0, ys - 0.3, z_r1 + c, z_r1 + c + p.core_h)
    platen = cyl_x(p.platen_d / 2, 60, 0, ys + p.platen_d / 2 + 0.3, z_c1 - 7)
    motor = cyl_x(p.motor_d / 2, p.motor_l, -Wi / 2 + p.motor_l / 2 + 0.5, ys - 4.0, z_r1 + 7.0)

    e = 22.0
    parts = [
        PartSpec("body", body, "print", "#e7e2da", (0, -e, 0), "PETG",
                 "Front shell with saddle-rib roll cradle, print-core bay, divider, 2 heat-set inserts.",
                 "Outer face down (Y=0 on the bed). No supports."),
        PartSpec("back_cover", back, "print", "#cfc8bd", (0, e, -10), "PETG",
                 "Fixed electronics cover: 2 hook tabs + 2x M2 countersunk. Carries the hinge's outer knuckles.",
                 "Chest face down. No supports."),
        PartSpec("roll_door", door, "print", "#c3bbae", (0, e * 1.6, 12), "PETG",
                 "Hinged on a 1.75 mm filament pin; carries the platen-carrier strip on 2 inserts.",
                 "Chest face down. No supports."),
        PartSpec("tear_bar", tb, "print", "#8f8a82", (0, -e * 0.4, 18), "PETG (or steel strip)",
                 tear_note, "Flat, teeth in-plane, 0.12 mm layers."),
        PartSpec("button_plunger", plunger, "print", "#b7462f", (16, 0, 0), "PETG",
                 "Captive plunger, head sits 0.5 mm below the guard ring.", "Head down."),
        PartSpec("ghost_pcb", pcb, "ghost", "#2f7d4f", (0, -e * 0.5, 0), "", "Mainboard"),
        PartSpec("ghost_battery", bat, "ghost", "#d8a72c", (0, -e * 0.2, 0), "", "1000 mAh LiPo"),
        PartSpec("ghost_roll", roll, "ghost", "#f4f1ea", (0, 0, 0), "", "58 x 22 mm roll"),
        PartSpec("ghost_core", core, "ghost", "#1d1f22", (0, -e * 0.3, 0), "", "Print core (head + gears)"),
        PartSpec("ghost_platen", platen, "ghost", "#3a3d42", (0, e * 1.6, 12), "", "Platen roller (on door)"),
        PartSpec("ghost_motor", motor, "ghost", "#9aa0a6", (0, -e * 0.3, 0), "", "Stepper"),
    ]
    dims = dict(W=W, T=T, H=H, Wi=Wi, ys=ys, yi0=yi0, yi1=yi1, g=g, z_e0=z_e0, z_e1=z_e1,
                z_div=z_div, z_r0=z_r0, z_r1=z_r1, z_c1=z_c1, bay_r=bay_r, bay_w=bay_w,
                roll_y=roll_y, roll_z=roll_z, usb_y=usb_y, usb_z=usb_z, btn_y=btn_y, btn_z=btn_z,
                led_z=led_z, hinge_y=hinge_y, hinge_z=hinge_z, kin=kin, core_y0=core_y0,
                pads=pads, bosses=bosses, port=port)
    return Concept(
        key="B", title="Slab", tagline="Thinnest - breast-pocket flat (PETG production)",
        pitch=("Everything in one plane: print core on top, a reduced 22 mm roll in the middle, "
               "board and battery stacked flat at the bottom. Under 29 mm thick - it reads as a "
               "phone-sized slab in an inside breast pocket."),
        pros=["Thinnest by far (~29 mm vs 42 mm stock)",
              "Flat chest face takes magnets / a sewn steel plate cleanly",
              "Vertical straight-through paper path - fewest jams",
              "Every part prints support-free in PETG"],
        cons=["Roll limited to 22 mm (~1.6 m, 15-20 slips) - buy 57x20/22 rolls or re-spool",
              "Tallest (~97 mm)",
              "Requires transplanting print core + platen carrier (moderate surgery)"],
        risk="Medium", surgery="Move print core + platen carrier out of the stock chassis",
        parts=parts, dims=dims,
    )
