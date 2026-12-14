# AGENTS.md — MechWarrior (USA) graphics editor

Everything an agent needs to work in this folder. Read it before changing anything. The human-facing page is `README.md`; this is the technical record, and it is deliberately self-contained: nothing here assumes you can see any file outside this folder.

## Ground rules

- This folder is a **self-contained project**. It must not reference, read, or require any file outside itself. `server.js` serves this folder only and refuses any path that escapes it. If you add a feature, its data has to live here — in `manifest.json`, or in a new file in this folder.
- `manifest.json` is **generated data**. Every block, placement, palette, nametable and frame list in it was read back from the running game, not typed in. Never hand-edit it to make a test pass; fix the generator or record the fact here that the generator is elsewhere.
- Nothing counts as verified unless it was observed. Every claim below lists how it was measured. When you add a claim, add its measurement.
- Check graphics **by eye** against the emulator, not only by numbers. Several wrong renders in this project's history passed a numeric check and looked obviously wrong side by side.
- Markdown in this project uses **no artificial line breaks**: one paragraph is one long line. Wrap only lists, tables and code.

## Files

| file | |
|---|---|
| `index.html` | the page |
| `app.js` | views, tools, undo, picker, PNG and ROM export; also the two test suites |
| `mwgfx.js` | the codec and PPU model; loads in a browser and in Node |
| `manifest.json` | generated: blocks, placements, palettes, nametables, scenes, assets, animation |
| `server.js` | optional static server, scoped to this folder |
| `editor.css` | styling |

## The ROM, in brief

*MechWarrior* (USA), SNES, Beam Software 1993, Activision SNS-WM-USA. 1 MB LoROM, no SRAM mapping surprises, 2 KB of battery RAM holding three 383-byte save slots. Header title `MECHWARRIOR` at `$7FC0`. Vectors in bank `$00`/`$80`: NMI `$8017`, RESET `$82F4`, IRQ `$801B`. (`$801B` is the IRQ vector; an earlier note called `$801B` the reset vector and that was wrong.)

The editor needs no ROM to be served: the page has a **Load ROM** button, reads the file locally, and remembers it in IndexedDB.

## Graphics block format

Measured by decoding captured payloads out of live emulator memory; the decoder reproduces every captured block byte for byte, and the optimal re-encoder beats the game's own compressor on every block tried, which independently confirms the cost model.

```
header : word @0  decompressed length
         word @2  (compressed length - 4)     AND  next_block = base + that + 4
         word @4  (bitstream start - 4)
layout : literals begin at offset +6; the bitstream begins at its own offset.
         TWO INDEPENDENT CURSORS - literal bytes and bits do not share a position
bits   : refill buf = (byte[ptr] << 8) | byte[ptr+1], high bit of the pair first,
         popped one bit at a time
flag 0 = LITERAL: gamma-coded count, then that many bytes copied verbatim
flag 1 = BACKREF: nbits = bit_length(current output offset)
                   v = read nbits bits  -> an ABSOLUTE position in the output
                   copy (gamma+2) bytes from v
gamma  : A=1; loop { t = bit; if t: break; A = (A<<1)|bit }
         cost of a run of n literals is 8n bits; a back-reference costs
         1 + bit_length(output offset) + 2*(bit_length(n)-1) + 1 bits
```

Three consequences that decide whether a patched ROM boots:

1. **Blocks are chained.** `next = base + (header word @2) + 4`. A re-encode MUST fit the original budget. If it overflows, the following block decodes from the wrong offset and the game shows garbage. `patchBlock` writes the new encoding, pads the rest of the budget with the original never-reached bytes, and leaves word `@2` exactly as it was.
2. **The destination is not in the header.** The caller passes it in a register, so a payload's VRAM address comes from observation, never from the block itself.
3. **A block is scene-dependent.** The same VRAM slot is refilled with different art on different screens. Never attribute a block to a slot from one capture and assume it holds elsewhere.

An optimal encoder minimises `8*len(literals) + bits` by exact dynamic programming. It beats the game's own compressor on every block measured, e.g. 1536 vs the game's 1646 on one 4096-byte block, and 2938 vs 3145 on a portrait block. On payloads with long runs of one byte the DP goes pathological; bound it (`maxrun`, `maxml`, `limit`).

## Tiles, color, and VRAM

```
tile        4bpp, 8x8, 32 bytes
            row y: byte[2y] = plane 0, byte[2y+1] = plane 1,
                   byte[16+2y] = plane 2, byte[17+2y] = plane 3
            bit 7 of each byte is the LEFTMOST pixel
VRAM byte   = 2 * (chr base in words) + 32 * tile
nametable   word: bits 0-9 tile, 10-12 palette, 13 and 14 flips, 15 priority
CGRAM index = (nametable palette bits * 16) + tile value      <- stride 16, not 8
tile value 0 is transparent
5-bit -> 8-bit: (v << 3) | (v >> 2)      NOT round(v * 255 / 31)
master brightness: scale each channel by (b + 1) / 16, truncated
```

Every one of those was pinned by experiment rather than read from documentation. A block was filled with a self-identifying byte pattern (byte *i* of every tile = `i*37 & 0xFF`, so each byte names itself and its bit pattern varies), the game drew it, and the rendered colors were grouped by predicted value. A correct model makes every group exactly one color — it did, for all 7744 pixels of the layer a portrait uses, and purity 0.986 on the other.

Two traps that cost days before they were measured:

- **Operator precedence in the tile decode.** `(p[b+2y+1] >> (7-x)) & 1 << 1` parses, in Python *and* in JavaScript, as `(p[b+2y+1] >> (7-x)) & (1 << 1)` — it tests bit 1 of plane 1 instead of contributing plane 1 as bit 1. Only plane 0 survives and every tile is garbage. Always write `(((p[...] >> (7-x)) & 1) << 1)`. This bug once made the pixel checker report 0 of 71 assets matching and was mistaken for the renderer being broken.
- **Flips.** Documentation commonly says nametable bit 13 is horizontal flip and 14 vertical. Wrong here, and applying it wrecks the render — 9340 wrong pixels on one screen. Measured against the emulator: **bit 14 is the horizontal flip**, no vertical flip is in use, and bit 13 is set on most cells and does nothing. With that rule the editor reproduces the emulator to within 0–16 wrong pixels per screen.

## Screen → nametable mapping

Two rules, both learned the hard way:

1. **Use absolute screen coordinates, then that layer's own scroll.** A rectangle that does not start at 0,0 measured from its own corner reads every cell from the wrong place, which is how a button ended up showing a piece of a cloud.
2. **Compositing is per pixel, not per cell.** The box frame is one layer and the glyph inside it another (or the room behind it). Deciding layer order once per cell gives an empty frame or a black rectangle. Walk the layers for every pixel and take the first non-transparent one. This applies to the editor and to any checker written against it — a diagnostic renderer that got this wrong produced misleading contact sheets for a whole session.

A single-layer view ("Background", "Text and icons") must stay one layer. Compositing the stack for those made every entry of a screen identical to its "Full screen", which is exactly what separating the layers was for.

## What the model still gets wrong

Measured, not guessed:

- **Color math and the priority bit are not modelled.** The menu screens run with `CGADSUB = 3` — color math enabled on BG1 and BG2. The currently-selected menu box comes out about seven units (5-bit), in the blue channel only, bluer on the console than any BG-over-BG composite gives; `(18,20,25)` and `(0,0,7)` are both absent from CGRAM, so the value is computed, not a palette entry. Sorting the stack by nametable bit 15 (priority) was tried and accounts for almost none of it: 236 wrong pixels become 233. On the Galatea menu the residue is 2632 of 57344 pixels.
- **It is not sprites.** For that same frame the emulator's own per-layer shots give `bg1` 43237 non-transparent pixels, `bg2` 9063, and `bg3`, `bg4` and `obj` **zero**. The earlier theory that the people standing in the club are OBJ and that explains the residue is false.
- **A 236-pixel residue sits on every animated static box.** Tested rather than explained: rendering such a box from the base capture's nametable misses 236 of 2304 pixels; rendering it from the *other* static phase misses 673. The two phases differ by about 673 pixels, so the screenshot is at the base phase and the dump is not one frame ahead. Bounded, still unexplained.
- **The cockpit is a different PPU mode.** The practice/battle screen is `BGMODE 0` with `TM = 19` (extended BG3) and `TS = 145` (16x16 tiles on BG1, BG3 and BG4), while every menu, holovid and conversation screen is `BGMODE 9` with 8x8 4bpp tiles. The renderer and the placement matcher only know the 8x8 case, which is why the terrain and enemy-'Mech atlases read as unplaced and the cockpit renders badly.
- Sprites and the palette-loading path are not editable at all.

## Emulator facts you need to reproduce any of this

These are properties of the emulator, not of the game, and more than one session was misled by them.

- **Screenshot row alignment.** The image the emulator writes has row *k* = screen line *k+1*. So screen line *L* is at image row *L−1*, and a rectangle at cell row *r0* crops at image row `r0*8 - 1`. Get this backwards and a perfect renderer measures 60% wrong.
- **The dump and the screenshot agree.** The emulator's help warns that dumping PPU memory at a frame stop reads "what the V-blank NMI has since written for the next picture". Tested directly: stopping on entry to the NMI handler gives a screenshot with the same frame hash as the capture and a VRAM dump that is **byte-identical**. So a disagreement on an animated box is a model gap, not a frame skew.
- **Every frame's nametables come from ONE run.** The emulator can read PPU memory each time the NMI is entered and VRAM can be read by word address, so a single run yields the nametable of every enabled layer at every frame. This replaced a path that started a fresh emulator per frame — about three minutes each — and still aliased. Two cautions: the stop frame is **absolute**, so a state restored at frame 7856 run to 23200 emulates 15345 frames; and the read fires on every one of them, so the requested window must be cut out of the output afterwards or the "animation" you find is the title screen.
- **Tile data does not move while a character talks.** On one holovid the 64 KB VRAM dumps for eight animation frames differ by 12 to 81 bytes, and every differing byte falls inside the BG2 nametable. So one dump plus per-frame nametables is enough; per-frame VRAM dumps are waste.
- **A state's restore frame** can be read by stopping on the first entry to the NMI handler after loading.
- **Save states are hash-locked to the whole ROM.** One flipped byte breaks them — including the four header checksum bytes. So a checksum-corrected build invalidates every state made against the uncorrected file.

## The header checksum

`fixChecksum` in `mwgfx.js` is the last step of every export. The 16-bit value is the sum of every byte in the file with `$7FDC-$7FDF` and `$7FF4-$7FF6` read as zero; it is written to `$7FDD` (8-bit), `$7FDE`/`$7FDF` (their complements) and `$7FF5`/`$7FF6` (16-bit, big-endian).

- **The shipped header matches no standard checksum of its own bytes.** Searched: byte sums and 16-bit little- and big-endian word sums, over the whole file, from `$8000`, and with `$7FDC-$7FDF` / `$7FF4-$7FF6` / both zeroed — no definition reproduces `7A D0 85 2F` at `$7FDC` or `0x808C` at `$7FF5/$7FF6`. Recomputing is a correction, not a restoration.
- The mapheader order is checksum first: `$7FDC` old 8-bit, `$7FDD` new 8-bit, `$7FDE`/`$7FDF` their complements. An earlier note had the labels swapped.
- Recomputing changes the file hash, which invalidates every save state locked to it.

## How the game stores text

The game's words are drawn from **one shared font block of 128 4bpp tiles**, and a text cell's tile index is the character's **ASCII code plus 39**, tile 1 being the space. Verified two ways: drawing the block spells the alphabet and the digits, and the on-screen text decodes to the game's own strings sitting as plain ASCII in the ROM — the tiles `126,108,112,110,111,123,102` read `WEIGHT:`, and `WEIGHT:` is in the ROM as text.

Useful ROM strings, all plain ASCII: `HEATSINK:`, `ARMOR:`, `JUMPJET:`, `ENGINE:`, `RATING:`, `NEW SPEED:`, `REPAIR COST:`, `RELOAD COST:`, `CHOOSE WEAPON`, `TO SELL`, `SEVERE DAMAGE`, `WEIGHT: SPEED: HEAT: ARMOR: AIRSPEED:`. The roster is at file `0x05490`: HERRAS, LARMEN SHOLEST, MEECE YERTA, RODEN WULL, LANA MANN, MUSCLES MCGRAW, VERMIN MINTER, STRANGER.

**A paragraph on a screen is not artwork.** The picker therefore offers the font as one thing, and never offers a screenful of someone's dialogue as a picture.

Not every candidate is a usable font. A second alphabet block loaded by the cockpit screen is 4229 bytes — not a whole number of tiles — has no recorded VRAM position, and reaches memory in pieces, so its bytes are not in tile order and a contiguous atlas of it is garbage. Drawing it and seeing letters was not enough; placing it was required.

## How the game says which art a screen uses

A loader reads a **job record**: the word at `record+4` is the offset of that scene's chain head, relative to the record, in the record's own bank. It decompresses the chain (the decompressor returns the next block address) and DMAs it to VRAM. The record for the screen being loaded sits in WRAM; the records are listed in ROM as 4-byte entries (`00` then a 24-bit little-endian long pointer), seven graphics entries before the table turns into code pointers.

The seven holovid portrait sets, all seen on screen and named from what the game loaded: Larman Sholest, Meece Yerta, Roden Wull, Lana Mann, Yerg Gantor, Agent Vermin Minter, Cearle Jamist. **The roster order does not match the table order** — one set is a character who is not on the roster at all — so there is no shortcut: a set is named by loading it and reading the holovid. Muscles McGraw, Duff Skully, Zach Slasher and Wolf Glupper have no portrait art; they exist only in text.

Rewriting one pointer in the job table does **not** swap a portrait: the record's sub-table is read with an index the caller has already chosen, so the DMA sizes go wrong and the screen is garbage. Sets have to be reached by playing further.

The mission-success and mission-failure screens carry face art of their own, outside the seven sets.

## Button geometry, and why the choice is declared

Button slots were read cell by cell off captured nametables, not guessed. Getting this wrong is invisible to a pixel check if the checker and the data share the same bug, so the rule is: **a button's rectangle must contain no blank cell.**

- The Galatea exits, the club's four and the 'Mech complex's four are one row of boxes: **columns 1-6, 9-14, 17-22, 25-30 of rows 21-26**. Columns 7, 15, 23 and 31 are the blank tile, so a slot is **six** cells wide. Asking for seven put a blank column on the right of every button — that was "Buy and Sell look one tile too wide".
- G.H.Q. has **six** buttons down a left column, three cells tall: rows 4-6, 8-10, 12-14, 16-18, 20-22, 24-26 of columns 1-6. Named OK!, Next contract, Previous contract, Negotiate, Info, Save.
- The 'Mech customise screen has six part icons in two columns of three: rows 17-19, 20-22, 23-25 of columns 3-8 and 9-14. Left to right, top to bottom: Next Mech, Heat Sinks, Weapons, Engine, Armor, Jump Jets.
- Slots are declared per screen. The number of names must equal the number of slots or the manifest build refuses.

**Which capture a button is taken from cannot be computed.** Measured on the 'Mech complex: a real "SELL" box uses 36 distinct tiles in its 36 cells, and a box of nothing-here static uses 36/36; a real spanner box uses 30/36. Tile counts, color counts and pixel counts all fail to separate artwork from noise. So the choice is declared in the manifest and was read from a sheet built to be looked at — one row per capture, one column per slot, each box cropped from the emulator's own screenshot. Regenerate that sheet and read it whenever a capture is added.

A button that can be **absent** from a save has its own `<button> (static)` entry, because the nothing-here box is artwork of its own: Battle before a contract is signed, Chat / Holovid / NewsNet when nothing is queued, Reload/Repair before a mission has been fought, Sell and Next Mech while you own one 'Mech. The static is a **two-frame flicker** — measured: one box changes 673 of its 2304 pixels between frames twenty apart, all of it nametable tile swaps — so each static entry carries two frames.

Names come from the game's own training manual and the game's own text, never from how the art was extracted. Rules the human insisted on, all of them enforced by test: one thing, one name; never a block count or an extraction artefact in a label; no PPU register names in a label; a picture tight to its own blocks; layers are separate choices; a slot that is only the nothing-queued static is labelled as such.

## Animation

A talking portrait does not redraw tiles: it swaps the tile **index** written into a few nametable cells, and every frame's tiles are in VRAM at the same time. So the manifest carries the cells of the region for each distinct picture the emulator was seen showing, and the editor lets you pick a frame and paint the tiles that frame uses — leaving the other frames' tiles alone, which the page's own test checks.

Frame 1 is always the settled picture. A further picture is kept only if it is not the settled one and is not a screen being drawn:

- **A fade is not an animation.** On two screens the portrait pixels change every few frames while VRAM and CGRAM are byte-identical and only master brightness moves (3 → 11). Comparing pictures finds "18 distinct pictures" where there is no graphic change at all. Comparing nametables is what decides whether it is animation.
- **A wipe-in is not a whole-portrait animation.** Every cell of the portrait sits on the blank tile for a few frames and is then fully drawn. Rejecting only pictures whose cells are all **tile 0** is not enough: one character's fake frame 2 was 132 copies of **tile 1**, the space glyph of the shared font block. Reject any picture whose cells use one and only one tile index — a face is never one repeated tile, whatever that tile's index is. But keep the whole-group requirement when classifying the *moving cell groups*: an open mouth legitimately uses the transparent tile.
- **Blinks need dense sampling.** A closed eye lasts a handful of frames in a hundred, so sampling every 10-30 frames loses it. Dense per-frame sampling over a window found 11 pictures for one character where a sparse sample had 3, and 8 where there were 4.
- **Region cells must be unioned across a scene's captured frames**, or an animated portrait's rectangle shrinks and its mouth then classifies as "not part of a face".
- Keep **every** distinct picture; do not cap at the number of positions a moving cell group reports. One character's eye and mouth cycle independently (4 × 4), so nine distinct pictures appear while each part reports only four.

Animated cell groups are classified by where they are, not by size: **face** (inside a named portrait, on a scene that has a named character), **button** (inside a declared menu slot — the flickering nothing-here boxes land here), **textbox** (a wide low block below the picture), **background** (covers most of the layer). A magic cell-count cap throws away legitimate whole-portrait animations and calls a menu button a face.

A composed picture must list **every block that supplies a tile any of its frames draws**. A portrait's second frame swaps in tiles from the second block of its chain; listing only the block that holds the face made those cells resolve to nothing and painted holes.

## One tile, several cells

A tile can be drawn in more than one cell — one portrait draws a single tile in 11 of them — and there is only one copy of that tile's bytes. Painting such a cell changes **every** cell that draws it. The grid caches a value per cell, so the canvas must re-read all the twins after every write, or the exported ROM disagrees with the picture the user thought they made. A mirrored cell legitimately reads a different pixel of the same tile, so compare stored coordinates, not screen coordinates.

An imported image that asks shared cells for different values cannot be honoured: the most common value wins and the conflict is reported, rather than the last pixel written silently winning.

## PNG import and export are two different things

- **Picture PNG** is truecolor, one color per pixel, taken from the palette that pixel's own cell uses. This is what "export the title screen" should mean: that screen is drawn from six blocks and five palettes, and the test asserts the export carries 39 distinct colors where a value map could only ever give 16.
- **Tile-value PNG** is 8-bit indexed where each pixel's index is that pixel's 4bpp tile value, with a 16-entry palette and a magenta `#FF00FF` sentinel for value 0 (the game's color for value 0 is identical to value 1, which would make the round trip ambiguous). That is the lossless round-trip format and it only means anything for a single-palette view; the button warns when it is not. Flattening a multi-palette background to 16 tile values is exactly the "garbled, one palette" result.
- **Import** decides which kind it was given: if nearly every pixel is one of the 16 entries of the current value palette, read it as a value map; otherwise match each pixel against the palette its own cell is drawn with, so a picture from this editor, a screenshot, or a scan can be brought back. Anything guessed is reported.

Round trip is provably lossless: feeding an unedited export back yields a block that decodes byte-identical to the original, and reading the values out of a patched ROM reproduces the supplied image with 0 differing pixels.

## Export verification

`buildROM` re-encodes, patches, then checks its own work. **Fatal** — a ROM failing these would be broken on a console and is not handed over:

- a re-encode that overflows the original budget;
- a patched block that does not decode back to exactly what was painted;
- a chain pointer that moved;
- a block whose payload changed that was never edited;
- a changed byte outside a block you edited (the seven header checksum bytes are expected).

Everything else is a warning and gets a **Download anyway** button with the failures written into the report. In particular, **a block you painted and then undid is not fatal**: it keeps an edit buffer holding the original bytes, and counting that as "changed without being edited" used to refuse a perfectly good ROM until the page was reloaded. The comparison must be one-directional.

## The manifest, as the editor sees it

- `scenes[]` — name, label, PPU mode (`bgmode`, `tm`, `ts`), brightness, per-layer `ntWord`/`chrWord`/`scroll`/`on`, and the captured nametable words per layer.
- `blocks[]` — ROM offset, `outLen`, `budget`, `loadedBy`, and `where[]`: one placement per (scene, layer) with `firstTile`, `tileCount`, the VRAM byte, palette bits, and optionally a `region` with `who` and `frames`.
- `palettes[scene]` — 256 CGRAM entries as captured.
- `assets[]` — the picker. `group`, `name`, `scene`, `layer`, `rect` (cell coordinates, or `null` for a block with no rectangle on a screen, which opens in the tile atlas), `block`, `blocks`, `kind` (`picture`, `full`, `layer`, `icon`, `font`), and `frames` for a thing that moves.
- `jobTable[]` — the seven portrait sets from the loader's own table.

Placement is found by matching a block's decoded bytes against a captured VRAM image, then **requiring the match to sit on a tile boundary of one of the layer's character bases**. Without that, blocks beginning with runs of identical bytes match in dozens of meaningless places — 40 false placements before the rule existed. Every recorded placement is re-verified against the captures by the test suite, so a bad one fails loudly instead of showing nonsense.

Coverage is limited to screens reachable without playing far. Scanning the ROM for anything that happens to decode is not a substitute: it finds 27,118 offsets that only look like blocks.

## Tests

The page runs a self-test on load, and `?autotest=1` adds a second suite that drives a full edit through the real pointer handlers. **Both must write into one report** — they used to overwrite each other, so with `?autotest=1` the manifest, animation and job-table checks ran and then vanished from the panel, which made the panel look wrong. Together 61 checks, covering: the codec round trip on every block and every block fitting its budget; the picker's shape (one list, grouped by screen, human names, no PPU layer names, no capture-named groups, one group per screen, no button rectangle containing a blank cell); both PNG formats and their colors; painting a shared tile updating every cell that draws it; the frame selector painting the frame you picked and leaving the others alone; undo; a drag that leaves the canvas and comes back; export; a block painted and then undone still exporting; and every recorded VRAM placement re-verified.

The autotest prints an FNV-1a 64 hash of the ROM it built. That hash must match, byte for byte, what an independent implementation produces for the same edit — that is how the browser codec and the reference codec are kept honest.

## Game behaviour worth knowing when driving the console

- A **holovid is paused** until you move onto the play icon and press it (Right, then Y). A paused holovid sits perfectly still, which is how two characters were once reported as having no animation at all. Dialogue screens animate on their own.
- The holovid player's icons are the VCR symbols: fast-forward, play, eject. Fast-forward steps through the queued holovids.
- The Galatea main menu has four exits: **Battle** (skull and crossbones, appears only once a contract is signed), **Club Zero-Zero**, **G.H.Q.**, **Mech Complex**. The club has **Cearle**, **Chat**, **Holovid**, **NewsNet**. The 'Mech complex has **Reload/Repair**, **Customize**, **Buy**, **Sell** — Sell only with more than one 'Mech. G.H.Q. has **OK!**, the contract arrows, **$$$** to negotiate (**UP**, **OK!**), **INFO**, and the bottom icon to **save**.
- Which holovids the club offers belongs to the **save**, not the ROM: the story stage is a word in WRAM which is SRAM file offset `+0x4A` in each 383-byte slot (bases `0x000`, `0x17F`, `0x2FE`). Stages 0-3 and 5-12 offer only Cearle, so the list depends on more of the save than that word. The first two bytes of a slot are not a checksum of its body.
- A save state's frame counter continues from where the state restored; a stop frame below it silently does nothing.
- Reaching a mission by writing the story stage into the save does **not** work: that route lands on the club's news bulletin, not a mission. The cockpit art that does exist comes from the practice-simulator screen.

## Open problems

1. SNES color math (and the priority bit) in the renderer — the selected-box tint and the 236-pixel static-box residue.
2. The cockpit's `BGMODE 0` + extended BG3 + 16x16 tiles, and therefore placing the terrain and enemy-'Mech atlases. The way in is a per-write record of who wrote what into VRAM during a mission screen's load, not whole-payload matching.
3. More blinking: every face was swept densely inside a window, but a blink outside that window is still missed.
4. 32 of 110 blocks have no recorded VRAM position; some are transferred in pieces, so whole-payload matching misses them and multi-anchor matching would recover most.
5. A save editor.
