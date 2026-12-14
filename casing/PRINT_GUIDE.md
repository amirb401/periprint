# PeriPrint "Slab" (Concept B): print and build guide

**Printer:** Bambu Lab P1S, 0.4 mm nozzle.
**Material:** PETG.
**Default variant:** Micro-USB port, printed PETG tear plate.

> **Order of work:** print the fit-test kit (§2) → take the measurements (§8) → update
> `params.py` → rebuild → print the shell (§3). Do not cut the stock chassis before you pass gate G2 (§6).

Rebuild everything after a parameter change (about 1 minute). Run from the worktree root, in this order:

```
python casing/src/build_all.py         # concept STLs (model frame) + manifest
python casing/src/build_b_final.py     # B production + fit-test print files, plates.json
python casing/src/build_preview.py     # casing/preview/index.html
```

## 1. Files

| Folder / file | What it is |
|---|---|
| `out/b_slab/final/B_plate1_shell_microUSB.3mf` | **Plate 1.** Body, back cover and roll door, already in print orientation |
| `out/b_slab/final/B_plate2_small_parts.3mf` | **Plate 2.** 2 tear plates and 2 button plungers (1 spare of each). Print at 0.12 mm |
| `out/b_slab/final/B_*.stl` / `B_*.step` | One file per part, in print orientation (STL) and in the model frame (STEP, for edits in Fusion/Onshape) |
| `out/b_slab/final/variants/B_plate1_shell_USBC.3mf`, `B_body_USBC.stl` | Body with a USB-C opening (`usb="usbc"`); the other parts are identical |
| `out/b_slab/final/variants/B_tear_carrier_STEEL.stl` | Carrier for the optional steel tear strip (`tear="steel"`) |
| `out/b_slab/fit_test/B_fit_{a,b,c}_*.3mf` + `B_fit_*.stl` | Fit-test kit, one plate per coupon set |
| `out/b_slab/plates.json` | Grams, metres, layer count and estimated time for every plate |

These are plain 3MFs: geometry plus named objects, but no embedded Bambu settings. Open one in Bambu Studio
(File → Open, or drag it onto the window) and pick the presets from §4. Every object is already on the bed in its print orientation.
**Do not let Bambu Studio "auto-orient" the parts.**

## 2. Fit-test kit (print first)

Each piece is sliced from the production CAD, so a coupon that fits means the real part fits. Every piece
carries a label tab with its nominal (CAD) dimension, e.g. `b ROLL 24.0x59.5`. Report each check as **tight / OK / loose**,
with a caliper reading where you can.

| Plate | Pieces | What to test | Est. time | Est. filament |
|---|---|---|---|---|
| **a**: core bay + hinge | a1 core-bay slice (left 20 mm: front, side and top walls, slot), a2 door hinge end, a3 back-cover knuckle, a4 door nip end | Push the **stock print core's left end** (motor end) into a1: does it seat with the head line at the nip edge? Push a 1.75 mm filament pin through a3 + a2: snug, not forced? Does the door swing 100° freely? Hold a4 against a1: does the pad line up with the platen carrier's screw holes? | ~17 min | ~7 g / 2.4 m |
| **b**: cradle + slot + tear | b1 lower half of the roll cradle (saddle ribs + end walls), b2 body top edge, b3 door top edge, b4 tear plate | A **22 mm roll** drops in and spins freely with less than 1 mm end-play. Press b4 into b2's recess: needs a firm push, sits flush. Hold b2 and b3 together (0.4 mm seam) and slide a slip through the 2.6 mm slot, then tear it toward the outer face. Clean tear? | ~19 min | ~9 g / 2.8 m |
| **c**: board / battery bay | c1 right 22 mm of the board bay (port opening, button guard, LED hole, insert boss), c2 cover slice, c3 plunger | The board's right end slides in with the charge port centred in the opening. A cable plugs in fully, boot included. The plunger reaches the button and clicks it. Set an M2 insert in the boss and drive a screw through c2 | ~18 min | ~8 g / 2.6 m |

The whole kit is about 54 min and 24 g (7.8 m). Times are estimates from the geometry and could be off by ±30 %.
Bambu Studio's slice preview gives the exact numbers.

If a coupon is tight or loose, send the reading and the coupon ID. Most fixes are a one-number change in `params.py`
(see §8), then a rebuild.

## 3. Production plates

| Plate | Contents | Layer | Est. time* | Est. filament |
|---|---|---|---|---|
| 1, shell | body 29.7 g, back cover 15.2 g, roll door 17.7 g | 0.20 mm | **~2 h** (121 min) | ~63 g / 20.5 m |
| 2, small parts | 2 tear plates + 2 plungers | 0.12 mm | ~5 min | ~1 g |

\*Plus about 5 min of warm-up, auto bed levelling and purge per plate. Estimates assume about 7 mm³/s effective average flow
plus 2.5 s per layer. One full set (both plates) uses about 64 g of PETG, so a 1 kg spool makes roughly 14 sets after test prints.

## 4. Slicer settings (Bambu Studio)

| Setting | Plates 1 + fit kit | Plate 2 (tear plate / plunger) |
|---|---|---|
| Printer preset | Bambu Lab P1S 0.4 nozzle | same |
| Filament preset | **Bambu PETG HF** (first choice) or **Bambu PETG Basic** / Generic PETG | same |
| Process preset | **0.20mm Standard @BBL X1C** (Bambu Studio's process preset for the P1S) | **0.12mm Fine @BBL X1C** |
| Nozzle temperature | Profile default (PETG HF 245–255 °C, Basic about 255 °C) | same |
| Bed / plate | **Textured PEI at 70 °C**. On smooth PEI, apply glue stick as a release layer; PETG can pull chunks out of smooth PEI | same |
| Wall loops | **4** (= the 1.8 mm walls, so the shell is solid) | 4 |
| Top / bottom shells | 5 / 4 layers | 6 / 6 |
| Sparse infill | **15 % gyroid** | 100 % (parts are thinner than the walls anyway) |
| Seam | **Aligned**. Paint the seam onto the inner edge of the right flank (the USB side) if it lands on the outer face | Aligned |
| Supports | **None, on every part.** Holes are vertical or bridges of 13.2 mm or less; bed faces are 45° chamfers | None |
| Brim | None for plate 1 / fit kit | **3 mm brim on the plungers** (7.7 mm footprint) |
| Cooling | Profile default (PETG HF: fan about 40–60 %, overhangs 100 %) | Keep "slow down for layer cooling" on |
| Elephant-foot compensation | 0.15 mm (keeps the chamfer crisp and the seam gap honest) | 0.1 mm |
| Precise wall | On | On; outer wall ≤ 60 mm/s for sharp teeth |
| Ironing | Off | Off |

Dry the PETG first (65 °C for 4–6 h, or AMS drying) if it pops or strings. Wet PETG is the most common reason
these fits come out tight.

## 5. Print orientation (already applied in the files)

| Part | On the bed | Why |
|---|---|---|
| Body | **Outer face down** | The audience face comes out flat and smooth. Cradle ribs, end walls, divider and insert bosses all grow straight up. Saddle ribs narrow as they rise, so there is no overhang |
| Back cover, roll door | **Chest face down** | Magnet pockets and insert holes open upward (no bridging). Knuckles fuse into the floor; their tops are 45°+ domes |
| Tear plate | Flat, teeth in-plane | Tooth tips are drawn by the outer wall, which is the sharpest result possible |
| Plunger | Head down | Flat head, round shaft |

## 6. Assembly

### 6.1 Hardware (BOM)

| Qty | Part | Notes |
|---|---|---|
| 4 (+2 spare) | M2 brass heat-set insert, M2 × 3 mm long, OD about 3.5 mm | Holes are Ø3.2 × 4 mm: 2 in the body (back cover), 2 in the door pads (platen carrier) |
| 2 | M2 × 6 countersunk screw (DIN 7991 / ISO 10642), A2 stainless or black | Back cover → body inserts |
| 2 | M2 × 4 pan screw, or the stock screws | Platen-carrier strip → door pads (positions are a guess; see M7) |
| 1 | Hinge pin: **1.75 mm filament**, about 80 mm (PETG; PLA is stiffer) | Hole is Ø2.15 and runs right through both flanks. Trim flush, then add a dot of CA or melt-cap one end |
| 1 | LED light pipe: 3 mm of **1.75 mm natural/clear PETG filament** | Ø2.15 hole. Leave it out and cover with black tape for blind mode |
| 0–4 | 10 × 1.5 mm N52 disc magnets | Optional pocket fixing. Glue (CA/epoxy) into the pockets inside the back cover and door; 0.6 mm skin stays on the outside. **Keep magnets at least 15 mm from the board's antenna edge.** The pockets are placed to allow this |
| 1 | Serrated steel strip, 58 × 4.6 × ≤0.5 mm | Only for `tear="steel"`. Cut it from a tape-dispenser or foil-box cutter blade with tin snips, deburr, then epoxy into the carrier |
| | Kapton tape, CA glue, 5-min epoxy, thin double-sided foam tape (battery) | |
| | Paper: 57 mm × ≤22 mm diameter rolls (sold as 57×20; or unwind a 57×30 roll down to 22 mm) | |

### 6.2 Prepare the printed parts
1. Remove any stringing (PETG). Pass a 2.0 mm drill through the hinge holes by hand and a 2.2 mm drill through the
   button hole if it's tight.
2. **Heat-set inserts:** soldering iron at **240 °C** with an insert tip. Press slowly and vertically until the insert is
   flush to 0.1 mm proud, then hold a flat steel part on it for 5 s while it cools. Body bosses: 2. Door pads: 2.
3. Press the tear plate into the body's top-edge recess with its **teeth toward the slot**, flush or 0.1 mm low. Add a drop
   of thin CA from underneath.
4. Push the light pipe in and trim it flush (optional).

### 6.3 Electronics bay
1. Follow `TEARDOWN.md` steps 0–7. Battery disconnected, board out, battery off.
2. Fit the board into the body's lower bay, component side toward the chest, charge port in the right-flank opening.
   **Check that a cable plugs in fully before you go on.**
3. Stick the battery behind the board with thin foam tape. Leave its leads slack, route them through the divider's
   wire notch (right side), and plug them in last.
4. Drop the plunger into the button hole from outside. It's captive once the board is in.

### 6.4 Print-core transplant (gated; read all of it first)

**Gate G1: measure.** Fill in M1–M9 of §8 on the stock unit and confirm that coupon **a** passed with the real core.
Do not cut anything yet.

**Gate G2: confirm the cut lines.** Send me M1–M9 plus photos. I'll put the exact cut planes (a razor-saw line on the black chassis
behind the head bracket, and on the black lid frame behind the platen bushings) into the CAD and this guide.
**No cutting before G2.**

**G3: cut.** Use a razor saw, cutting slowly, with masking tape over the head and gears to keep chips out. Never cut through the
head bracket, its springs, the gear-train plates or the platen bushings. Deburr, then blow out the swarf.

**G4: dry fit.**
1. Seat the print core in the body's top bay, motor on the left, head line on the nip plane (the body/door seam).
2. Screw the platen-carrier strip to the door pads.
3. Put the door on: line the door knuckle up between the back-cover knuckles and slide the 1.75 mm pin in from one flank.
4. Close the door: the platen bushings should snap into the head-bracket seats (same feel as the stock lid).
5. Feed a slip by hand and check that the paper path is straight and the tear plate catches the paper.

### 6.5 Close up
1. Connect the head flex, motor and battery (battery last).
2. Hook the back cover's 2 tabs under the divider, swing it shut and fit 2 × M2 × 6 countersunk screws. Snug them;
   PETG creeps if over-tightened.
3. Load a 22 mm roll: open the door and drop the roll in, paper coming off the chest side and up. Pull 3 cm through
   the nip and close the door. Print a test slip from the app.

## 7. Clearances in the PETG profile (`params.petg()`)

| Interface | PETG value | (PLA concept value) |
|---|---|---|
| Printed ↔ harvested part (board, battery, core) | 0.35 mm per side | 0.30 |
| Printed ↔ printed sliding | 0.25 mm per side | 0.20 |
| Shell seam (total) | 0.40 mm | 0.30 |
| Hinge pin, radial (1.75 filament → Ø2.15) | 0.20 mm | 0.15 |
| Knuckle radial / axial | 0.45 / 0.50 mm | 0.35 / 0.40 |
| Tear teeth pitch / height | 2.0 / 1.2 mm (coarser stays sharp in PETG) | 1.6 / 1.0 |
| Bed-side edges | 45° × 2.0 mm chamfer (no fillet droop) | R6 fillet |

## 8. Measurement sheet (Micro-USB unit)

Calipers, 0.1 mm. The **coupon** column says which fit-test piece checks the result.

| # | Measure on the stock unit | Updates in `params.py` (current) | Coupon |
|---|---|---|---|
| M1 | Print core overall width, head + gears + motor (X) | `core_w` (76.0) | a1 |
| M2 | Print core depth, front of head bracket to nip line (Y), body side only | `core_t` (20.0, of which `platen_d` + 1 sits in the door) | a1 |
| M3 | Print core height (Z) | `core_h` (22.0) | a1 |
| M4 | Platen roller diameter, rubber length, bushing Ø / width | `platen_d` (8.0) | a4 |
| M5 | Motor can Ø × length and its axis offset from the platen axis | `motor_d` (15), `motor_l` (12), ghost only for now | a1 |
| M6 | Nip position: paper exit line relative to the head bracket front | `ys` derivation (currently = back face − 2.4 − platen − 2) | a1 / a4 |
| M7 | Platen-carrier screw spacing and boss height on the lid-frame strip | pad X ±34.5, Z = top − 6.5 (in `concept_b_slab.py`) | a4 |
| M8 | Head flex length and exit position (must reach the board through the divider notch) | divider notch (right, 14 mm) | none (dry fit) |
| M9 | Paper-out sensor position and type | not modelled yet, needs a window in the cradle | none |
| M10 | Board W × H × thickness, plus the tallest part on each side | `pcb_w` (71), `pcb_h` (39), `pcb_t` (1.6), `pcb_comp_top` (3.5), `pcb_comp_bot` (1.0) | c1 |
| M11 | **Micro-USB** receptacle centre: distance from the board's bottom edge, and height above the board | `usb_z` (bottom + 5 + 0.35 + 19.5), `usb_y` (board top + 1.6) | c1 |
| M12 | Button: position on the board, cap height, travel | `btn_y` (7.8), `btn_z` (39.5) in `concept_b_slab.py` | c1 / c3 |
| M13 | LED position on the board | `led_z` (button − 9) | c1 |
| M14 | Battery W × H × thickness (label: mAh / Wh) | `bat_w` (48), `bat_h` (36), `bat_t` (6.0) | c2 |
| M15 | Fresh 22 mm roll: real OD and core ID/OD | `roll_d_slim` (22), `roll_core_d` (12) | b1 |
| M16 | Paper width on your rolls (56 / 57 / 58) | `roll_w` (58) | b1 |

The most important ones are **M2/M6** (body thickness and nip plane), **M3** (height), **M10/M11** (board and port)
and **M14** (battery thickness on your revision). Together they set the outer size and the position of every opening.
