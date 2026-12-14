"""
PeriPrint casing - shared parameters (all units mm).

Every number here is tagged with where it comes from:
  [SPEC]  manufacturer spec (peripageglobal.com A6 product page)
  [FCC]   measured off the scaled FCC 2ASPY-A6 internal/external photos (+/-1.5 mm)
  [GUESS] reasoned default - MUST be replaced by caliper numbers (see TEARDOWN.md section 7)

Coordinate frame used by every concept ("pocket frame"):
  X = width (paper / roll axis), centred on X=0
  Y = thickness, Y=0 is the OUTER face (towards the audience / jacket front),
      +Y goes towards the performer's chest
  Z = height, Z=0 is the bottom, paper exits at the TOP (+Z)
"""
from dataclasses import dataclass, replace


@dataclass
class P:
    # ---------------- stock PeriPage A6 ----------------
    stock_outer: tuple = (79.0, 79.0, 42.0)   # [SPEC] W x D x H of the stock white shell
    stock_core_w: float = 76.0     # [GUESS] black inner chassis width  (79 - 2x1.5 shell)
    stock_core_h: float = 76.0     # [GUESS] black inner chassis depth (becomes Z in pocket frame)
    stock_core_t: float = 39.0     # [GUESS] chassis + black lid frame stack height (becomes Y)
    stock_lid_t: float = 10.0      # [GUESS] black lid frame thickness incl. platen
    stock_mass_g: float = 160.0    # [SPEC] whole printer

    # ---------------- paper roll ----------------
    roll_w: float = 58.0           # [SPEC] 56-58 mm wide rolls; design for the widest
    roll_d: float = 30.0           # [SPEC] max diameter <=30 mm
    roll_d_slim: float = 22.0      # [GUESS] concept B reduced roll (approx 1.6 m of paper)
    roll_core_d: float = 12.0      # [GUESS] cardboard core OD (no spindle used - cradle only)
    bay_radial_clr: float = 1.0    # roll -> cradle radial clearance (lets 30.5 mm rolls in)
    bay_axial_clr: float = 0.75    # per side, roll end -> bay end wall

    # ---------------- harvested electronics ----------------
    pcb_w: float = 71.0            # [FCC] mainboard ~71 x 39 mm (photo-measured)
    pcb_h: float = 39.0            # [FCC]
    pcb_t: float = 1.6             # [GUESS] standard FR4
    pcb_comp_top: float = 3.5      # [GUESS] tallest top-side part (connectors / micro-USB)
    pcb_comp_bot: float = 1.0      # [GUESS] bottom side (label + test pads)
    bat_w: float = 48.0            # [FCC] 1000 mAh 3.7 V 3.7 Wh LiPo, photo ~37 x 48
    bat_h: float = 36.0            # [FCC]
    bat_t: float = 6.0             # [GUESS] 6.0 mm class cell (label reads ICP6x34x48-ish)
    bat_swell: float = 0.6         # LiPo swell allowance (10 %)
    core_w: float = 76.0           # [GUESS] print core = head + platen + gear train + motor
    core_t: float = 20.0           # [GUESS] (thickness in Y)
    core_h: float = 22.0           # [GUESS] (height in Z)
    platen_d: float = 8.0          # [GUESS] platen roller diameter (rubber)
    motor_d: float = 15.0          # [FCC] stepper can ~15 mm
    motor_l: float = 12.0          # [FCC]

    # ---------------- tolerance scheme (P1S, 0.4 nozzle, 0.2 layers) ----------------
    clr: float = 0.30              # per side, printed part <-> harvested part
    fit_slide: float = 0.20        # per side, printed <-> printed sliding fit (doors, slider)
    fit_seam: float = 0.30         # total gap between mating shells (visual seam)
    fit_pin: float = 0.15          # radial, hinge pin (1.75 mm filament / M2 pivot screw)
    insert_hole_d: float = 3.2     # M2 x 3 heat-set insert (OD 3.5 knurl) -> 3.2 hole
    insert_depth: float = 4.0
    m2_clear_d: float = 2.4        # M2 clearance
    m2_csk_d: float = 4.4          # M2 countersink head
    magnet_d: float = 10.0         # 10 x 1.5 mm N52 disc (optional pocket fixing)
    magnet_t: float = 1.5
    knuckle_clr: float = 0.35      # radial clearance around a mating hinge knuckle
    knuckle_gap: float = 0.40      # axial gap between knuckles

    # ---------------- variants ----------------
    usb: str = "micro"             # "micro" (unit in hand) | "usbc"
    tear: str = "printed"          # "printed" PETG plate | "steel" (cut tape-dispenser blade)
    bed_chamfer: float = 2.0       # 45 deg chamfer on bed-side face loops (PETG: no droop)

    # ---------------- shell ----------------
    wall: float = 1.8              # 4 perimeters @ 0.45 mm
    wall_face: float = 2.4         # faces that carry magnet / pad recesses
    lid_skin: float = 1.6
    r_outer: float = 6.0           # outer edge radius (snag-free)
    pad_depth: float = 0.6         # TPU / silicone grip-pad recess
    tear_pitch: float = 1.6        # serrated tear bar tooth pitch
    tear_tooth_h: float = 1.0
    exit_slot_w: float = 60.5      # exit slot length (58 roll + 2.5)
    exit_slot_gap: float = 2.6     # exit slot width (paper ~0.06 mm; room for curl)

    # ---------------- material ----------------
    pla_density: float = 1.24      # g/cm3 (PETG: 1.27, set by petg())
    infill: float = 0.15
    shell_depth: float = 0.9       # effective solid skin per surface (2 walls / 4-5 top-bottom)


# Charge-port openings: (receptacle opening W x H, cable-boot recess W x H, recess depth)
USB_PORTS = {
    # Micro-USB B receptacle 7.5 x 2.5 shell; typical plug overmold ~10.5 x 6.5
    "micro": dict(open_w=8.6, open_h=3.6, boot_w=11.6, boot_h=7.4, boot_d=1.2),
    # USB-C receptacle 8.94 x 3.26; typical plug overmold ~12.2 x 6.5
    "usbc": dict(open_w=10.0, open_h=4.4, boot_w=13.2, boot_h=7.6, boot_d=1.2),
}


def petg(**kw) -> P:
    """Concept-B production profile for PETG on a Bambu P1S (0.4 nozzle, 0.2 layers).
    PETG oozes/strings and has a softer first layer than PLA, so sliding fits, hinge
    pin and knuckles get +0.05..0.1 mm; component clearance +0.05 mm."""
    base = replace(P(), clr=0.35, fit_slide=0.25, fit_seam=0.40, fit_pin=0.20,
                   knuckle_clr=0.45, knuckle_gap=0.50, insert_hole_d=3.2,
                   tear_pitch=2.0, tear_tooth_h=1.2, pla_density=1.27, infill=0.15)
    return replace(base, **kw)
