# PeriPrint enclosure: design notes (concept stage)

Sources: `casing/src/` (one module per concept, shared `params.py`).
Rebuild: `python casing/src/build_all.py && python casing/src/build_preview.py && python casing/src/render_png.py`
Outputs: `casing/out/<concept>/*.stl` (all parts, including ghosts), `*.step` (printed parts), `manifest.json`.

## Pocket frame
X = width (roll axis), Y = thickness (0 = outer/audience face, +Y = chest), Z = height (exit at the top).

## Tolerance scheme (concept stage, PLA values)

Concept B production uses the looser PETG profile `params.petg()`; see PRINT_GUIDE.md section 7.

| Interface | Clearance | Param |
|---|---|---|
| Printed part ↔ harvested part (board, battery, chassis) | 0.30 mm per side | `clr` |
| Printed ↔ printed sliding (slider, door edges) | 0.20 mm per side | `fit_slide` |
| Mating shell seam | 0.30 mm total | `fit_seam` |
| Hinge pin (1.75 mm filament or M2 pivot) | 0.15 mm radial (Ø2.05 hole) | `fit_pin` |
| Roll → cradle | 1.0 mm radial, 0.75 mm per end | `bay_radial_clr`, `bay_axial_clr` |
| LiPo thickness swell allowance | +0.6 mm | `bat_swell` |
| M2 × 3 heat-set insert | Ø3.2 hole, 4 mm deep | `insert_hole_d` |
| M2 clearance / countersink | Ø2.4 / Ø4.4 | |
| 10 × 1.5 mm magnet pocket | Ø10.3, glued; 0.6 mm skin when printed from inside | |

Walls are 1.8 mm (4 perimeters). Faces that carry pad or magnet recesses are 2.4 mm. Outer edges are rounded at R6–R7.

## Closures
- A: 4 × M2 countersunk self-tappers through the outer face into the stock chassis bosses. The lid cap goes on the stock lid frame with 2 × M2 plus VHB tape.
- B/C: the back cover hooks under the divider (2 tabs) and takes 2 × M2 into heat-set inserts at the bottom corners. The roll door pivots on a 1.75 mm filament pin through 3 knuckles. The stock platen snap latches it, and optional 10 × 1.5 magnets hold it more firmly.
- Snap-fit alternative: replace the screws with 2 cantilever snaps (1.2 mm thick, 0.6 mm hook). This is planned for the final CAD once the boss positions are measured.

## Material
**PETG or ASA, not PLA**, for anything worn against the body or left in a car. PLA starts to creep at about 55 °C. The weights shown in the preview are a PLA 15 % estimate, as requested; PETG comes out about 3 % heavier.
Optional TPU 95A grip pad for the outer-face recess (0.6 mm deep). The tear plate should be CF-PETG, or swap in a 0.5 mm stainless serrated strip of the same outline.

## Print orientation (no supports, apart from the one noted)
- Bodies: outer face down. Cradle, divider and end walls print vertically. USB and button holes bridge less than 11 mm.
- A lid cap, B/C back cover and door: chest face down.
- C body: standing on its bottom edge. The lens front stays above 45°; use tree supports under the finger-groove lip only.
- Tear plate: flat, teeth in the XY plane, which gives the sharpest teeth.
