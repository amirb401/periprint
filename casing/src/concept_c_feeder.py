"""
Concept C - "FEEDER": full-capacity roll in a lens-profiled body built around the tear.

Same vertical stack idea as Slab (print core top / roll middle / electronics bottom) but it
keeps the full 30 mm roll. The side profile is a lens: thin (~19 mm) bottom edge that
slides into a pocket easily, full thickness only where the roll is, and a tapered top
(~27 mm) so the jacket doesn't print a hard edge. The top is shaped for blind tearing:

  * a finger groove runs across the top from the outer edge to the exit slot,
    so a fingertip slides straight onto the slip
  * a flush serrated tear plate sits on the groove side of the slot, teeth overhanging the
    slot 0.6 mm: pinch the slip and roll it towards the outer face -> clean tear
  * chest face is flat for magnets / steel-plate fixing
"""
from build123d import Axis, Plane, Polygon, Pos, Rot, extrude, fillet, offset

from common import (Concept, PartSpec, box, cbox, cone_y, cyl_x, cyl_y, rbox, tear_bar, tear_plate)
from params import P


def _profile(pts, big, small, big_ids, small_ids):
    face = Plane.YZ * Polygon(*pts, align=None)
    v = face.vertices()
    sel = [min(v, key=lambda q: (q.Y - pts[i][0]) ** 2 + (q.Z - pts[i][1]) ** 2) for i in big_ids]
    face = fillet(sel, big)
    v = face.vertices()
    sel = [min(v, key=lambda q: (q.Y - pts[i][0]) ** 2 + (q.Z - pts[i][1]) ** 2) for i in small_ids]
    return fillet(sel, small)


def build(p: P = P()) -> Concept:
    c, w, wb = p.clr, p.wall, p.wall_face
    g = p.fit_seam / 2
    bay_r = p.roll_d / 2 + p.bay_radial_clr
    bay_w = p.roll_w + 2 * p.bay_axial_clr

    elec_t = p.pcb_comp_bot + p.pcb_t + p.pcb_comp_top + p.bat_t + p.bat_swell + 3 * c
    Wi = max(p.core_w, p.pcb_w, bay_w + 2.4) + 2 * c
    W = Wi + 2 * w
    T = w + 2 * bay_r + 0.5 + wb
    ys = T - wb - p.platen_d - 2.0                # rear split = nip plane
    yi1 = T - wb

    z_e0 = w
    z_e1 = z_e0 + 5.0 + p.pcb_h + 2 * c
    z_div = z_e1 + 1.2
    z_r0 = z_div
    z_r1 = z_r0 + 2 * bay_r + 0.5
    z_c1 = z_r1 + p.core_h + 2 * c
    H = z_c1 + 2.0

    y_fb = T - wb - elec_t - w - 1.0             # front at the bottom edge
    core_y0 = ys - (p.core_t - p.platen_d - 1)
    y_ft = core_y0 - c - w - 0.5                 # front at the top edge

    pts = [(y_fb, 0.0), (T, 0.0), (T, H), (y_ft, H), (0.0, z_r1 - 2.0), (0.0, z_r0 + 4.0)]
    prof = _profile(pts, 26.0, 5.0, [4, 5], [0, 1, 2, 3])
    outer = Pos(-W / 2, 0, 0) * extrude(prof, amount=W)
    ends = outer.faces().sort_by(Axis.X)
    outer = fillet(ends[0].edges() + ends[-1].edges(), 5.0)

    inner_prof = offset(prof, -w)
    cavity = Pos(-Wi / 2, 0, 0) * extrude(inner_prof, amount=Wi)

    roll_y, roll_z = w + 0.25 + bay_r, z_r0 + bay_r + 0.25
    nip_y = ys
    sl = p.exit_slot_w
    exit_slot = cbox(sl, nip_y - p.exit_slot_gap / 2, nip_y + p.exit_slot_gap / 2, z_c1 - 1, H + 2)
    groove = cyl_y(9.0, y_ft - 2, nip_y - p.exit_slot_gap / 2 - 4.6, 0, H + 7.8)

    # ---------------- BODY ----------------------------------------------------------
    body = outer & box(-W, W, -1, ys - g, -1, H + 1)
    body -= cavity & box(-W, W, -1, ys + 1, w, z_c1)
    body -= cbox(Wi, core_y0 - c, ys + 1, z_r1, z_c1)          # square bay for the core
    body += cbox(Wi, w, ys - g, z_e1, z_div) & outer - box(Wi / 2 - 14, Wi / 2, 0, ys, z_e1 - 1, z_div + 1)
    pipe = cyl_x(bay_r + 1.2, bay_w + 2.4, 0, roll_y, roll_z) - cyl_x(bay_r, bay_w + 3, 0, roll_y, roll_z)
    body += pipe & box(-W, W, 0, ys - g, z_r0, roll_z) & outer
    for sx in (-1, 1):
        xe = sx * (bay_w / 2 + 0.6)
        end_wall = box(xe - 0.6, xe + 0.6, 0, ys - g, z_r0, z_r1 - 1.5) & outer
        body += end_wall - cyl_x(p.roll_core_d / 2 - 1, 3, xe, roll_y, roll_z)
    body -= exit_slot
    body -= groove
    bosses = []
    for sx in (-1, 1):
        bx, bz = sx * (Wi / 2 - 2.2), z_e0 + 2.2
        bosses.append((bx, bz))
        body += (cyl_y(2.5, 0, ys - g, bx, bz) & outer)
        body -= cyl_y(p.insert_hole_d / 2, ys - g - p.insert_depth - 0.5, ys + 1, bx, bz)
    for sx in (-1, 1):
        body -= box(sx * 22 - 6, sx * 22 + 6, ys - g - 1.2, ys, z_div - 1.2, z_div + 0.01)
    usb_y = yi1 - c - p.bat_t - p.bat_swell - c - p.pcb_comp_top + 1.0
    usb_z = z_e0 + 5 + p.pcb_h * 0.5
    body -= box(W / 2 - w - 1, W / 2 + 1, usb_y - 2.6, usb_y + 2.6, usb_z - 5.0, usb_z + 5.0)
    body -= box(W / 2 - 1.0, W / 2 + 1, usb_y - 3.9, usb_y + 3.9, usb_z - 6.8, usb_z + 6.8)
    btn_y, btn_z = usb_y - 1.0, z_e1 - 6.0
    body -= cyl_x(2.2, w + 2, W / 2 - w / 2, btn_y, btn_z)
    body -= cyl_x(4.2, 2.6, W / 2, btn_y, btn_z)
    body -= cyl_x(0.9, w + 2, W / 2 - w / 2, btn_y, btn_z - 9)

    # ---------------- BACK COVER + ROLL DOOR ---------------------------------------
    rear = outer & box(-W, W, ys + g, T + 1, -1, H + 1)
    back = rear & box(-W, W, -1, T + 1, -1, z_div - g)
    back -= cbox(Wi, ys - 1, yi1, w, z_div + 1)
    for bx, bz in bosses:
        back -= cyl_y(p.m2_clear_d / 2, ys - 1, T + 1, bx, bz)
        back -= cone_y(p.m2_clear_d / 2 - 0.1, p.m2_csk_d / 2, T - 1.2, T + 0.01, bx, bz)
    for sx in (-1, 1):
        back += box(sx * 22 - 5.7, sx * 22 + 5.7, ys - 1.0, ys + g + 0.5, z_div - 1.0, z_div - g)
        back += box(sx * 22 - 5.7, sx * 22 + 5.7, ys + g, yi1, z_div - 3.0, z_div - g)
    for mx in (-18.0, 18.0):
        back -= cyl_y(p.magnet_d / 2 + 0.15, yi1 - 0.01, T - 0.6, mx, z_div * 0.5)

    door = rear & box(-W, W, -1, T + 1, z_div + g, H + 1)
    door -= cbox(Wi, ys - 1, yi1, z_div - 1, z_c1)
    door -= exit_slot
    hinge_y, hinge_z, kn_r, k_out = T - 3.3, z_div, 2.9, 13.0
    for sx in (-1, 1):
        xa, xb = sx * (Wi / 2 - 0.5), sx * (Wi / 2 - 0.5 - k_out)
        x0, x1 = min(xa, xb), max(xa, xb)
        back += cyl_x(kn_r, x1 - x0, (x0 + x1) / 2, hinge_y, hinge_z) & box(-W, W, ys + g, T, -1, H)
        door -= cyl_x(kn_r + 0.35, x1 - x0 + 0.6, (x0 + x1) / 2, hinge_y, hinge_z)
    kin = Wi - 1 - 2 * k_out - 2 * 0.4
    door += cyl_x(kn_r, kin, 0, hinge_y, hinge_z) & box(-W, W, ys + g, T, -1, H)
    back -= cyl_x(kn_r + 0.35, kin + 0.8, 0, hinge_y, hinge_z)
    pin = cyl_x(1.75 / 2 + p.fit_pin, Wi + 2, 0, hinge_y, hinge_z)
    back -= pin
    door -= pin
    for sx in (-1, 1):
        pad = box(sx * 34.5 - 3, sx * 34.5 + 3, ys + g, yi1, z_c1 - 8, z_c1 - 1)
        door += pad - cyl_y(p.insert_hole_d / 2, ys - 1, ys + g + p.insert_depth, sx * 34.5, z_c1 - 4.5)
    rib = cyl_x(bay_r + 1.2, bay_w - 2, 0, roll_y, roll_z) - cyl_x(bay_r, bay_w, 0, roll_y, roll_z)
    door += rib & box(-W, W, ys + g, yi1 + 0.01, roll_z - 4, roll_z + 12)
    for mx in (-18.0, 18.0):
        door -= cyl_y(p.magnet_d / 2 + 0.15, yi1 - 0.01, T - 0.6, mx, (z_div + H) / 2)

    # ---------------- tear plate: groove side of slot, flush, teeth overhang slot ----
    seat_y1 = nip_y - p.exit_slot_gap / 2
    tp_depth, tp_t = 4.5, 1.2
    body -= cbox(sl + 1.0, seat_y1 + 0.6 - tp_depth - 0.2, seat_y1 + 0.01, H - tp_t - 0.1, H + 1)
    tb = Pos(0, seat_y1 + 0.6, H - tp_t - 0.1) * tear_plate(p, sl, tp_depth, tp_t, teeth="+Y")

    # ---------------- ghosts -------------------------------------------------------
    bat_y1 = yi1 - c
    bat = cbox(p.bat_w, bat_y1 - p.bat_t, bat_y1, z_e0 + 5.3, z_e0 + 5.3 + p.bat_h)
    pcb_y1 = bat_y1 - p.bat_t - p.bat_swell - c - p.pcb_comp_top
    pcb = cbox(p.pcb_w, pcb_y1 - p.pcb_t, pcb_y1, z_e0 + 5 + c, z_e0 + 5 + c + p.pcb_h)
    roll = cyl_x(p.roll_d / 2, p.roll_w, 0, roll_y, roll_z)
    core = cbox(p.core_w, core_y0, ys - 0.3, z_r1 + c, z_r1 + c + p.core_h)
    platen = cyl_x(p.platen_d / 2, 60, 0, ys + p.platen_d / 2 + 0.3, z_c1 - 7)
    motor = cyl_x(p.motor_d / 2, p.motor_l, -Wi / 2 + p.motor_l / 2 + 0.5, ys - 10, z_r1 + 8)

    e = 22.0
    parts = [
        PartSpec("body", body, "print", "#e7e2da", (0, -e, 0), "PETG / ASA",
                 "Lens-profile front shell: roll cradle, core bay, divider, inserts, finger groove.",
                 "Print standing on its bottom edge, chest side towards you; lens front needs no supports above 45 deg - "
                 "tree supports only under the finger groove lip."),
        PartSpec("back_cover", back, "print", "#cfc8bd", (0, e, -10), "PETG / ASA",
                 "Fixed electronics cover, hook tabs + 2x M2, outer hinge knuckles.", "Chest face down."),
        PartSpec("roll_door", door, "print", "#c3bbae", (0, e * 1.6, 12), "PETG / ASA",
                 "Hinged roll door carrying the platen carrier; magnets optional.", "Chest face down."),
        PartSpec("tear_bar", tb, "print", "#8f8a82", (0, -e * 0.4, 18), "PETG / CF-PETG (or stainless insert)",
                 "Flush serrated plate at the end of the finger groove.", "Flat, teeth in-plane."),
        PartSpec("ghost_pcb", pcb, "ghost", "#2f7d4f", (0, -e * 0.2, 0), "", "Mainboard"),
        PartSpec("ghost_battery", bat, "ghost", "#d8a72c", (0, e * 0.3, 0), "", "1000 mAh LiPo"),
        PartSpec("ghost_roll", roll, "ghost", "#f4f1ea", (0, 0, 0), "", "58 x 30 mm roll"),
        PartSpec("ghost_core", core, "ghost", "#1d1f22", (0, -e * 0.3, 0), "", "Print core"),
        PartSpec("ghost_platen", platen, "ghost", "#3a3d42", (0, e * 1.6, 12), "", "Platen roller (on door)"),
        PartSpec("ghost_motor", motor, "ghost", "#9aa0a6", (0, -e * 0.3, 0), "", "Stepper"),
    ]
    return Concept(
        key="C", title="Feeder", tagline="Full roll, built around the tear",
        pitch=("Keeps the full 30 mm roll but wraps it in a lens profile - thin at the bottom edge, "
               "full thickness only at the roll, tapered at the top. A finger groove leads straight "
               "to the slip and a flush serrated bar makes the tear blind and one-handed."),
        pros=["Full 30 mm roll (~3.6 m, 40+ slips)",
              "Best blind-tear ergonomics: finger groove -> slip -> tear bar",
              "Lens profile slides into a pocket and doesn't print through the cloth",
              "Flat chest face for magnets / steel plate"],
        cons=["Tallest (~105 mm) - needs a deep inside pocket",
              "~37 mm at its thickest (roll) - thinner than stock, thicker than Slab",
              "Requires transplanting print core + platen carrier (moderate surgery)"],
        risk="Medium", surgery="Move print core + platen carrier out of the stock chassis",
        parts=parts,
    )
