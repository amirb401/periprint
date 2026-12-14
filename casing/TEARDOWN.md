# PeriPage A6 teardown guide (for the PeriPrint enclosure)

Read the whole guide before you pick up a tool. The goal is to get the print engine,
board and battery out **without** changing the head/platen geometry and without
puncturing the LiPo.

## 0. Sources and how sure we are

| Tag | Meaning |
|---|---|
| **CONFIRMED** | Seen directly in a primary source (FCC filing photo, official spec page or manual) |
| **MEASURED** | Scaled off an FCC photo against the ruler in the shot. Good to about ±1.5 mm, worse where parallax applies |
| **INFERRED** | The most likely reading of the photos plus normal mini-printer practice. Check it on your unit |
| **UNKNOWN** | No source found. You'll find out when you open it |

Primary sources:

- **FCC ID 2ASPY-A6**, grantee Xiamen iLead Tek Co., Ltd. (grantee code 2ASPY), granted 2022-03-22.
  Test lab report CTL2202212102-WF.
  - Exhibit list: https://fccid.io/2ASPY-A6
  - Internal photos (3 pages): https://fccid.io/2ASPY-A6/Internal-Photos/Internal-photos-5767447
  - External photos (2 pages): https://fccid.io/2ASPY-A6/External-Photos/External-photos-5767446
  - User manual (6 pages): https://fccid.io/2ASPY-A6/User-Manual/User-manual-5767454
  - Model family letter: https://fccid.io/2ASPY-A6/Attestation-Statements/Model-family-declaration-5767455.
    It declares A6, A6s, A6Plus, A6Pro, B6, C6, G6, G7, Q6, Q7, J7 and others as the "same electrical, PCB and BOM".
  - Local copies of the key photos are in `casing/teardown_refs/`.
- Official spec, PeriPage store (Shopify product JSON): https://www.peripageglobal.com/collections/a6
- Paper roll listings (official store, Amazon, Shopee) via Bing: 56–58 mm wide, ≤30 mm diameter, ~3.6 m per roll.

I found no iFixit guide, YouTube teardown or Reddit thread for this exact model. Web search was
blocked in my environment, so the FCC filing is the only "inside" source. It is a good one: it has
scaled photos of the opened shell, the board (both sides) and the battery.

## 1. What is confirmed

| Item | Value | Source |
|---|---|---|
| Outer size | **79 × 79 × 42 mm**, 160 g | CONFIRMED, official spec |
| Official clear protective case | 80 × 80 × 43 mm inner | CONFIRMED, official store |
| Paper | 56–58 mm wide, **roll Ø ≤ 30 mm** (sold as "56×30"), print width 48 mm / 384 dots | CONFIRMED |
| Charge port | **Micro-USB**, 5 V / 2 A | CONFIRMED in spec, board photo and the cable in the FCC photo. **Your unit is USB-C, so it is a later board revision. See Q1** |
| Battery (FCC unit) | 3.7 V **1000 mAh, 3.7 Wh** LiPo pouch, Shenzhen Hengnengda, dated 2021-03-31, measured **~37 × 48 mm**, about 6 mm thick | CONFIRMED label, MEASURED size |
| Battery (spec page) | "7.4 Wh". This contradicts the FCC unit. A later revision may use 2000 mAh, which would be thicker | CONFIRMED discrepancy |
| Mainboard | silkscreen "AYS21IP203 IP219 V1.1 20210715", measured **~71 × 39 mm**. Micro-USB on a short edge, PCB trace antenna along one long edge, wide flex connector in the middle (head), 2-pin battery connector in a top corner, DEBUG pads on the back | CONFIRMED / MEASURED |
| Power button | Hold 3 s for on/off; press twice to print the pairing QR code | CONFIRMED, manual |
| LED | Green = charged/normal. Red = charging, out of paper, over-heat or cover open. Red flashing = low battery. Orange = debug mode | CONFIRMED, manual. The LED's position on the board is UNKNOWN |
| Lid | The whole "bear face" is the lid ("front cover"). Open: "push away" with a thumb at the edge. Close: "press the cover" with both thumbs | CONFIRMED, manual drawings |
| Tear edge | Serrated teeth along the lid's free edge | CONFIRMED, lid-open photo |
| Internal stack (from the bottom cover up) | white bottom cover → mainboard → battery + stepper motor (side by side) → black inner chassis with curved roll cradle → lid | CONFIRMED, internal photos p1 |
| Motor | Silver can stepper, measured about Ø15 × 12 mm. Orange flex cable, white plastic gear train at the left end of a long black roller | CONFIRMED / MEASURED |
| Screws | Small Phillips screw heads at the **front corners inside the roll bay**, visible with the lid open. Two black screw bosses with screws plus two more holes on the chassis rim | CONFIRMED, external p2 and internal p1. The size is UNKNOWN; PH00 is the usual fit for M1.7–M2 self-tappers |
| Back cover | Plain, with no visible screws in the FCC bottom-view photo | CONFIRMED |

## 2. How the engine is most likely laid out (INFERRED, check in step 2)

PeriPage A6 is a standard **clamshell** printer:

- The **rubber platen roller rides in the lid's free edge**, right under the serrated tear teeth.
  It has a plastic gear on one end. When you close the lid, its bushings snap into seats in the
  body, and that snap is the lid latch ("press the cover"). The platen gear then meshes with the
  white gear train driven by the stepper.
- The **thermal head is in the body**, on a spring-loaded bracket at the exit edge. The manual's
  "clean the printer head" drawing shows the head in the body with the lid open.
- Paper runs from the cradle, up over the head, through the nip and out at the lid seam.
- The roll **sits loose in a curved cradle**: there is no spindle and no core shaft.
- The battery and stepper sit under the front part of the cradle, and the mainboard covers both.

Evidence: the lid-open photo shows a dark roller across the lid edge just under the teeth, and a
bar with end bushings plus two latch slots at the front of the body. The bottom-view photo shows a
long black roller with the white gear train at its left end, which fits a closed lid's platen seen
through an open strip. Low-confidence alternative: the platen sits in the body and the lid only
holds the tear bar or a pressure plate. **Step 2 below settles this in 10 seconds without any
tools.**

## 3. Tools

- Phillips **PH00** and **PH000** (precision), plus a magnetic parts tray or an ice-cube tray with labelled cups
- Plastic spudger, a nylon "black stick", and **4 thin guitar picks** (0.46–0.6 mm)
- Plastic opening tool or old credit card. **No metal pry tools near the battery or the flex**
- Fine ESD-safe tweezers, Kapton tape, a fine marker
- 99 % isopropyl alcohol with a pipette, and dental floss (for battery adhesive)
- Digital calipers (0.01 mm resolution), a phone camera, nitrile gloves
- Optional: hair dryer on low (softens adhesive), multimeter (battery voltage), LiPo-safe bag

## 4. Step by step

### Step 0: Prepare (5 min)
1. Charge or discharge to roughly 40–60 % (the LED goes green after a full charge, so stop a bit
   earlier). A half-charged LiPo is the safest one to handle.
2. Hold the power button for 3 s to switch off. Unplug USB.
3. Open the lid and take the paper roll out.
4. Photograph all 6 faces. Photograph the open bay straight down with a ruler in shot.

### Step 1: Find every fastener
1. **Roll bay**: with the lid open, look into the front corners of the bay (the exit side). The FCC
   photo shows small Phillips screws there. Count them; expect 2–4.
2. **Back cover**: no screws are visible in the FCC photos. Run a fingernail over every label and
   rubber foot. A dimple under a label means a screw. If you find one, peel the label back with a
   plastic card and save it.
3. Look along the hinge for any pin caps or screws.

### Step 2: Confirm the platen location (no tools)
With the lid open, spin the black rollers with a finger:
- If the rubber roller **leaves with the lid**, the platen is in the lid. This is the expected
  layout, and it is what all three concepts assume.
- If the rubber roller **stays in the body** and turns the gears with it, tell me before you go on.
  Concepts B and C would change.

Photograph the lid's inside edge and the body's front edge up close, with a ruler.

### Step 3: Take out the bay screws
Use a PH00 and press down hard: these are small self-tappers in soft plastic. Keep them in a cup
labelled "bay". Do not over-tighten them when you re-use them.

### Step 4: Separate the bottom (back) cover
The cover is probably held by clips once the bay screws are out.
1. Put the printer face down (lid down) on a soft cloth.
2. Start at a **corner opposite the USB port**. Slide a guitar pick into the seam, **no deeper than
   3 mm**. The mainboard sits right under this cover.
3. Walk a second pick along the edge to release the clips. Leave picks in place as you go. Never
   twist a metal tool in the seam.
4. **Do not pry along the USB edge.** The connector is soldered to the board edge and you would
   lever the board against it.
5. Lift the cover gently. The board can be attached to it or to the chassis; check for wires before
   you pull it away.

### Step 5: Disconnect the battery first (most important step)
1. Find the **2-pin battery connector** (white housing, red and black wires) in the top corner of
   the board.
2. Pry the **plug body** straight up, alternating left and right with a plastic spudger under its
   lip. **Never pull by the wires.**
3. If the battery is soldered instead: cover the board around it with Kapton, then unsolder or cut
   **one wire at a time** and tape the end before you touch the other. Two bare leads must never
   touch, and they must never touch the board.
4. Measure the battery voltage with a multimeter. Expect 3.6–4.2 V.

### Step 6: Disconnect the head flex and the motor
1. The **thermal head flex** goes into the wide connector in the middle of the board. Photograph
   which way the contacts face. Flip the locking bar up with a fingernail or spudger (ZIF or
   flip-lock), then slide the flex out straight. **Do not crease it**: one sharp fold and the head
   is scrap.
2. The motor (orange flex) and any small wire harnesses (white wires run up the side toward the
   lid) come off the same way. Label each with tape.
3. Take out any board screws and lift the board out. Store it in an anti-static bag.

### Step 7: The battery
- The battery is held to the chassis with foam or pressure-sensitive tape, beside the motor.
- Slide **dental floss** under one short edge and saw gently. Add a few drops of isopropyl to soften
  the adhesive. Warm it with a hair dryer on low if it resists.
- **Never** bend, dent, puncture or pry the pouch with metal. A swollen, dented or hot pouch must be
  retired: put it in a LiPo bag and recycle it.
- The protection board on its top edge stays on the battery. Do not remove it.

### Step 8: Choose your path

**Path A (Pebble, zero surgery): stop taking things apart here.**
- Lift the black chassis out of the white top shell. With the bay screws out it should come free;
  look for one or two hidden clips at the hinge.
- Separate the white lid skin from the black lid frame. Look for screws under the platen, or clips
  around the rim. Leave the platen, its bushings and the latch on the frame.
- Put the board and battery back on the chassis exactly as they were. Your new shell replaces only
  the two white skins.

**Path B/C (Slab, Feeder): the print core moves, its geometry does not.**
- **Do not separate the thermal head from its bracket and springs. Do not separate the platen
  bushings from the lid frame.** The relationship that matters is head line ↔ platen axis ↔ tear
  edge, and it is fixed by those two parts.
- Measure everything in section 7 *before* any cutting.
- The cleanest route keeps the black chassis's front strip (head bracket, gear train, motor mount)
  and the black lid frame's front strip (platen and bushings). It cuts away only the roll cradle and
  the rear of the lid frame, with a razor saw. Don't cut anything until I have your measurements;
  I'll mark the cut lines on the final CAD.

## 5. Never

- Never pry within 5 mm of the **head flex** or the **battery pouch**.
- Never use metal tools on the LiPo, and never short its leads.
- Never pull the head flex out without unlocking the connector first.
- Never loosen the head spring screws, the gear-train screws or the platen bushings.
- Never pry along the USB edge of the board.
- Never touch the head's heater line with bare fingers. Clean it with isopropyl only.
- Never power up with the battery out of its pocket, where it can touch metal or be pinched.

## 6. What to keep

| Part | Path A | Path B/C |
|---|---|---|
| Mainboard (BLE, charger, LED, button?) | ✔ | ✔ |
| LiPo + protection board | ✔ | ✔ |
| Black inner chassis, whole | ✔ | front strip only (head bracket + gears + motor) |
| Black lid frame with platen roller + bushings/latch | ✔ | front strip only |
| Thermal head + spring bracket + flex | stays on chassis | stays on its bracket |
| Stepper + gear train | stays on chassis | stays on the core |
| Serrated tear teeth (on the lid) | stays | optional; the new tear plate replaces them |
| Power button cap / light pipe | discard (new parts printed) | discard |
| White shell parts, bay screws | keep the screws | keep the screws |
| Paper-out sensor (probably the small square window in the bay floor) | stays on chassis | **must stay aligned with the paper path. Measure it** |

## 7. Measurements I need from you

Calipers, 0.1 mm resolution is enough, unless noted. A photo with a ruler next to each part helps a
lot. The number before each item matches the `[GUESS]` it replaces in `casing/src/params.py`.

**Black chassis + lid (all concepts)**
1. Black inner chassis outer size, W × D × H with the lid closed. Is it a plain block, or are there
   corner notches?
2. Lid frame thickness, platen included.
3. Positions of the chassis screw holes/bosses (X, Y from one corner), screw length and thread
   diameter.
4. Hinge axis position (distance from the bottom face and from the back face), and how far the lid
   swings open.

**Print core (B/C)**
5. Head assembly envelope (head + bracket + springs): W × D × H.
6. Platen roller diameter, rubber length, and bushing diameter / width. Gear diameter and tooth
   count.
7. Motor: can diameter and length, axis position relative to the platen axis, gear-train envelope.
8. Nip position: where the paper leaves the head, relative to the chassis front face and the top
   face.

**Electronics (all concepts)**
9. Board: W × H × thickness, the tallest component on each side, and the outline (photo on a grid).
10. **Charge port: USB-C or Micro-USB?** Its centre position on the board edge and its height above
    the board.
11. Power button: is it a tact switch on the main board or on a daughter board? Position, cap
    height, travel.
12. LED: position, colour count, does it have a light-pipe hole?
13. Battery: W × L × thickness, label text (mAh/Wh), lead length and connector type.

**Paper**
14. Paper-out sensor: position and type (reflective IR window? lever?).
15. Diameter of a fresh roll, plus its core inner and outer diameter.

## 8. Questions for you

- **Q1. USB-C or Micro-USB?** Every source says Micro-USB; you said USB-C, so your unit is probably
  a newer revision (and may have the 7.4 Wh battery). The port opening is sized for USB-C with a
  cable-boot recess for now.
- **Q2. Which pocket?** Inside breast pocket (B suits it), side or inside pocket (C), or no
  constraint (A)?
- **Q3. How many slips per show?** If 15 is enough, the 22 mm roll in B is fine.
- **Q4. Fixing in the pocket:** magnets (into a sewn-in steel plate), a clip, or friction only?
- **Q5. Which way does the slip tear?** Toward the outer face or toward your chest?
- **Q6.** Should the LED be visible through a light pipe, or blind (taped over)?
- **Q7.** Are you OK with a short razor-saw cut on the stock chassis (needed for B/C)?
