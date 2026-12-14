# SNES MechWarrior graphics editor

A small web app for editing the pictures in *MechWarrior* (Super Nintendo, 1993). Pick something, paint it, and download a rom file you can play. Everything happens in your browser.

![alt text](example.webp)

## Getting going

```
node server.js
```

then open <http://localhost:8080/> and press **Load ROM**, choosing your legally extracted copy of `MechWarrior (USA).sfc`. Any static file server works just as well; the editor never asks for anything outside this folder.

Your browser remembers the ROM, so the next visit opens straight into the editor.

## Painting

Tools are Pencil, Flood Fill and Color Picker. Right-click picks up the color under the cursor, whatever tool you're on. **Ctrl+Z** undoes and **Ctrl+Shift+Z** (or Ctrl+Y) redoes.

One thing to know: the game reuses tiles. If two parts of a picture are the same tile, painting one paints both.

**Frame** appears when the picture you're looking at was captured moving. Talking characters change their mouths and blink by swapping which tiles are drawn, so you can pick frame 2 and paint the mouth position that frame uses without touching the others.

Colors differ from screen to screen, so the same value isn't the same color everywhere. The palette follows the screen you're on, and when it's genuinely ambiguous the swatches go gray and say so rather than borrowing someone else's colors.

## Saving your work

**Export picture** gives you an ordinary image. Use this if you just want to look at something or send it to someone.

**Export tile values** gives you a special indexed image that can be brought straight back in with no loss. It's only meaningful for a picture drawn in one palette.

**Import PNG** works out which kind it's been given. A picture, a screenshot or a scan is matched to the nearest colors the game can actually draw, and anything that had to be guessed is reported rather than applied silently.

**Verify & download** re-encodes your edits, patches them into the ROM, and checks its own work before handing the file over: every block still fits the space it was given, every patched block decodes back to exactly what you painted, no other graphics moved, and nothing outside the blocks you touched changed apart from the header checksum, which is recomputed so the file describes itself. If something fails, the report says which and why. Anything that isn't a genuinely fatal problem offers a **Download anyway** button.

## What is editable

UI, backgrounds, and human NPC graphics are editable. In battle graphics are not.

