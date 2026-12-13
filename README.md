# MechWarrior (USA) graphics editor

A browser editor for the background graphics of *MechWarrior* (SNES, 1993). It
decodes the ROM's compressed graphics blocks, lets you paint them, and gives you
back a patched ROM. Everything happens locally; there is no build step and no
dependency beyond Node for the optional server.

    node server.js          # -> http://localhost:8080/

Then press **Load ROM** and choose `MechWarrior (USA).sfc`.

It opens on every known block, the first one in the ROM, in the tile atlas. No
screen, character or palette is the default — the palette follows whichever block
you select, and where that is genuinely ambiguous it says so rather than picking
a favourite.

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
game's own training manual, not from how the art was extracted:

| Group | Things |
|---|---|
| Galatea main menu | Battle, Club Zero-Zero, G.H.Q., 'Mech Complex, frame and background |
| Club Zero-Zero | Cearle, Chat, Holovid, NewsNet, frame and background |
| Holovids and dialogue | Lana Mann, Cearle Jamist, Larman Sholest, Roden Wull, Yerg Gantor, Agent Vermin Minter, Meece Yerta, and each one's frame and background |
| 'Mech Complex | Reload/Repair, Customize, Buy, Sell, frame and background |
| Mission successful / Mission failed | Herras Ragen, frame and background |
| Title screen, Introduction | frame and background |

A thing may be drawn from several blocks; the editor composites the rectangle and
resolves every cell to the block that really supplies its tile, so a picture that
spans two blocks edits correctly and you never have to work out which block was
"the" one.

**Advanced** holds the old controls — Screen, View, Palette, Colours from, Empty
pixels — for when you want a whole layer or a raw block. They are not needed to
paint a portrait or a button.

Tools: pencil, fill, picker. **Right-click always picks**, whatever the current
tool. Undo and redo work per stroke, not per pixel, and drags are interpolated so
a fast stroke leaves no gaps — including when the pointer leaves the canvas and
comes back.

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
comes back.

## Export

**Verify & download** re-encodes, patches and then checks its own work before
offering the file. The report is printed in the page:

- a block's header states how long it is, and the next block begins immediately
  after it, so a re-encode that overflows the original space would make the game
  read the following block from the wrong offset. Export refuses in that case.
- the patched block is decoded again and must match what you painted byte for byte.
- every other known block must be unchanged, and every chain pointer intact.
- no changed byte may fall outside a block you edited.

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

103 blocks are listed: 99 because the game was observed loading them, across 14
captured screens — the attract sequence, the title menu, the story intro, the
practice cockpit, the base and three of its options, the bar and a conversation,
three characters' message screens, and the sound-option screen — and four more
because the loader's own job table says they exist (see *Other characters*).

Of those, 67 have a recorded position in VRAM — which is what makes *Layer as
drawn* possible for them — 8 are nametables rather than tile data, and 36 are
real but unplaced, so they open in the tile atlas with whatever palette you
choose.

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

The page runs a self-test on load and after every export, shown in the page. Append `?autotest=1` to also drive a full edit through the real pointer handlers, run an export, check that the palette source follows the selected block, check that other characters' portraits are found, and check that a talking portrait's frame selector paints the frame you picked and not the others — 33 checks. It prints an FNV-1a 64 hash of the ROM it built, which matches byte for byte what an independent implementation produces for the same edit.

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
