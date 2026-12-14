# MechWarrior (USA) graphics editor

A browser editor for the background graphics of *MechWarrior* (SNES, 1993). It
decodes the ROM's compressed graphics blocks, lets you paint them, and gives you
back a patched ROM. Everything happens locally; there is no build step and no
dependency beyond Node for the optional server.

    node server.js          # -> http://localhost:8080/

Then press **Load ROM** and choose `MechWarrior (USA).sfc`.

It opens on the first named thing in the first screen — the title screen — not on
a raw block, and if this browser has been here before it goes back to the thing you
were last editing. The palette follows whichever screen you land on, and where it
is genuinely ambiguous it says so rather than picking a favourite.

`server.js` serves this folder only and refuses any path that escapes it. Any
other static server works too — the editor never requests a file outside its own
folder, and it does not require the ROM to be served at all.

## Reading and writing the ROM

The ROM is read by your browser, never uploaded. It is kept in IndexedDB so the
next visit starts without picking it again; **Forget remembered ROM** clears that.
If storage is unavailable or slow you just pick the file again — every storage
call is time-bounded, so it can never stall startup.

Blocks are identified by their offset in the ROM, so the editor works with any
copy of the game, patched or not.

## Editing

**What to edit** is the only choice you need. It lists every named thing in the
game, grouped by the screen it appears on, and picking one lands you on the right
view, the right picture rectangle and the right palette. Names come from the
game's own training manual and from the game's own text in the ROM, not from how
the art was extracted:

| Group | Things |
|---|---|
| Title menu, Sound option, Attract animation, Introduction | full screen, background, text and icons |
| Galatea main menu | Battle, Club Zero-Zero, G.H.Q., Mech Complex, Battle (static), full screen, background, text and icons |
| Club Zero-Zero | Cearle, Chat, Holovid, NewsNet, Chat (static), Holovid (static), NewsNet (static), full screen, background, text and icons |
| G.H.Q. | OK!, Next contract, Previous contract, Negotiate, Info, Save, full screen, background, text and icons |
| Customize | Next Mech, Heat Sinks, Weapons, Engine, Armor, Jump Jets, Next Mech (static), full screen, background, text and icons |
| Mech Complex | Reload/Repair, Customize, Buy, Sell, Reload/Repair (static), Sell (static), full screen, background, text and icons |
| 'Mech status | full screen, background, text and icons |
| Holovids and dialogue | Lana Mann, Cearle Jamist, Larman Sholest, Roden Wull, Yerg Gantor, Agent Vermin Minter, Meece Yerta, and each one's full screen |
| Battle, Practice battle | full screen, background, text and icons |
| Mission successful / Mission failed | Herras Ragen, full screen, background, text and icons |
| Text (letters and numbers) | the font block every word in the game is built from |

A button that can be **absent** from a save - the club's Chat, Holovid and NewsNet
when nothing is queued, Reload/Repair before a mission has been fought, Sell and
Next Mech while you own one 'Mech, Battle before a contract is signed - has a
second entry named `<button> (static)`, because the nothing-here box is artwork of
its own and it flickers, so that entry carries frames too.

Which capture a button is taken from is declared in the manifest, not guessed: a
real "SELL" box and a box of noise both fill their 36 cells with 36 distinct
tiles, so no count tells them apart. `python3 etc/tools/button_audit.py` in the
parent project writes a sheet of every button from every capture, and that sheet is
what the choice was read from.

A thing may be drawn from several blocks; the editor composites the rectangle and
resolves every cell to the block that really supplies its tile, so a picture that
spans two blocks edits correctly and you never have to work out which block was
"the" one.

A **button is always its own choice** - four exits on the Galatea menu, four in
the club, six at G.H.Q., six in the 'Mech customise screen - and a button's
rectangle is exactly the cells that button draws, no blank cell beside it.

**Background** and **Text and icons** are the two layers on their own. Choosing
one shows only that layer: the menu words without the picture behind them, the
picture without the words on it. A whole screen or a button composites the stack.

A button that is only showing the "nothing here" static - the club's Chat and
Holovid boxes when nothing is queued, Next Mech when you own one 'Mech - is
labelled as such instead of being presented as artwork.

**Words are not artwork.** Every paragraph in the game is drawn out of one shared
font block, so the picker offers the font - all the letters and digits, in one
place - rather than a screenful of someone's dialogue. The font's tile index is
the character's ASCII code plus 39, and tile 1 is the space.

**Advanced** holds the old controls — Screen, View, Palette, Colours from, Empty
pixels — for when you want a whole layer or a raw block. They are not needed to
paint a portrait or a button.

Tools: pencil, fill, picker. **Right-click always picks**, whatever the current
tool. Undo and redo work per stroke, not per pixel, and drags are interpolated so
a fast stroke leaves no gaps — including when the pointer leaves the canvas and
comes back. **Ctrl+Z** undoes, **Ctrl+Shift+Z** (or Ctrl+Y) redoes.

### One tile, several cells

A tile can be drawn in more than one cell — Lana Mann's portrait draws one tile in
11 of them — and there is only one copy of that tile's bytes. Painting such a cell
changes **every** cell that draws it, and the canvas says so immediately rather
than letting the exported ROM disagree with what you thought you had made. An
imported image that asks those cells for different pixels cannot be honoured: the
most common value wins and the conflict is reported instead of the last pixel
written silently winning.

### Export PNG and Import PNG are two different things

* **Export picture** writes a truecolour image: one colour per pixel, taken from
  the palette that pixel's own cell uses. This is what you want if you just want
  to look at the title screen, which is drawn from six blocks and five palettes.
* **Export tile values** writes an 8-bit indexed image where each pixel's index is
  that pixel's 4bpp tile value, with a 16-entry palette and a magenta sentinel for
  value 0. That is the lossless round-trip format, and it only means anything when
  the view is drawn from one palette — the button warns when it is not. Flattening
  a multi-palette background to 16 tile values is exactly the "garbled, one
  palette" result.

**Import PNG** works out which kind it was given: if nearly every pixel is one of
the 16 entries of the current value palette it is read as a tile-value map,
otherwise each pixel is matched against the palette its own cell is drawn with, so
a picture exported from this editor, a screenshot, or a scan can be brought back.
Anything that has to be guessed is reported, not applied silently.

**Empty pixels** decides how a transparent pixel is shown where nothing lies
behind it: the screen's backdrop colour, which is what the console draws, or a
checkerboard if you would rather see the transparency while editing. Backdrop is
the default because tile value 0 means "show what is behind", not "be invisible" —
on the bar screen those pixels are black, and drawing them as holes was wrong.

**Frame** appears when the picture you are looking at was captured moving. A
talking portrait does not redraw tiles: it swaps the tile *index* written into a
few nametable cells, and every frame's tiles are in VRAM at the same time. The
manifest carries the cells of the region for each frame the emulator was seen
showing it, so you can pick frame 2 and paint the mouth position that frame uses.
Frame 1 is always the settled picture; a further frame is listed only if the game
came back to it. Screens being drawn and screens fading up are not offered as
frames: a wipe-in puts every cell of a portrait on the blank tile for a few
frames, which is how a black "frame 2" once appeared for a character who does not
move, and a brightness ramp changes the picture on screen while VRAM does not
change at all. Painting one frame changes only the tiles that frame uses — the
browser's own test checks that.

**Palette** picks which of the eight 16-colour palettes to display with, and
**Colours from** picks which screen's palette data to read them out of. Both
default sensibly: the palette follows the screen the selected block is actually
known to sit on, and where that is genuinely ambiguous the swatches go grey and
say why, rather than quietly borrowing some other screen's colours. Palettes
differ per screen, so this matters — the same tile value is not the same colour
everywhere.

Tools: pencil, fill, picker. **Right-click always picks**, whatever the current
tool. Undo and redo work per stroke, not per pixel, and drags are interpolated so
a fast stroke leaves no gaps — including when the pointer leaves the canvas and
comes back. **Ctrl+Z** undoes, **Ctrl+Shift+Z** (or Ctrl+Y) redoes.

### One tile, several cells

A tile can be drawn in more than one cell — Lana Mann's portrait draws one tile in
11 of them — and there is only one copy of that tile's bytes. Painting such a cell
changes **every** cell that draws it, and the canvas says so immediately rather
than letting the exported ROM disagree with what you thought you had made. An
imported image that asks those cells for different pixels cannot be honoured: the
most common value wins and the conflict is reported instead of the last pixel
written silently winning.


## Export

**Verify & download** re-encodes, patches and then checks its own work before
offering the file. The header checksum is recomputed last, so the file you get
describes itself — which matters to flash carts and copiers even though emulators
shrug. The report is printed in the page:

- a block's header states how long it is, and the next block begins immediately
  after it, so a re-encode that overflows the original space would make the game
  read the following block from the wrong offset. Export refuses in that case.
- the patched block is decoded again and must match what you painted byte for byte.
- every other known block must be unchanged, and every chain pointer intact.
- no changed byte may fall outside a block you edited.

Those four are **fatal** — a ROM that fails them would be broken on a console, and
it is not handed over. A block you painted and then undid is *not* one of them: it
keeps an edit buffer holding the original bytes, and counting that as "changed
without being edited" used to refuse a perfectly good ROM until the page was
reloaded. Anything short of fatal gets a **Download anyway** button, with what
failed written into the report so you can see why before overriding it.

## The format

Each fact was read back from the running game rather than assumed.

**Blocks.** Header of three 16-bit words: decompressed length, compressed length
minus 4, bitstream start minus 4. Literals begin at offset 6 and the bitstream
begins at its own offset — two independent cursors, they do not share a position.
A `0` flag introduces a literal run with a gamma-coded count; a `1` flag
introduces a back-reference whose position field is `bit_length(output offset)`
bits wide and holds an absolute output position.

**Tiles.** 4bpp, 8x8, 32 bytes. For row *y*: byte `2y` is plane 0, `2y+1` plane 1,
`16+2y` plane 2, `17+2y` plane 3. Bit 7 of each byte is the leftmost pixel.

**Colour.** CGRAM index = `(nametable palette bits x 16) + tile value`; tile value
0 is transparent. 5-bit colour expands as `(v<<3)|(v>>2)`, which is not the same
as `round(v*255/31)`. Screens can be captured mid fade-in, in which case master
brightness scales every channel by `(b+1)/16` truncated — measured from a screen
at brightness 14 where all nine observed channel values fit that rule and none of
the `b/15` round/ceil/floor variants did.

**VRAM addressing.** `byte = 2 x chr-base-in-words + 32 x tile`.

**Flips.** Documentation commonly says nametable bit 13 is horizontal flip and
bit 14 vertical. That is wrong here, and applying it wrecks the render — 9,340
wrong pixels on one screen. Measured against the emulator: **bit 14 is the
horizontal flip**, and no vertical flip is in use. Bit 13 is set on most cells and
does nothing. With that rule the editor reproduces the emulator to within 0–16
wrong pixels per screen.

The tile layout and colour rule were pinned by experiment: a block was filled
with a self-identifying byte pattern, the game drew it, and the resulting pixels
were grouped by predicted value. A correct model makes every group exactly one
colour — it did, for all 7744 pixels of the layer the portrait uses.

## Which blocks are known

110 blocks are listed: 99 because the game was observed loading them, across 29
captured screens — the attract sequence, the title menu and its sound option, the
story intro, the practice cockpit, the Galatea menu plain and with a contract
signed, the 'Mech complex with Sell / with Reload/Repair / with Buy and Sell, the
customise screen with one 'Mech and with more than one, the club plain, with Chat
selected and with Holovid selected, G.H.Q. contracts, seven characters' holovids
and dialogues, and the mission-outcome screens — and more because the loader's own
job table says they exist (see *Other characters*).

Of those, 78 have a recorded position in VRAM — which is what makes *Layer as
drawn* possible for them — and 32 are real but unplaced, so they open in the tile
atlas with whatever palette you choose. Most of the unplaced ones are the cockpit's
terrain and enemy-'Mech atlases: that screen runs `BGMODE 0` with extended BG3 and
16x16 tiles, which the placement matcher does not know.

Placement is found by matching a block's decoded bytes against a captured VRAM
image, then requiring the match to sit on a tile boundary of one of the layer's
character bases. That last condition matters: without it, blocks that begin with
runs of identical bytes match in dozens of meaningless places. The test suite
re-verifies every recorded placement against the captures, so a bad one fails
loudly instead of showing you nonsense.

Coverage is still limited to screens reachable without playing far. The actual
combat, the mercenary and equipment screens, and most of the story are not
listed. Scanning the ROM for anything that happens to decode is not a substitute
— it finds thousands of byte sequences that only look like blocks.

**The cast.** Seven holovid art sets are listed in the game's own job table, and all
seven have been seen on screen and named: Larman Sholest, Meece Yerta, Roden Wull,
Lana Mann, Yerg Gantor, Agent Vermin Minter and Cearle Jamist. Each is a block you
can pick in the list, with a composed portrait region you can paint. Muscles McGraw,
Duff Skully, Zach Slasher and Wolf Glupper have no portrait art in the game — they
exist only in the text.

A holovid is **paused** until you press Right and then Y on it; a paused holovid
sits perfectly still, which is how two characters were once reported as having no
animation at all. The mission-success and mission-failure screens carry face art of
their own, outside the seven sets, and are captured as the screens *Mission
successful* and *Mission failed*.

Which holovids the club offers belongs to the save, not the ROM: the story stage is
the word at `$7E:D990`, which is SRAM file offset `+0x4A` in each 383-byte slot, and
`etc/tools/msg_sweep.py` in the parent project writes it and reports which art set
each box then loads.

`manifest.json` is generated data, produced by driving the game in an emulator
and reading back what it loaded and drew. That tooling is not part of this
folder, so treat the manifest as read-only.

## Tests

The page runs a self-test on load, and `?autotest=1` adds a second suite that
drives a full edit through the real pointer handlers. Both write into **one**
report — they used to overwrite each other, so with `?autotest=1` the manifest,
animation and job-table checks ran and then vanished from the panel. Together:
61 checks. They cover the codec round trip on every block and every block fitting
its budget, the picker's shape (one list, grouped by screen, human names, buttons
findable by name), the two PNG formats and their colours, painting a shared tile
updating every cell that draws it, the frame selector painting the frame you picked
and leaving the others alone, undo, a drag that leaves the canvas and comes back,
export, a block painted and then undone still exporting, and every recorded VRAM
placement re-verified against the captures. It prints an FNV-1a 64 hash of the ROM
it built, which matches byte for byte what an independent implementation produces
for the same edit.

## Files

| file | |
|---|---|
| `index.html` | page |
| `app.js` | views, tools, undo, export |
| `mwgfx.js` | codec and PPU model; also loads in Node |
| `manifest.json` | block table, palettes, nametables (generated) |
| `server.js` | optional static server, scoped to this folder |
| `editor.css` | styling |

## Limits

Background layers only: sprites and the palette-loading path are not editable
here. The block table is specific to *MechWarrior (USA)*; the codec itself is not.

Two measured gaps in the render, both visible as a small residue where the editor
and the emulator disagree:

* **Colour math and the nametable priority bit are not modelled.** The menu
  screens run with `CGADSUB = 3`, colour math enabled on BG1 and BG2. The
  currently-selected menu box comes out about seven units (5-bit) bluer on the
  console than a plain BG-over-BG composite gives, and the model ignores nametable
  bit 15 (priority). Measured on the Galatea menu: 2632 of 57344 pixels. It is
  not sprites - luna's own `obj.png`, `bg3.png` and `bg4.png` for that frame have
  zero non-transparent pixels. Check with
  `python3 etc/tools/verify_assets.py` and `python3 etc/tools/sprite_blame.py base`.
* **The cockpit is a different PPU mode.** The practice screen is `BGMODE 0` with
  `TM = 19` (extended BG3) and `TS = 145` (16x16 tiles on BG1, BG3 and BG4), while
  every menu, holovid and conversation screen is `BGMODE 9` with 8x8 4bpp tiles.
  The renderer and the block-placement matcher only know the 8x8 case, which is
  why the terrain blocks read as unplaced and the cockpit renders badly.
