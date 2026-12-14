/// app.js - MechWarrior (USA) graphics editor.

var APP = (function ()
{
    "use strict";

    var man = null, rom = null, romName = "", romSource = "";
    var byFile = {};
    var blocks = [];

    var scope = "all";
    var view = "atlas";
    var tool = "pencil";
    var zoom = 4;
    var palSel = 1;
    var palBits = 0;
    var screenChoice = "auto";
    var transpMode = "backdrop";
    var curBlock = null;
    var curAsset = null;
    var frameIdx = 0;

    var edits = {};
    var decodedCache = {};
    var nts = {};

    var grid = null, imgW = 0, imgH = 0;
    var canvas = null;
    var dragging = false, lastPaint = null, strokeSnaps = null, strokeLinked = 0;
    var stLines = [], stPass = 0, stFail = 0;   // one report buffer, both suites

    function $(id) { return document.getElementById(id); }
    function hex(n, w)
    {
        var s = (n >>> 0).toString(16);
        while (w && s.length < w) { s = "0" + s; }
        return s;
    }
    function setStatus(t) { $("status").textContent = t || ""; }

    /// ---------------------------------------------------------------------
    /// ROM acquisition: a file next to the editor, then a remembered upload,
    /// then ask. Storage is time-bounded so it can never stall booting.
    /// ---------------------------------------------------------------------
    function withTimeout(promise, ms, fallback)
    {
        return new Promise(function (res) {
            var done = false;
            setTimeout(function () { if (!done) { done = true; res(fallback); } }, ms);
            promise.then(function (v) { if (!done) { done = true; res(v); } },
                         function () { if (!done) { done = true; res(fallback); } });
        });
    }

    function tryFetchRom()
    {
        var url = encodeURIComponent(man.rom);
        return fetch(url).then(function (r) {
            if (!r.ok) { return null; }
            return r.arrayBuffer().then(function (buf) {
                if (buf.byteLength !== man.romSize) { return null; }
                return { bytes: new Uint8Array(buf), name: man.rom, source: "folder" };
            });
        }).catch(function () { return null; });
    }

    var IDB_NAME = "mwgfx-editor", IDB_MS = 2500;

    function idbOpen()
    {
        return new Promise(function (res, rej) {
            if (typeof indexedDB === "undefined") { return rej(new Error("no indexedDB")); }
            var rq = indexedDB.open(IDB_NAME, 1);
            rq.onupgradeneeded = function () {
                if (!rq.result.objectStoreNames.contains("roms")) { rq.result.createObjectStore("roms"); }
            };
            rq.onsuccess = function () { res(rq.result); };
            rq.onerror = function () { rej(rq.error); };
            rq.onblocked = function () { rej(new Error("blocked")); };
        });
    }

    function idbCall(fn)
    {
        return withTimeout(idbOpen().then(fn).catch(function () { return null; }), IDB_MS, null);
    }

    function idbAvailable()
    {
        return idbCall(function (db) {
            return new Promise(function (res) {
                var rq = db.transaction("roms", "readonly").objectStore("roms").count();
                rq.onsuccess = function () { res(true); };
                rq.onerror = function () { res(false); };
            });
        }).then(function (v) { return v === true; });
    }

    function idbSave(name, bytes)
    {
        return idbCall(function (db) {
            return new Promise(function (res) {
                var tx = db.transaction("roms", "readwrite");
                tx.objectStore("roms").put(bytes, name);
                tx.oncomplete = function () { res(true); };
                tx.onerror = tx.onabort = function () { res(false); };
            });
        });
    }

    function idbLoad(name)
    {
        return idbCall(function (db) {
            return new Promise(function (res) {
                var rq = db.transaction("roms", "readonly").objectStore("roms").get(name);
                rq.onsuccess = function () {
                    res(rq.result ? { bytes: rq.result, name: name, source: "remembered" } : null);
                };
                rq.onerror = function () { res(null); };
            });
        });
    }

    function idbForget()
    {
        return idbCall(function (db) {
            return new Promise(function (res) {
                var tx = db.transaction("roms", "readwrite");
                tx.objectStore("roms").delete(man.rom);
                tx.oncomplete = function () { res(true); };
                tx.onerror = tx.onabort = function () { res(false); };
            });
        });
    }

    function adoptROM(bytes, name, source)
    {
        rom = bytes;
        romName = name;
        romSource = source;
        decodedCache = {};
        edits = {};
        $("romname").textContent = name;
        $("export").disabled = false;
        renderThingSelect();
        // Open where the game opens - the first thing in the first screen, in the
        // order the picker shows them. It used to hunt for a portrait by name, and
        // since the list is sorted by screen and then by name the portrait it found
        // was always the alphabetically first one, so every reload landed on Agent
        // Vermin Minter. If this browser has been here before, go back to the thing
        // it was last editing.
        var first = 0, saved = "";
        try { saved = window.localStorage.getItem("mwgfx.thing") || ""; } catch (e) {}
        if (saved) {
            for (var s = 0; s < assetList().length; ++s) {
                if (assetList()[s].group + "\u0000" + assetList()[s].name === saved) {
                    first = s; break;
                }
            }
        }
        selectAsset(first);
        renderBlockList();
        syncBlockControls();
        rebuild();
        selfTest();
    }

    function onRomFile(ev)
    {
        var f = ev.target.files[0];
        if (!f) { return; }
        var fr = new FileReader();
        fr.onload = function () {
            var bytes = new Uint8Array(fr.result);
            adoptROM(bytes, f.name, "upload");
            idbSave(man.rom, bytes);
        };
        fr.readAsArrayBuffer(f);
    }

    /// ---------------------------------------------------------------------
    /// payload access
    /// ---------------------------------------------------------------------
    function originalPayload(file)
    {
        if (!decodedCache[file]) { decodedCache[file] = MW.decodeBlock(rom, file).payload; }
        return decodedCache[file];
    }

    function payloadOf(file)
    {
        if (!edits[file]) {
            edits[file] = { payload: originalPayload(file).slice(), undo: [], redo: [] };
        }
        return edits[file];
    }

    function sceneOf(name)
    {
        for (var i = 0; i < man.scenes.length; ++i) {
            if (man.scenes[i].name === name) { return man.scenes[i]; }
        }
        return man.scenes[0];
    }

    function nametable(sceneName, layer)
    {
        var k = sceneName + ":" + layer;
        if (!nts[k]) {
            var sc = sceneOf(sceneName);
            for (var i = 0; i < sc.nametables.length; ++i) {
                if (sc.nametables[i].layer === layer) { nts[k] = MW.nametableWords(sc.nametables[i].words); }
            }
        }
        return nts[k];
    }

    function scopedBlocks()
    {
        if (scope === "all") { return blocks; }
        return blocks.filter(function (b) {
            return (b.where || []).some(function (x) { return x.scene === scope; });
        });
    }

    function whereIn(b, sceneName)
    {
        var list = b.where || [];
        for (var i = 0; i < list.length; ++i) {
            if (list[i].scene === sceneName) { return list[i]; }
        }
        return null;
    }

    /// how many 8x8 tiles a block holds, and what index the first one has
    function tileInfo(b, sceneName)
    {
        var w = (sceneName && whereIn(b, sceneName)) || (b.where && b.where[0]);
        if (w && w.firstTile != null) {
            return { first: w.firstTile, count: w.tileCount, layer: w.layer, palbits: w.palbits };
        }
        return { first: 0, count: Math.floor(b.outLen / 32), layer: null, palbits: null };
    }

    function blockForTile(sceneName, layer, tile, only)
    {
        for (var i = 0; i < blocks.length; ++i) {
            if (only && only.indexOf(blocks[i].file) < 0) { continue; }
            var w = whereIn(blocks[i], sceneName);
            if (w && w.layer === layer && w.firstTile != null &&
                tile >= w.firstTile && tile < w.firstTile + w.tileCount) {
                return { block: blocks[i], where: w };
            }
        }
        return null;
    }

    function tileBytes(sceneName, layer, tile)
    {
        var hit = blockForTile(sceneName, layer, tile);
        if (!hit) { return null; }
        var pay = edits[hit.block.file] ? edits[hit.block.file].payload : originalPayload(hit.block.file);
        var off = (tile - hit.where.firstTile) * 32;
        return pay.subarray(off, off + 32);
    }

    /// ---------------------------------------------------------------------
    /// palette
    /// ---------------------------------------------------------------------
    /// Which screen's palette to display with. Palettes are captured per screen,
    /// so the source follows the block being edited rather than a fixed screen:
    /// the screen this block sits on in the current scope, else the only screen
    /// it is known to sit on, else the only screen that loaded it. If none of
    /// those is unambiguous there is no evidence, and we say so instead of
    /// quietly borrowing some other screen's colours.
    function paletteScene()
    {
        if (screenChoice !== "auto") { return screenChoice; }
        var b = curBlock != null ? byFile[curBlock] : null;
        if (!b) { return null; }
        if (scope !== "all" && whereIn(b, scope)) { return scope; }
        var places = b.where || [];
        if (places.length === 1) { return places[0].scene; }
        var loaded = b.loadedBy || [];
        if (loaded.length === 1) { return loaded[0]; }
        return null;
    }

    function paletteOf(palbits, scene)
    {
        var cg = man.palettes[scene];
        if (!cg) { return null; }
        // screens can be mid fade-in; showing the master brightness they were
        // captured at keeps the picture faithful to what the console drew
        var sc = sceneOf(scene);
        var b = sc && sc.brightness != null ? sc.brightness : 15;
        var out = [];
        for (var v = 0; v < 16; ++v) {
            var c = MW.cgramRGB(cg[MW.cgramIndex(palbits, v)]);
            out.push(b === 15 ? c : [Math.round(c[0] * b / 15),
                                     Math.round(c[1] * b / 15),
                                     Math.round(c[2] * b / 15)]);
        }
        return out;
    }
    function css(c) { return "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")"; }

    /// ---------------------------------------------------------------------
    /// views
    /// ---------------------------------------------------------------------
    /// Cell -> tile pixel mapping. Measured against the emulator: nametable
    /// bit 14 is the horizontal flip and there is no vertical flip in use.
    /// bit 13 is set on most cells and has no visible effect.
    /// Cells store the coordinates INSIDE the stored tile (sx, sy) so painting
    /// a mirrored cell writes the mirrored pixel.
    function cellInfo(px, py, sceneName, layer)
    {
        var sc = sceneOf(sceneName);
        var L = sc.layers[layer - 1];
        var nt = nametable(sceneName, layer);
        if (!L || !L.scroll || !nt) { return { tile: 0, palbits: 0, flipH: 0 }; }
        var mx = (px + L.scroll[0]) & 0xFF, my = (py + L.scroll[1]) & 0xFF;
        var w = nt[((my >> 3) * 32) + (mx >> 3)];
        return { tile: MW.ntTile(w), palbits: MW.ntPal(w), flipH: MW.ntFlipH(w),
                 mx: mx, my: my };
    }

    /// Build one grid cell. Coordinates stored inside the tile take the
    /// horizontal flip into account, so painting a mirrored cell writes the
    /// mirrored pixel rather than the visually opposite one.
    function cellFromWord(word, pay, first, px, py)
    {
        var tile = MW.ntTile(word), pb = MW.ntPal(word), fh = MW.ntFlipH(word);
        var off = (tile - first) * 32;
        var rows = MW.decodeTile(pay.subarray(off, off + 32), 0);
        var sx = fh ? 7 - (px & 7) : (px & 7);
        return { tile: tile, inBlock: tile - first, palbits: pb, flipH: fh,
                 sx: sx, sy: py & 7, value: rows[py & 7][sx] };
    }

    /// a layer view needs a captured nametable for that layer, which only
    /// exists while the layer is actually switched on
    function layerViewable(b)
    {
        var sc = layerSceneFor(b);
        var w = sc && whereIn(b, sc);
        if (!w || w.firstTile == null || !w.onScreen) { return null; }
        if (!nametable(sc, w.layer)) { return null; }
        return { scene: sc, where: w };
    }

    function buildAtlasGrid(b)
    {
        var ti = tileInfo(b, scope === "all" ? null : scope);
        var n = ti.count, per = Math.max(1, Math.ceil(Math.sqrt(n)));
        while (per * per < n) { per += 1; }
        imgW = per * 8; imgH = per * 8;
        var pay = edits[b.file] ? edits[b.file].payload : originalPayload(b.file);
        grid = [];
        for (var y = 0; y < imgH; ++y) {
            var row = [];
            for (var x = 0; x < imgW; ++x) {
                var k = (y >> 3) * per + (x >> 3);
                if (k >= n) { row.push({ file: null, value: 0, palbits: palBits }); continue; }
                var rows = MW.decodeTile(pay.subarray(k * 32, k * 32 + 32), 0);
                var sxp = (x & 7);
                row.push({ file: b.file, tile: ti.first + k, inBlock: k,
                           palbits: palBits, flipH: 0, sx: sxp, sy: y & 7,
                           value: rows[y & 7][sxp] });
            }
            grid.push(row);
        }
    }

    function layerSceneFor(b)
    {
        if (scope !== "all" && whereIn(b, scope)) { return scope; }
        if (b.where && b.where.length) { return b.where[0].scene; }
        return null;
    }

    function buildLayerGrid(b)
    {
        var lv = layerViewable(b);
        if (!lv) { buildAtlasGrid(b); return; }
        var sceneName = lv.scene, layer = lv.where.layer;
        var sc = sceneOf(sceneName), L = sc.layers[layer - 1];
        var nt = nametable(sceneName, layer);
        // draw the whole screen: every switched-on layer, bottom layer first, so
        // a transparent pixel in the upper layer reveals the one underneath
        // (which is what makes those pixels black rather than see-through)
        var stack = [];
        for (var i = sc.layers.length - 1; i >= 0; --i) {
            if (sc.layers[i].on && nametable(sceneName, sc.layers[i].layer)) {
                stack.push(sc.layers[i]);
            }
        }
        imgW = 256; imgH = 224;
        grid = [];
        for (var y = 0; y < imgH; ++y) {
            var row = [];
            for (var x = 0; x < imgW; ++x) {
                var chosen = { file: null, value: 0, palbits: 0, flipH: 0, tile: 0 };
                for (var s = 0; s < stack.length; ++s) {
                    var ly = stack[s];
                    var lnt = nametable(sceneName, ly.layer);
                    var mx = (x + ly.scroll[0]) & 0xFF, my = (y + ly.scroll[1]) & 0xFF;
                    var word = lnt[((my >> 3) * 32) + (mx >> 3)];
                    var hit = blockForTile(sceneName, ly.layer, MW.ntTile(word));
                    if (!hit) { continue; }
                    var pay = edits[hit.block.file] ? edits[hit.block.file].payload
                                                    : originalPayload(hit.block.file);
                    var cell = cellFromWord(word, pay, hit.where.firstTile, mx, my);
                    cell.file = hit.block.file;
                    if (cell.value !== 0) { chosen = cell; break; }
                    if (!chosen.file) { chosen = cell; }
                }
                row.push(chosen);
            }
            grid.push(row);
        }
    }

    /// a composed region: a rectangle where this block's tiles form one picture
    /// (portraits are just the most obvious example)
    function regionFor(b)
    {
        var list = (b.where || []).filter(function (w) { return w.region; });
        if (!list.length) { return null; }
        if (scope !== "all") {
            for (var i = 0; i < list.length; ++i) {
                if (list[i].scene === scope) { return list[i]; }
            }
        }
        // prefer the largest region, which is usually the intended picture
        list.sort(function (a, w) { return (w.region.w * w.region.h) - (a.region.w * a.region.h); });
        return list[0];
    }

    /// A portrait that talks does it by swapping the tile index in a few cells:
    /// every frame's tiles are already in VRAM at the same time, only the cells
    /// change. The manifest carries the region's nametable words for each frame
    /// the emulator was observed showing it, so the editor can show - and paint -
    /// a chosen frame instead of whichever one happened to be on screen when the
    /// scene was captured.
    function regionFrames(w)
    {
        return (w && w.region && w.region.frames) ? w.region.frames : null;
    }

    function frameCount(w)
    {
        var fr = regionFrames(w);
        return fr ? fr.length : 0;
    }

    function renderFrameSelect()
    {
        var wrap = $("framewrap"), sel = $("frame");
        if (!wrap || !sel) { return 0; }
        var b = curBlock != null ? byFile[curBlock] : null;
        var n = 0;
        if (view === "region") {
            n = curAsset ? (assetFrames(curAsset) || []).length
                         : (b ? frameCount(regionFor(b)) : 0);
        }
        if (!n) { wrap.hidden = true; sel.innerHTML = ""; return 0; }
        if (frameIdx >= n) { frameIdx = 0; }
        wrap.hidden = false;
        if (sel.options.length !== n) {
            sel.innerHTML = "";
            for (var i = 0; i < n; ++i) {
                var o = document.createElement("option");
                o.value = i;
                o.textContent = (i + 1) + " of " + n;
                sel.appendChild(o);
            }
        }
        sel.value = frameIdx;
        return n;
    }

    function buildRegionGrid(b)
    {
        var w = regionFor(b);
        if (!w) { buildAtlasGrid(b); return; }
        var P = w.region, nt = nametable(w.scene, w.layer);
        var fr = regionFrames(w);
        var use = (fr && frameIdx >= 0 && frameIdx < fr.length) ? fr[frameIdx] : null;
        var cols = P.c1 - P.c0 + 1;
        imgW = P.w; imgH = P.h;
        var pay = edits[b.file] ? edits[b.file].payload : originalPayload(b.file);
        grid = [];
        for (var y = 0; y < imgH; ++y) {
            var row = [];
            for (var x = 0; x < imgW; ++x) {
                var gy = y >> 3, gx = x >> 3;
                var r = P.r0 + gy, c = P.c0 + gx;
                var word = use ? use.cells[gy * cols + gx] : nt[(r * 32 + c)];
                // a frame can put a cell on a tile this block does not supply -
                // portraits are usually one block, but an animation frame may
                // reach into the shared tile set. Follow the tile, do not guess.
                var tile = MW.ntTile(word), pay2 = pay, first2 = w.firstTile, file2 = b.file;
                if (tile < w.firstTile || tile >= w.firstTile + w.tileCount) {
                    var hit = blockForTile(w.scene, w.layer, tile);
                    if (hit) {
                        pay2 = edits[hit.block.file] ? edits[hit.block.file].payload
                                                     : originalPayload(hit.block.file);
                        first2 = hit.where.firstTile;
                        file2 = hit.block.file;
                    }
                }
                var cell = cellFromWord(word, pay2, first2, x, y);
                cell.file = file2;
                cell.anim = animAt(P, r, c);
                row.push(cell);
            }
            grid.push(row);
        }
    }

    /// is this nametable cell one the game swaps tiles in while the character
    /// talks? (0 = static, otherwise the number of cells in the animated group)
    function animAt(P, r, c)
    {
        var parts = P.anim || [];
        for (var i = 0; i < parts.length; ++i) {
            var a = parts[i];
            if (a.r0 <= r && r <= a.r1 && a.c0 <= c && c <= a.c1) { return a.cells; }
        }
        return 0;
    }

    /// ---------------------------------------------------------------------
    /// The one list the user actually needs: every named thing in the game,
    /// grouped by the screen it appears on. Names come from the game's own
    /// manual, not from how the art was extracted. Choosing an entry picks the
    /// screen, the block or blocks behind it, the right view and the picture
    /// rectangle - no hunting through three dropdowns to guess what is right.
    /// ---------------------------------------------------------------------
    function assetList()
    {
        return (man && man.assets) ? man.assets : [];
    }

    function renderThingSelect()
    {
        var sel = $("thing");
        if (!sel) { return; }
        var keep = sel.value;
        sel.innerHTML = "";
        var groups = {};
        assetList().forEach(function (a, i) {
            if (!groups[a.group]) {
                var og = document.createElement("optgroup");
                og.label = a.group;
                sel.appendChild(og);
                groups[a.group] = og;
            }
            var o = document.createElement("option");
            o.value = i;
            o.textContent = a.name;
            groups[a.group].appendChild(o);
        });
        if (keep && keep < assetList().length) { sel.value = keep; }
    }

    /// the captured animation frames for the picture this asset covers, if any
    function assetFrames(a)
    {
        if (!a || !a.rect) { return null; }   // a font block has no rectangle
        // a menu box carries its frames on the entry itself: the "nothing here"
        // static is animated, and a face's frames live on the block it came from
        if (a.frames && a.frames.length > 1) { return a.frames; }
        for (var i = 0; i < a.blocks.length; ++i) {
            var b = byFile[a.blocks[i]];
            if (!b) { continue; }
            var wl = whereIn(b, a.scene);
            if (wl && wl.region && wl.region.frames &&
                wl.region.frames[0] && wl.region.frames[0].cells) {
                var r = wl.region;
                if (r.r0 === a.rect.r0 && r.c0 === a.rect.c0) { return wl.region.frames; }
            }
        }
        return null;
    }

    function selectAsset(i)
    {
        var a = assetList()[i];
        if (!a) { return; }
        curAsset = a;
        var sel = $("thing");
        if (sel) { sel.value = i; }
        scope = a.scene;
        curBlock = a.block;
        frameIdx = 0;
        var frames = assetFrames(a);
        view = frames || a.rect ? "region" : "atlas";
        var wl = whereIn(byFile[a.block] || {}, a.scene);
        if (wl && wl.palbits != null) { palBits = wl.palbits; }
        renderScopeSelect();
        renderPalSelect();
        renderPalette();
        renderBlockList();
        syncBlockControls();
        rebuild();
        setStatus(a.group + " \u2014 " + a.name);
    }

    /// paint the rectangle of the current asset: every cell is resolved to the
    /// block that really supplies its tile, so a picture spanning two blocks
    /// edits correctly
    function buildAssetGrid(a)
    {
        var sc = sceneOf(a.scene);
        var fr = assetFrames(a);
        var use = (fr && frameIdx >= 0 && frameIdx < fr.length) ? fr[frameIdx] : null;
        var r = a.rect;
        var cols = r.c1 - r.c0 + 1;
        imgW = cols * 8; imgH = (r.r1 - r.r0 + 1) * 8;

        // A whole screen, or a menu icon, is not one layer: the box is drawn on
        // BG2 and the glyph inside it on BG1, so compositing one layer gives an
        // empty frame or a black rectangle. Paint the stack the way the console
        // does, topmost non-transparent pixel wins.
        //
        // A single-layer choice ("Background", "Text and icons") must stay a
        // single layer. Compositing the stack for those made every entry of a
        // screen identical to its "Full screen" - the menu words welded back onto
        // the picture behind them, which is exactly what separating the layers
        // was for.
        var stack = [];
        if (a.kind === "full" || a.kind === "icon") {
            for (var i = sc.layers.length - 1; i >= 0; --i) {
                var Ly = sc.layers[i];
                if (Ly.on && nametable(a.scene, Ly.layer)) { stack.push(Ly); }
            }
            if (!stack.length) { stack.push({ layer: a.layer, scroll: [0, 0] }); }
        } else {
            for (var j = 0; j < sc.layers.length; ++j) {
                if (sc.layers[j].layer === a.layer) { stack.push(sc.layers[j]); }
            }
        }

        grid = [];
        for (var y = 0; y < imgH; ++y) {
            var row = [];
            for (var x = 0; x < imgW; ++x) {
                var gy = y >> 3, gx = x >> 3;
                var chosen = null;
                for (var s = 0; s < stack.length; ++s) {
                    var L2 = stack[s];
                    var word;
                    var fcells = null;
                    if (use) {
                        // a menu box is a stack: its frame is one layer and the
                        // animated static behind it another, so a frame carries
                        // cells for every layer, not just the one the entry is
                        // filed under
                        if (use.byLayer && use.byLayer[L2.layer]) { fcells = use.byLayer[L2.layer]; }
                        else if (L2.layer === a.layer) { fcells = use.cells; }
                    }
                    if (fcells) {
                        word = fcells[gy * cols + gx];
                    } else {
                        // absolute screen pixel first, then that layer's scroll:
                        // a rectangle that does not start at 0,0 must not be
                        // measured from its own corner, or every cell comes from
                        // the wrong place and an icon shows a piece of a cloud
                        var ax = (r.c0 * 8) + x + (L2.scroll ? L2.scroll[0] : 0);
                        var ay = (r.r0 * 8) + y + (L2.scroll ? L2.scroll[1] : 0);
                        var mx = (ax & 0xFF) >> 3, my = (ay & 0xFF) >> 3;
                        var ntl = nametable(a.scene, L2.layer);
                        if (!ntl) { continue; }
                        word = ntl[my * 32 + mx];
                    }
                    var hit = blockForTile(a.scene, L2.layer, MW.ntTile(word),
                                           a.kind === "picture" ? a.blocks : null);
                    var cell;
                    if (hit) {
                        var pay = edits[hit.block.file] ? edits[hit.block.file].payload
                                                        : originalPayload(hit.block.file);
                        cell = cellFromWord(word, pay, hit.where.firstTile, x, y);
                        cell.file = hit.block.file;
                    } else {
                        cell = { file: null, tile: MW.ntTile(word), value: 0,
                                 palbits: MW.ntPal(word), flipH: MW.ntFlipH(word),
                                 sx: x & 7, sy: y & 7 };
                    }
                    if (!chosen) { chosen = cell; }
                    if (cell.value !== 0) { chosen = cell; break; }
                }
                chosen.anim = (a.layer && curAsset) ? 0 : 0;
                row.push(chosen);
            }
            grid.push(row);
        }
    }

    function viewAllowed(v)
    {
        if (curAsset) { return v === "region" || v === "atlas" || v === "layer"; }
        var b = curBlock != null ? byFile[curBlock] : null;
        if (!b) { return false; }
        if (v === "atlas") { return true; }
        if (v === "layer") { return !!layerViewable(b); }
        if (v === "region") { return !!regionFor(b); }
        return false;
    }

    function rebuild()
    {
        if (!rom) { drawPlaceholder("No ROM loaded"); return; }
        if (curAsset) {
            if (view === "region") { buildAssetGrid(curAsset); }
            else if (view === "layer") { buildLayerGrid(byFile[curAsset.block] || {}); }
            else { buildAtlasGrid(byFile[curAsset.block] || {}); }
            redraw();
            return;
        }
        var b = curBlock != null ? byFile[curBlock] : null;
        if (!b) { drawPlaceholder("Pick a block"); return; }
        if (!viewAllowed(view)) { drawPlaceholder("Nothing to show in this view"); return; }
        if (view === "region") { buildRegionGrid(b); }
        else if (view === "layer") { buildLayerGrid(b); }
        else { buildAtlasGrid(b); }
        redraw();
    }

    function drawPlaceholder(msg)
    {
        grid = null; imgW = 0; imgH = 0;
        canvas.width = 420; canvas.height = 64;
        var c = canvas.getContext("2d");
        c.fillStyle = "#1d2026"; c.fillRect(0, 0, canvas.width, canvas.height);
        c.strokeStyle = "#333944"; c.strokeRect(0.5, 0.5, canvas.width - 1, canvas.height - 1);
        c.fillStyle = "#8b95a5"; c.font = "14px system-ui, sans-serif";
        c.fillText(msg, 16, 37);
    }

    /// ---------------------------------------------------------------------
    /// draw
    /// ---------------------------------------------------------------------
    /// The colour the console shows where every background layer is transparent:
    /// CGRAM entry 0, with master brightness applied. Verified against the
    /// emulator - on the bar screen those pixels are black, not see-through.
    function backdropRGB()
    {
        var scene = paletteScene() || "lana";
        var cg = man.palettes[scene];
        if (!cg) { return [0, 0, 0]; }
        var sc = sceneOf(scene), b = sc && sc.brightness != null ? sc.brightness : 15;
        var c = MW.cgramRGB(cg[0]);
        return b === 15 ? c : c.map(function (v) { return (v * (b + 1)) >> 4; });
    }

    function redraw()
    {
        if (!grid) { return; }
        var cache = {};
        var pscene = paletteScene();
        function pal(pb) {
            if (!cache[pb]) { cache[pb] = paletteOf(pb, pscene); }
            return cache[pb];
        }
        var bd = backdropRGB();
        var off = document.createElement("canvas");
        off.width = imgW; off.height = imgH;
        var octx = off.getContext("2d");
        var im = octx.createImageData(imgW, imgH), d = im.data;
        for (var y = 0; y < imgH; ++y) {
            for (var x = 0; x < imgW; ++x) {
                var c = grid[y][x], o = (y * imgW + x) * 4;
                d[o + 3] = 255;
                if (!c.file) { d[o] = d[o + 1] = d[o + 2] = 34; continue; }
                if (c.value === 0) {
                    if (transpMode === "checker") {
                        var chk = (((x >> 2) + (y >> 2)) & 1) ? 200 : 150;
                        d[o] = d[o + 1] = d[o + 2] = chk;
                    } else {
                        d[o] = bd[0]; d[o + 1] = bd[1]; d[o + 2] = bd[2];
                    }
                    continue;
                }
                var pset = pal(c.palbits);
                if (!pset) { var g = 16 + c.value * 15; d[o] = d[o + 1] = d[o + 2] = g; }
                else {
                    var rgb = pset[c.value];
                    d[o] = rgb[0]; d[o + 1] = rgb[1]; d[o + 2] = rgb[2];
                }
            }
        }
        octx.putImageData(im, 0, 0);
        canvas.width = imgW * zoom; canvas.height = imgH * zoom;
        var ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
        if (zoom >= 3) {
            ctx.strokeStyle = "rgba(0,0,0,0.16)"; ctx.lineWidth = 1; ctx.beginPath();
            for (var tx = 8; tx < imgW; tx += 8) {
                ctx.moveTo(tx * zoom - 0.5, 0); ctx.lineTo(tx * zoom - 0.5, canvas.height);
            }
            for (var ty = 8; ty < imgH; ty += 8) {
                ctx.moveTo(0, ty * zoom - 0.5); ctx.lineTo(canvas.width, ty * zoom - 0.5);
            }
            ctx.stroke();
        }
    }

    /// ---------------------------------------------------------------------
    /// editing
    /// ---------------------------------------------------------------------
    function beginStroke() { strokeSnaps = {}; strokeLinked = 0; }

    function endStroke()
    {
        if (!strokeSnaps) { return; }
        for (var f in strokeSnaps) {
            var e = edits[f];
            if (e && e.payload.toString() !== strokeSnaps[f].toString()) {
                e.undo.push(strokeSnaps[f]);
                e.redo.length = 0;
            }
        }
        strokeSnaps = null;
        renderBlockList();
        // say out loud when the stroke touched tiles that other cells also draw,
        // because those cells moved too and the user needs to know why
        if (strokeLinked)
        {
            setStatus(strokeLinked + " of those pixels are on a tile other cells " +
                      "draw too - they changed together, and they always will");
            strokeLinked = 0;
        }
    }

    /// ---------------------------------------------------------------------
    /// One tile can be drawn in several cells. On Lana Mann's portrait BG2 tile
    /// 719 is drawn in 11 of them. There is only ONE copy of that tile's bytes in
    /// the block, so painting any of those cells changes all of them - the ROM
    /// cannot do otherwise. The grid caches a value per cell, so without this the
    /// canvas showed the change in the cell you painted and left its twins stale,
    /// and the exported ROM then disagreed with the picture you thought you had
    /// made.
    /// ---------------------------------------------------------------------
    function tileKey(c) { return c.file + ":" + c.inBlock; }

    function cellsSharing(c)
    {
        var k = tileKey(c), out = [];
        for (var y = 0; y < imgH; ++y) {
            for (var x = 0; x < imgW; ++x) {
                if (grid[y][x].file && tileKey(grid[y][x]) === k) { out.push([x, y]); }
            }
        }
        return out;
    }

    /// re-read every cell that draws the tile just written, so the canvas tells
    /// the truth about what the ROM will look like
    function refreshLinked(c)
    {
        var k = tileKey(c), e = payloadOf(c.file), n = 0;
        for (var y = 0; y < imgH; ++y) {
            for (var x = 0; x < imgW; ++x) {
                var g = grid[y][x];
                if (!g.file || tileKey(g) !== k) { continue; }
                g.value = MW.decodeTile(e.payload.subarray(g.inBlock * 32,
                                                          g.inBlock * 32 + 32), 0)[g.sy][g.sx];
                n += 1;
            }
        }
        return n;
    }

    function setValue(px, py, v)
    {
        var c = grid[py][px];
        if (!c.file || c.value === v) { return false; }
        var e = payloadOf(c.file);
        if (strokeSnaps && !strokeSnaps[c.file]) { strokeSnaps[c.file] = e.payload.slice(); }
        var rows = MW.decodeTile(e.payload.subarray(c.inBlock * 32, c.inBlock * 32 + 32), 0);
        rows[c.sy][c.sx] = v;      // stored coordinates, so a mirrored cell edits
        e.payload.set(MW.encodeTile(rows), c.inBlock * 32);   // the mirrored pixel
        var twins = refreshLinked(c);
        if (twins > 1) { strokeLinked = (strokeLinked || 0) + 1; }
        return true;
    }

    function paintLine(x0, y0, x1, y1, v)
    {
        var dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
        var sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
        var err = dx - dy, guard = 0;
        for (;;) {
            if (x0 >= 0 && y0 >= 0 && x0 < imgW && y0 < imgH) { setValue(x0, y0, v); }
            if (x0 === x1 && y0 === y1 || ++guard > 8192) { break; }
            var e2 = 2 * err;
            if (e2 > -dy) { err -= dy; x0 += sx; }
            if (e2 < dx) { err += dx; y0 += sy; }
        }
    }

    function floodFill(px, py, v)
    {
        var start = grid[py][px].value, stack = [[px, py]], seen = {};
        while (stack.length) {
            var p = stack.pop(), x = p[0], y = p[1], k = y * imgW + x;
            if (x < 0 || y < 0 || x >= imgW || y >= imgH || seen[k]) { continue; }
            seen[k] = 1;
            if (!grid[y][x].file || grid[y][x].value !== start) { continue; }
            setValue(x, y, v);
            stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
        }
    }

    function undo()
    {
        for (var f in edits) {
            if (edits[f].undo.length) {
                edits[f].redo.push(edits[f].payload);
                edits[f].payload = edits[f].undo.pop();
                rebuild();
                return;
            }
        }
    }

    function redo()
    {
        for (var f in edits) {
            if (edits[f].redo.length) {
                edits[f].undo.push(edits[f].payload);
                edits[f].payload = edits[f].redo.pop();
                rebuild();
                return;
            }
        }
    }

    function revertBlock()
    {
        if (curBlock != null && edits[curBlock]) { delete edits[curBlock]; }
        rebuild();
        renderBlockList();
    }

    /// ---------------------------------------------------------------------
    /// pointer
    /// ---------------------------------------------------------------------
    function canvasToPixel(ev)
    {
        var r = canvas.getBoundingClientRect();
        var x = Math.floor((ev.clientX - r.left) * (canvas.width / r.width) / zoom);
        var y = Math.floor((ev.clientY - r.top) * (canvas.height / r.height) / zoom);
        if (x < 0 || y < 0 || x >= imgW || y >= imgH) { return null; }
        return [x, y];
    }

    function onPointerDown(ev)
    {
        if (!rom || !grid) { return; }
        var p = canvasToPixel(ev);
        if (!p) { return; }
        if (ev.button === 2 || tool === "picker") {
            palSel = grid[p[1]][p[0]].value;
            renderPalette();
            return;
        }
        dragging = true;
        beginStroke();
        lastPaint = p;
        if (tool === "fill") { floodFill(p[0], p[1], palSel); }
        else { setValue(p[0], p[1], palSel); }
        try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* older browsers */ }
        redraw();
    }

    function onPointerMove(ev)
    {
        if (!rom || !grid) { return; }
        var p = canvasToPixel(ev);
        if (p) {
            var c = grid[p[1]][p[0]];
            $("inspector").textContent =
                "x " + p[0] + " y " + p[1] + "   tile " + c.tile +
                "   pal " + c.palbits + "   value " + c.value +
                "   block " + (c.file ? "0x" + hex(c.file) : "-");
        }
        /// Outside the canvas: leave lastPaint alone so re-entering draws on
        /// from where the stroke left, rather than starting a new segment.
        if (!dragging || tool === "fill" || !p) { return; }
        paintLine(lastPaint[0], lastPaint[1], p[0], p[1], palSel);
        lastPaint = p;
        redraw();
    }

    function onPointerUp()
    {
        if (dragging) { endStroke(); }
        dragging = false;
        lastPaint = null;
    }

    /// ---------------------------------------------------------------------
    /// export
    /// ---------------------------------------------------------------------
    function buildROM()
    {
        var lines = [], files = [];
        for (var f in edits) { files.push(+f); }
        if (!files.length) { return { out: null, lines: ["no edits"], ok: false }; }
        files.sort(function (a, b) { return a - b; });

        var out = new Uint8Array(rom);
        var ok = true;
        files.forEach(function (file) {
            var want = edits[file].payload, r;
            try { r = MW.patchBlock(out, file, want); }
            catch (e) { ok = false; lines.push("FAIL 0x" + hex(file) + ": " + e.message); return; }
            out = r.rom;
            var back = MW.decodeBlock(out, file).payload;
            var same = back.length === want.length;
            for (var i = 0; same && i < want.length; ++i) { same = back[i] === want[i]; }
            if (!same) { ok = false; }
            lines.push("0x" + hex(file) + ": " + r.encoded + " of " + r.budget +
                       " bytes, decode-back " + (same ? "identical" : "DIFFERS"));
        });

        var chainBad = 0, unexpected = 0, nothings = 0;
        // Compare against the blocks whose PAYLOAD actually differs, not against
        // the blocks that have an edit buffer. A block you painted and then
        // undid still has a buffer holding the original bytes; counting that as
        // "a block that changed without being edited" made the export refuse a
        // perfectly good ROM, which is the false alarm that was reported.
        blocks.forEach(function (b) {
            var a = MW.headerOf(rom, b.file), c = MW.headerOf(out, b.file);
            if (a.budget !== c.budget) { chainBad += 1; }
            var pa = MW.decodeBlock(rom, b.file).payload, pb = MW.decodeBlock(out, b.file).payload;
            var same2 = pa.length === pb.length;
            for (var i = 0; same2 && i < pa.length; ++i) { same2 = pa[i] === pb[i]; }
            if (!same2 && files.indexOf(b.file) < 0) { unexpected += 1; }
            if (same2 && files.indexOf(b.file) >= 0) { nothings += 1; }
        });
        lines.push("chain pointers intact: " + (chainBad === 0 ? "yes" : "NO (" + chainBad + ")"));
        lines.push("only edited blocks changed: " + (unexpected === 0 ? "yes" : "NO (" + unexpected + ")"));
        if (nothings)
        {
            lines.push("(" + nothings + " edited " + (nothings === 1 ? "block" : "blocks") +
                       " ended up identical to the original - nothing to write there)");
        }

        // the header's own checksum has to describe the file being handed over,
        // so it is recomputed last and is an expected change, not collateral
        var ck = MW.fixChecksum(out);
        out = ck.rom;
        lines.push("header checksum: " + hex(ck.was) + " -> " + hex(ck.sum) +
                   (ck.changed ? " (recomputed)" : " (already correct)"));
        var ranges = files.map(function (file) {
            return [file, file + MW.headerOf(rom, file).budget];
        });
        var CK = [0x7FDC, 0x7FDD, 0x7FDE, 0x7FDF, 0x7FF4, 0x7FF5, 0x7FF6];
        function inRange(a) {
            for (var i = 0; i < CK.length; ++i) { if (CK[i] === a) { return true; } }
            for (var j = 0; j < ranges.length; ++j) {
                if (a >= ranges[j][0] && a < ranges[j][1]) { return true; }
            }
            return false;
        }
        var nd = 0, outside = 0, lo = -1, hi = -1;
        for (var d = 0; d < rom.length; ++d) {
            if (rom[d] !== out[d]) {
                if (lo < 0) { lo = d; }
                hi = d; nd += 1;
                if (!inRange(d)) { outside += 1; }
            }
        }
        lines.push("changed bytes: " + nd + " at " + hex(lo) + ".." + hex(hi) +
                   (outside ? ", " + outside + " outside edited blocks" : ""));
        // Fatal means the ROM would be broken on a console: an encoding that
        // overflowed its budget, a block that no longer decodes to what was
        // painted, a chain pointer moved, or a byte changed that no edit
        // explains. Everything else is a warning worth reading but not worth
        // refusing a file over.
        var fatal = !ok || !!chainBad || !!unexpected;
        var allOk = !fatal;
        lines.push(fatal ? "PROBLEMS - not downloadable"
                         : (nd > 0 ? "OK" : "OK - but nothing actually changed"));
        return { out: allOk ? out : null, lines: lines, ok: allOk, fatal: fatal,
                 changed: nd };
    }

    function exportROM(force)
    {
        var r = buildROM();
        $("report").textContent = r.lines.join("\n");
        if (!r.out)
        {
            // never hand over a ROM the checks say is broken, but say exactly
            // which check failed and offer the way out
            setStatus("export refused: " + r.lines.filter(function (l) {
                          return /NO|DIFFERS|>|cannot patch|outside/.test(l);
                      }).join("; ") +
                      "  -  use Download anyway only if you know why");
            $("forceexport").hidden = false;
            return;
        }
        $("forceexport").hidden = true;
        downloadROM(r);
    }

    function downloadROM(r)
    {
        var blob = new Blob([r.out], { type: "application/octet-stream" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = romName.replace(/\.[^.]+$/, "") + "_edited.sfc";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setStatus("downloaded " + romName.replace(/\.[^.]+$/, "") + "_edited.sfc");
    }

    /// ---------------------------------------------------------------------
    /// UI
    /// ---------------------------------------------------------------------
    function renderScreenSelect()
    {
        var sel = $("screen");
        if (!sel) { return; }
        sel.innerHTML = "";
        var auto = document.createElement("option");
        auto.value = "auto"; auto.textContent = "auto (this block's screen)";
        sel.appendChild(auto);
        man.scenes.forEach(function (s) {
            var o = document.createElement("option");
            o.value = o.textContent = s.label;
            sel.appendChild(o);
        });
        sel.value = screenChoice;
        var src = paletteScene(), b = curBlock != null ? byFile[curBlock] : null;
        if (src) {
            $("palnote").textContent = "colours from " + src +
                (screenChoice === "auto" ? "" : " (chosen)");
        } else {
            var n = b ? (b.loadedBy || []).length : 0;
            $("palnote").textContent = n > 1
                ? "shown in grey: this block appears on " + n +
                  " screens, so its colours are ambiguous - pick one"
                : "shown in grey: no screen is known to use this block";
        }
    }

    function renderPalette()
    {
        var scene = paletteScene();
        var pal = paletteOf(palBits, scene) ||
            (function () {
                var g = [];
                for (var v = 0; v < 16; ++v) { var x = 16 + v * 15; g.push([x, x, x]); }
                return g;
            }());
        var wrap = $("palette");
        wrap.innerHTML = "";
        for (var v = 0; v < 16; ++v) {
            var d = document.createElement("button");
            d.className = "sw" + (v === palSel ? " on" : "");
            d.style.background = v === 0
                ? "repeating-conic-gradient(#c8c8c8 0 25%, #909090 0 50%) 50%/8px 8px"
                : css(pal[v]);
            var c = pal[v];
            d.title = "value " + v + "  #" + hex(c[0], 2) + hex(c[1], 2) + hex(c[2], 2);
            d.textContent = v;
            d.onclick = (function (val) {
                return function () { palSel = val; renderPalette(); };
            }(v));
            wrap.appendChild(d);
        }
        renderScreenSelect();
    }

    /// keep the selection consistent with the scope, on load and on change
    function ensureBlockInScope()
    {
        var list = scopedBlocks();
        if (!list.length) { return; }
        for (var i = 0; i < list.length; ++i) {
            if (list[i].file === curBlock) { return; }
        }
        selectBlock(list[0].file);
    }

    function renderScopeSelect()
    {
        var sel = $("scope");
        sel.innerHTML = "";
        var opts = [{ v: "all", t: "All loaded (" + blocks.length + ")" }];
        man.scenes.forEach(function (s) {
            var n = blocks.filter(function (b) { return !!whereIn(b, s.name); }).length;
            opts.push({ v: s.name, t: s.label + " (" + n + ")" });
        });
        opts.forEach(function (o) {
            var e = document.createElement("option");
            e.value = o.v; e.textContent = o.t;
            sel.appendChild(e);
        });
        sel.value = scope;
    }

    function renderPalSelect()
    {
        var sel = $("pal");
        sel.innerHTML = "";
        for (var pb = 0; pb < 8; ++pb) {
            var e = document.createElement("option");
            e.value = pb; e.textContent = "CGRAM " + (pb * 16) + "-" + (pb * 16 + 15);
            sel.appendChild(e);
        }
        sel.value = String(palBits);
    }

    function whereLabel(b)
    {
        var list = b.where || [];
        if (!list.length) {
            // unplaced, but the loader's own job table says the game owns it
            return b.jobTable ? ("art set " + b.jobTable.index) : "unknown";
        }
        var hasRegion = list.some(function (w) { return w.region; });
        var mark = hasRegion ? " \u25c3" : "";       // \u25c3 = this block forms a picture
        var parts = list.map(function (w) {
            return w.scene + " BG" + w.layer +
                   (w.firstTile != null ? " t" + w.firstTile + "\u2013" + (w.firstTile + w.tileCount - 1)
                                        : " nt");
        });
        if (parts.length > 2) {
            return parts.length + " screens" + mark;
        }
        return parts.join(", ") + mark;
    }

    function renderBlockList()
    {
        var tb = $("blocklist").querySelector("tbody");
        tb.innerHTML = "";
        scopedBlocks().forEach(function (b) {
            var tr = document.createElement("tr");
            if (b.file === curBlock) { tr.className = "on"; }
            else if (b.data === "text/data") { tr.className = "nongfx"; }
            var edited = edits[b.file] &&
                edits[b.file].payload.toString() !== originalPayload(b.file).toString();
            var tag = b.data === "text/data" ? " (not graphics)" : "";
            tr.innerHTML = "<td>0x" + hex(b.file) + (edited ? " \u25cf" : "") + tag + "</td>" +
                           "<td>" + b.outLen + "</td>" +
                           "<td>" + Math.floor(b.outLen / 32) + "</td>" +
                           "<td>" + whereLabel(b) + "</td>";
            tr.title = (b.where || []).map(function (w) {
                return w.scene + " BG" + w.layer +
                       (w.firstTile != null
                           ? " tiles " + w.firstTile + "\u2013" + (w.firstTile + w.tileCount - 1) +
                             (w.palbits != null ? " pal " + w.palbits : "") +
                             (w.partial ? " (partial)" : "")
                           : " nametable");
            }).join("\n") || "placement unknown - tile atlas only";
            tr.onclick = function () { selectBlock(b.file); };
            tb.appendChild(tr);
        });
    }

    function selectBlock(file)
    {
        curBlock = file;
        curAsset = null;
        frameIdx = 0;
        var b = byFile[file];
        var w = (scope !== "all" && whereIn(b, scope)) || (b.where && b.where[0]);
        if (w && w.palbits != null) { palBits = w.palbits; }
        /// deliberately does NOT change the view: being bounced from one view to
        /// another every time you pick a block makes the thing impossible to use
        renderPalSelect();
        renderPalette();
        renderBlockList();
        syncBlockControls();
        rebuild();
    }

    function syncBlockControls()
    {
        var sel = $("view");
        Array.prototype.forEach.call(sel.options, function (o) {
            o.disabled = !viewAllowed(o.value);
            o.classList.toggle("off", o.disabled);
        });
        sel.value = view;
        var nf = renderFrameSelect();
        var ok = viewAllowed(view);
        var b = curBlock != null ? byFile[curBlock] : null;
        var hint;
        if (!rom) {
            hint = "Load a ROM to see any graphics.";
        } else if (curAsset) {
            var fr = assetFrames(curAsset);
            hint = curAsset.group + " \u2014 " + curAsset.name +
                   (curAsset.rect
                    ? " (" + (curAsset.rect.c1 - curAsset.rect.c0 + 1) * 8 + "x" +
                      (curAsset.rect.r1 - curAsset.rect.r0 + 1) * 8 + " px, BG" +
                      curAsset.layer + ")"
                    : " (tile atlas - a shared block, not a rectangle on one screen)") +
                   (fr ? "  -  " + fr.length + " animation frames captured; pick one to paint it"
                       : "") +
                   (curAsset.blocks.length > 1
                       ? "  -  made of " + curAsset.blocks.length + " blocks, all editable here"
                       : "");
        } else if (b && view === "region") {
            var rw = regionFor(b);
            hint = rw && rw.region.who
                ? "Portrait of " + rw.region.who + "  (" + rw.region.w + "x" + rw.region.h + ")"
                : "One picture assembled from this block's tiles.";
            if (rw && nf > 1) {
                var parts = (rw.region.anim || []);
                hint += "  -  " + nf + " animation frames captured" +
                        (parts.length
                            ? " (" + parts.map(function (a) {
                                return a.cells + " moving cells";
                              }).join(", ") + ")"
                            : "") +
                        ". Pick a frame to paint that mouth position; the other" +
                        " frames keep their own tiles.";
            }
        } else if (ok) {
            hint = view === "layer"
                ? "Whole screen. The block list shows what each part is made of."
                : view === "region"
                    ? "One picture assembled from this block's tiles."
                    : "Every tile in this block, in ROM order.";
            if (b && b.jobTable && b.jobTable.who && !(b.where || []).length) {
                hint = "Portrait art set " + b.jobTable.index + ": " + b.jobTable.who +
                       " (" + b.jobTable.basis + "). The loader's job table at ROM " +
                       "0x5A8E lists it, but no captured screen was seen loading it, " +
                       "so its place in VRAM is not known - these are the tiles in " +
                       "ROM order, which for a portrait is also its left-to-right, " +
                       "top-to-bottom order.";
            }
        } else if (view === "region") {
            hint = "This block's tiles are not arranged as one picture" +
                   (scope === "all" ? "" : " on this screen") +
                   ". Try Tile atlas, or pick a block that shows 'region'.";
        } else if (view === "layer") {
            hint = "Layer view needs a screen where this block is displayed and " +
                   "switched on. Choose a screen, or use Tile atlas.";
        } else {
            hint = "";
        }
        $("viewhint").textContent = hint;
        return ok;
    }

    /// ---------------------------------------------------------------------
    /// self test
    /// ---------------------------------------------------------------------
    function selfTest()
    {
        // ONE results buffer for both suites. The edit suite used to write the
        // same <pre> over the top of this one, so with ?autotest=1 the manifest,
        // animation and job-table checks ran and then vanished from the report -
        // which is why the panel looked wrong.
        var L = stLines = [], pass = stPass = 0, fail = stFail = 0;
        function t(label, ok, extra)
        {
            L.push((ok ? "PASS  " : "FAIL  ") + label + (extra ? "   " + extra : ""));
            ok ? pass += 1 : fail += 1;
            stPass = pass; stFail = fail;
        }
        if (!rom) {
            $("selftest").textContent = "no ROM loaded";
            $("selftest").className = "";
            return false;
        }
        var strict = rom.length === man.romSize && romSource !== "upload";
        var badLen = 0, badBudget = 0;
        blocks.forEach(function (b) {
            var h = MW.headerOf(rom, b.file);
            if (h.outLen !== b.outLen) { badLen += 1; }
            if (h.budget !== b.budget) { badBudget += 1; }
        });
        t("all " + blocks.length + " known blocks decode to their recorded size", badLen === 0,
          badLen + " mismatch");
        if (strict) {
            t("all block budgets match the manifest", badBudget === 0, badBudget + " mismatch");
        }
        var rtBad = 0, over = 0;
        blocks.forEach(function (b) {
            var p = MW.decodeBlock(rom, b.file).payload;
            var enc = MW.encodeBlock(p, { fast: true });
            var back = MW.decodeBlock(enc, 0).payload;
            var same = back.length === p.length;
            for (var i = 0; same && i < p.length; ++i) { same = back[i] === p[i]; }
            if (!same) { rtBad += 1; }
            if (enc.length > b.budget) { over += 1; }
        });
        t("round trip on every block", rtBad === 0, rtBad + " failed");
        t("every block re-encodes inside its budget", over === 0, over + " over");
        if (man.portrait) {
            var P = man.portrait, nt = nametable(P.scene, P.layer), seen = {};
            for (var gy = 0; gy < P.gridH; ++gy) {
                for (var gx = 0; gx < P.gridW; ++gx) {
                    seen[MW.ntTile(nt[((P.gridY0 + gy) * 32) + (P.gridX0 + gx)])] = 1;
                }
            }
            t("portrait grid resolves to 122 tiles", Object.keys(seen).length === 122,
              Object.keys(seen).length + " tiles");
        }
        /// ---- animation -------------------------------------------------
        /// Every animated cell group is sorted into face / dialogue box /
        /// background effect. The old manifest dropped anything over 64 cells,
        /// which threw away a whole-portrait animation along with the text box.
        var kinds = {}, faceBig = 0, face = 0, box = 0, bg = 0, btn = 0, regFrames = 0,
            blankFrames = 0;
        // the rule for "is this a face, or the screen being drawn" is geometric,
        // not a magic cell count: the group must sit inside (at most one cell
        // around) a named portrait on the same layer, and stay near its size.
        // A 64-cell cap threw away legitimate whole-portrait animations.
        var portraitArea = {};
        man.blocks.forEach(function (b) {
            (b.where || []).forEach(function (w) {
                var r = w.region;
                if (!r || !r.who) { return; }
                var area = (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1);
                var k = w.scene + ":" + w.layer;
                if (!portraitArea[k] || area > portraitArea[k]) { portraitArea[k] = area; }
            });
        });
        man.scenes.forEach(function (s) {
            (s.animation || []).forEach(function (a) {
                kinds[a.kind] = (kinds[a.kind] || 0) + 1;
                if (a.kind === "button") { btn += 1; }
                if (a.kind === "face") {
                    face += 1;
                    var area = (a.r1 - a.r0 + 1) * (a.c1 - a.c0 + 1);
                    var pa = portraitArea[s.name + ":" + a.layer];
                    if (!pa || area > 2 * pa) { faceBig += 1; }
                }
                if (a.kind === "textbox") { box += 1; }
                if (a.kind === "background") { bg += 1; }
            });
        });
        blocks.forEach(function (b) {
            (b.where || []).forEach(function (w) {
                if (w.region && w.region.frames) { regFrames += 1; }
                var blank = 0;
                if (w.region && w.region.frames) {
                    for (var fi = 1; fi < w.region.frames.length; ++fi) {
                        var cs = w.region.frames[fi].cells, any = false;
                        for (var ci = 0; ci < cs.length; ++ci) {
                            if ((cs[ci] & 0x3FF) !== 0) { any = true; break; }
                        }
                        if (!any) { blank += 1; }
                    }
                }
                if (blank) { blankFrames += blank; }
            });
        });
        t("every animated group is classified", face >= 7 && box >= 1 &&
          !kinds.none && !kinds.other,
          "face " + face + ", textbox " + box + ", button " + btn +
          ", wipe " + (kinds.wipe || 0) + ", background " + bg);
        t("a flickering menu box is classed as a button, not a face", btn >= 4,
          btn + " button groups");
        t("a screen being drawn is not mistaken for a face",
          !kinds.other && !kinds.none && faceBig === 0,
          faceBig + " face groups bigger than twice their portrait");
        t("talking portraits carry their frames", regFrames >= 7,
          regFrames + " regions with captured frames");
        t("no animation frame is a blank wipe-in picture", blankFrames === 0,
          blankFrames + " blank frames");
        var named = {};
        blocks.forEach(function (b) {
            (b.where || []).forEach(function (w) {
                if (w.region && w.region.who) { named[w.region.who] = 1; }
            });
        });
        t("the whole holovid cast is named on screen",
          Object.keys(named).length >= 7, Object.keys(named).sort().join(", "));
        /// the loader's job table lists seven portrait sets; the ones no save
        /// state reaches are still listed, still decoded, still paintable
        var sets = {}, placedSets = {}, unplaced = 0;
        blocks.forEach(function (b) {
            if (!b.jobTable) { return; }
            sets[b.jobTable.index] = (sets[b.jobTable.index] || 0) + 1;
            if ((b.where || []).length) { placedSets[b.jobTable.index] = 1; }
            else { unplaced += 1; }
        });
        t("portrait sets come from the loader's job table",
          Object.keys(sets).length === 7, Object.keys(sets).length + " of 7 sets");
        t("every holovid set is placed on a real screen",
          Object.keys(placedSets).length === 7,
          Object.keys(placedSets).length + " of 7 placed, " + unplaced + " blocks unplaced");
        $("selftest").textContent = L.join("\n") + "\n" + pass + " passed, " + fail + " failed";
        $("selftest").className = fail ? "bad" : "good";
        return fail === 0;
    }

    /// ---------------------------------------------------------------------
    /// autotest: driven by ?autotest=1 so a headless browser can prove the
    /// whole paint -> encode -> patch -> verify path, not just page load.
    /// ---------------------------------------------------------------------
    function runEditTest()
    {
        var L = stLines, pass = stPass, fail = stFail;
        L.push("");
        L.push("--- driving a real edit through the handlers ---");
        function t(label, ok, extra)
        {
            L.push((ok ? "PASS  " : "FAIL  ") + label + (extra ? "   " + extra : ""));
            ok ? pass += 1 : fail += 1;
            stPass = pass; stFail = fail;
        }
        selectBlock(man.portrait.block);
        view = "region";
        syncBlockControls();
        rebuild();

        /// ---- colour-indexed PNG round trip -------------------------------
        var png = buildIndexedPNG();
        var okSig = png && png[0] === 137 && png[1] === 80 && png[2] === 78 && png[3] === 71;
        t("export makes a real PNG", !!okSig, png ? png.length + " bytes" : "none");
        if (png) {
            // walk the chunks and confirm it is an 8-bit indexed image with a
            // 16-entry palette
            var i = 8, ihdr = null, plte = null, idat = null;
            while (i + 8 <= png.length) {
                var len = (png[i] << 24) | (png[i + 1] << 16) | (png[i + 2] << 8) | png[i + 3];
                var type = String.fromCharCode(png[i + 4], png[i + 5], png[i + 6], png[i + 7]);
                var body = png.subarray(i + 8, i + 8 + len);
                if (type === "IHDR") { ihdr = body; }
                if (type === "PLTE") { plte = body; }
                if (type === "IDAT") { idat = body; }
                i += 12 + len;
            }
            t("PNG is 8-bit indexed (colour type 3)",
              ihdr && ihdr[8] === 8 && ihdr[9] === 3,
              ihdr ? "depth " + ihdr[8] + " type " + ihdr[9] : "no IHDR");
            t("PNG palette holds exactly the 16 tile values", plte && plte.length === 48,
              plte ? plte.length / 3 + " entries" : "no PLTE");
            // decode our own stored-deflate stream and compare indices
            var z = idat.subarray(2);   // skip zlib header
            var raw = [], p = 0;
            while (p < z.length) {
                var last = z[p] & 1;
                var n = z[p + 1] | (z[p + 2] << 8);
                for (var q = 0; q < n; ++q) { raw.push(z[p + 5 + q]); }
                p += 5 + n;          // 1 flag byte + 4 (LEN + ~LEN) + payload
                if (last) { break; }
            }
            var W = (ihdr[0] << 24) | (ihdr[1] << 16) | (ihdr[2] << 8) | ihdr[3];
            var H = (ihdr[4] << 24) | (ihdr[5] << 16) | (ihdr[6] << 8) | ihdr[7];
            var mismatch = 0, firstAt = null;
            for (var y = 0; y < H; ++y) {
                for (var x = 0; x < W; ++x) {
                    var gotByte = raw[y * (W + 1) + 1 + x];
                    if (gotByte !== grid[y][x].value) {
                        mismatch += 1;
                        if (firstAt === null) { firstAt = [x, y, gotByte, grid[y][x].value]; }
                    }
                }
            }
            t("PNG pixels are the tile values, in tile order",
              W === imgW && H === imgH && mismatch === 0,
              W + "x" + H + " raw=" + raw.length + "/" + (H * (W + 1)) +
              " mismatch=" + mismatch + (firstAt ? " first@" + firstAt.join(",") : ""));
            // and the sentinel must be present for value 0
            t("value 0 uses the magenta sentinel",
              plte[0] === 255 && plte[1] === 0 && plte[2] === 255,
              "#" + plte[0].toString(16) + plte[1].toString(16) + plte[2].toString(16));

            /// full export -> import round trip: feed the exported palette and
            /// indices back through the same colour->value mapping the importer
            /// uses, and require the tile values to come back unchanged
            var lookup = {};
            for (var v2 = 0; v2 < 16; ++v2) {
                lookup[plte[3 * v2] + "," + plte[3 * v2 + 1] + "," + plte[3 * v2 + 2]] = v2;
            }
            var rtBad = 0;
            for (var yy = 0; yy < H; ++yy) {
                for (var xx = 0; xx < W; ++xx) {
                    var idx = raw[yy * (W + 1) + 1 + xx];
                    var key = plte[3 * idx] + "," + plte[3 * idx + 1] + "," + plte[3 * idx + 2];
                    if (!(key in lookup) || lookup[key] !== grid[yy][xx].value) { rtBad += 1; }
                }
            }
            t("exported PNG re-imports to the same tile values", rtBad === 0,
              rtBad + " would change");
        }

        /// ---- the picture PNG: what the console really shows --------------
        var pp = buildPicturePNG();
        var pihdr = null, pidat = null, pi = 8;
        while (pp && pi + 8 <= pp.length) {
            var plen = (pp[pi] << 24) | (pp[pi + 1] << 16) | (pp[pi + 2] << 8) | pp[pi + 3];
            var ptype = String.fromCharCode(pp[pi + 4], pp[pi + 5], pp[pi + 6], pp[pi + 7]);
            if (ptype === "IHDR") { pihdr = pp.subarray(pi + 8, pi + 8 + plen); }
            if (ptype === "IDAT") { pidat = pp.subarray(pi + 8, pi + 8 + plen); }
            pi += 12 + plen;
        }
        t("the picture PNG is truecolour, not one 16-colour palette",
          pihdr && pihdr[8] === 8 && pihdr[9] === 2,
          pihdr ? "depth " + pihdr[8] + " type " + pihdr[9] : "none");
        var pz = pidat.subarray(2), praw = [], pp2 = 0;
        while (pp2 < pz.length) {
            var plast = pz[pp2] & 1, pn = pz[pp2 + 1] | (pz[pp2 + 2] << 8);
            for (var pq = 0; pq < pn; ++pq) { praw.push(pz[pp2 + 5 + pq]); }
            pp2 += 5 + pn;
            if (plast) { break; }
        }
        var pcache = paletteCache(), pw = pihdr[3], pdiff = 0;
        for (var py = 0; py < imgH; ++py) {
            for (var px2 = 0; px2 < imgW; ++px2) {
                var gc = grid[py][px2], o3 = py * (1 + imgW * 3) + 1 + px2 * 3;
                var want = (!gc.file || gc.value === 0) ? backdropRGB()
                                                        : (pcache(gc.palbits) || [])[gc.value];
                if (praw[o3] !== want[0] || praw[o3 + 1] !== want[1] || praw[o3 + 2] !== want[2])
                { pdiff += 1; }
            }
        }
        t("the picture PNG holds the colours the canvas shows", pdiff === 0 && pw === imgW,
          pw + "x" + imgH + ", " + pdiff + " pixels differ");

        /// ---- a multi-palette view must not collapse to 16 colours --------
        var bgAsset = -1;
        for (var bgi = 0; bgi < assetList().length; ++bgi) {
            if (assetList()[bgi].group === "Title menu" &&
                assetList()[bgi].name === "Background") { bgAsset = bgi; break; }
        }
        if (bgAsset >= 0) {
            selectAsset(bgAsset);
            var np = viewPalettes().length;
            var pp3 = buildPicturePNG(), cols = {}, p3 = 8, id3 = null;
            while (p3 + 8 <= pp3.length) {
                var l3 = (pp3[p3] << 24) | (pp3[p3 + 1] << 16) | (pp3[p3 + 2] << 8) | pp3[p3 + 3];
                if (String.fromCharCode(pp3[p3 + 4], pp3[p3 + 5], pp3[p3 + 6], pp3[p3 + 7]) === "IDAT")
                { id3 = pp3.subarray(p3 + 8, p3 + 8 + l3); }
                p3 += 12 + l3;
            }
            var z3 = id3.subarray(2), raw3 = [], q3 = 0;
            while (q3 < z3.length) {
                var last3 = z3[q3] & 1, n3 = z3[q3 + 1] | (z3[q3 + 2] << 8);
                for (var r3 = 0; r3 < n3; ++r3) { raw3.push(z3[q3 + 5 + r3]); }
                q3 += 5 + n3;
                if (last3) { break; }
            }
            for (var y3 = 0; y3 < imgH; ++y3) {
                for (var x3 = 0; x3 < imgW; ++x3) {
                    var o33 = y3 * (1 + imgW * 3) + 1 + x3 * 3;
                    cols[raw3[o33] + "," + raw3[o33 + 1] + "," + raw3[o33 + 2]] = 1;
                }
            }
            t("a background spanning several palettes exports with all of them",
              np > 1 && Object.keys(cols).length > 16,
              curAsset.name + ": " + np + " palettes, " + Object.keys(cols).length +
              " distinct colours (the tile-value map would give 16)");
            selectBlock(man.portrait.block);
            view = "region";
            syncBlockControls();
            rebuild();
        }

        /// ---- one tile, several cells: they must move together ------------
        var pair = null;
        for (var ly = 0; ly < imgH && !pair; ++ly) {
            for (var lx = 0; lx < imgW && !pair; ++lx) {
                var cc = grid[ly][lx];
                if (!cc.file) { continue; }
                var twins = cellsSharing(cc);
                if (twins.length < 2) { continue; }
                // compare the SAME stored pixel of the shared tile, or the two
                // cells would legitimately show different pixels of it (a
                // mirrored cell reads the mirror)
                for (var ti2 = 0; ti2 < twins.length && !pair; ++ti2) {
                    var t2 = grid[twins[ti2][1]][twins[ti2][0]];
                    if (t2.sx === cc.sx && t2.sy === cc.sy) { pair = [[lx, ly], twins[ti2]]; }
                }
            }
        }
        if (pair) {
            var a0 = pair[0], b0 = pair[1];
            var beforeA = grid[a0[1]][a0[0]].value, beforeB = grid[b0[1]][b0[0]].value;
            var want2 = (beforeA + 5) & 15;
            beginStroke();
            var wrote = setValue(a0[0], a0[1], want2);
            endStroke();
            t("painting a cell changes every cell that draws the same tile",
              grid[a0[1]][a0[0]].value === want2 && grid[b0[1]][b0[0]].value === want2,
              cellsSharing(grid[a0[1]][a0[0]]).length + " cells share tile " +
              grid[a0[1]][a0[0]].inBlock + " of 0x" + hex(grid[a0[1]][a0[0]].file) +
              ": (" + a0 + ") " + beforeA + "->" + grid[a0[1]][a0[0]].value +
              ", (" + b0 + ") " + beforeB + "->" + grid[b0[1]][b0[0]].value +
              " (asked " + want2 + ", wrote " + wrote + ")");
            undo();
        } else {
            t("painting a cell changes every cell that draws the same tile", false,
              "no shared tile in this view to test");
        }
        view = "region";
        $("view").value = "region";
        buildRegionGrid(byFile[man.portrait.block]);
        redraw();

        var beforeFile = grid[0][0].file, beforeTile = grid[0][0].tile;
        t("portrait pixel 0,0 is editable", !!beforeFile,
          beforeFile ? "0x" + hex(beforeFile) + " tile " + beforeTile : "none");

        var painted = 0;
        beginStroke();
        for (var y = 0; y < 4; ++y) {
            for (var x = 0; x < 4; ++x) { if (setValue(x, y, 10)) { painted += 1; } }
        }
        endStroke();
        var allTen = true;
        for (var y2 = 0; y2 < 4; ++y2) {
            for (var x2 = 0; x2 < 4; ++x2) { if (grid[y2][x2].value !== 10) { allTen = false; } }
        }
        t("pencil writes", painted > 0 && allTen, painted + " px");

        undo();
        var same = true, cur = edits[beforeFile].payload, orig = originalPayload(beforeFile);
        for (var q = 0; same && q < cur.length; ++q) { same = cur[q] === orig[q]; }
        t("undo reverts a whole stroke", same);

        beginStroke();
        for (var y4 = 0; y4 < 4; ++y4) {
            for (var x4 = 0; x4 < 4; ++x4) { setValue(x4, y4, 10); }
        }
        endStroke();

        curBlock = 0x0EC5C;
        buildAtlasGrid(byFile[0x0EC5C]);
        var nT = 0;
        for (var ay = 0; ay < imgH; ay += 8) {
            for (var ax = 0; ax < imgW; ax += 8) {
                if (grid[ay][ax].file === 0x0EC5C) { nT += 1; }
            }
        }
        t("atlas view builds", nT === 128, imgW + "x" + imgH + ", " + nT + " tiles");

        selectBlock(man.portrait.block);
        view = "layer";
        buildLayerGrid(byFile[man.portrait.block]);
        var known = 0, tot = 0;
        for (var sy = 0; sy < imgH; sy += 8) {
            for (var sx = 0; sx < imgW; sx += 8) {
                tot += 1;
                if (grid[sy][sx].file) { known += 1; }
            }
        }
        t("layer view attributes every cell", known === tot, known + "/" + tot);

        view = "region";
        buildRegionGrid(byFile[man.portrait.block]);

        var r = buildROM();
        Array.prototype.push.apply(L, r.lines);
        t("export builds a ROM", !!r.out, r.out ? r.out.length + " bytes" : "refused");
        if (r.out) {
            t("same length as the original", r.out.length === rom.length);
            // The cell painted at the top-left of the portrait is not necessarily
            // supplied by the portrait's own block - the region rectangle is the
            // picture, and a cell inside it can sit on a shared tile. Follow the
            // tile to the block that really owns it before checking the patch.
            var rwSel = regionFor(byFile[man.portrait.block]);
            var hit0 = blockForTile(rwSel.scene, rwSel.layer, beforeTile);
            var rows = null;
            if (hit0) {
                var payOut = MW.decodeBlock(r.out, hit0.block.file).payload;
                var off0 = (beforeTile - hit0.where.firstTile) * 32;
                rows = MW.decodeTile(payOut.subarray(off0, off0 + 32), 0);
            }
            var tens = 0;
            for (var yy = 0; rows && yy < 4; ++yy) {
                for (var xx = 0; xx < 4; ++xx) { if (rows[yy][xx] === 10) { tens += 1; } }
            }
            t("painted values really in the patched block", tens === 16,
              (hit0 ? "0x" + hex(hit0.block.file) + " tile " + beforeTile : "no owner") +
              ", " + tens + "/16");
            L.push("BROWSER_ROM_FNV64 " + MW.hashROM(r.out));
        }

        /// Paint something, then undo it. The block keeps an edit buffer holding
        /// the original bytes; that is not "a block that changed without being
        /// edited", and refusing the export over it was a false alarm that made a
        /// good ROM undownloadable until the page was reloaded.
        view = "region";
        buildRegionGrid(byFile[man.portrait.block]);
        redraw();
        beginStroke();
        setValue(40, 40, (grid[40][40].value + 3) & 15);
        endStroke();
        undo();
        var r2 = buildROM();
        t("a block painted and then undone still exports",
          r2.fatal === false,
          r2.lines.filter(function (l) { return /NO|DIFFERS|PROBLEM/.test(l); }).join("; ") ||
          "clean");

        /// right button must pick regardless of the current tool
        palSel = 1;
        view = "region";
        buildRegionGrid(byFile[man.portrait.block]);
        redraw();
        var picked = grid[30][30].value;
        var rect = canvas.getBoundingClientRect();
        var cx = rect.left + (30 * zoom + 1) * (rect.width / canvas.width);
        var cy = rect.top + (30 * zoom + 1) * (rect.height / canvas.height);
        function pev(kind, button, x, y)
        {
            var ev = new MouseEvent(kind, { clientX: x, clientY: y, bubbles: true, button: button });
            ev.pointerId = 1;
            canvas.dispatchEvent(ev);
            return ev;
        }
        pev("pointerdown", 2, cx, cy);
        t("right click picks the colour under the cursor", palSel === picked,
          "got " + palSel + " wanted " + picked);
        pev("pointerup", 2, cx, cy);

        /// a drag that leaves the canvas and comes back must keep painting
        tool = "pencil";
        var target = grid[50][50].value;
        var pal = target === 2 ? 3 : 2;
        palSel = pal;
        var x0 = 50, y0 = 50;
        pev("pointerdown", 0, rect.left + (x0 * zoom + 1) * (rect.width / canvas.width),
                                       rect.top + (y0 * zoom + 1) * (rect.height / canvas.height));
        /// pointer now outside, then back inside
        window.dispatchEvent(new MouseEvent("pointermove", { clientX: -500, clientY: -500, bubbles: true }));
        pev("pointermove", 0, rect.left + ((x0 + 6) * zoom + 1) * (rect.width / canvas.width),
                                       rect.top + ((y0 + 6) * zoom + 1) * (rect.height / canvas.height));
        window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
        var hits = 0;
        for (var d = 0; d <= 6; ++d) {
            if (grid[y0 + d][x0 + d].value === pal) { hits += 1; }
        }
        t("drag continues after leaving and re-entering the canvas", hits >= 6, hits + "/7 on the diagonal");
        undo();

        /// switching scope must actually change what is shown, but must not
        /// change the view the user picked
        view = "region";
        $("scope").value = "all";
        $("scope").onchange();
        syncBlockControls();
        var allRows = $("blocklist").querySelectorAll("tbody tr").length;
        $("scope").value = "bar";
        $("scope").onchange();
        var barRows = $("blocklist").querySelectorAll("tbody tr").length;
        var sel = $("blocklist").querySelector("tbody tr.on td");
        t("switching scope changes the block list", barRows !== allRows,
          "all " + allRows + " rows, bar " + barRows + " rows");
        t("switching scope selects a block in that scope",
          !!sel && sel.textContent.replace(/\u25cf/, "").trim() !== "0x348ab",
          sel ? sel.textContent.trim() : "none");
        var barView = $("view").value;
        t("the view is never changed behind the user by a scope change",
          barView === "region", barView);
        $("scope").value = "all";
        $("scope").onchange();
        var withRegion = null, withoutRegion = null;
        blocks.forEach(function (b) {
            if (!withRegion && (b.where || []).some(function (w) { return w.region; })) { withRegion = b; }
            if (!withoutRegion && b.where.length && !(b.where || []).some(function (w) { return w.region; })) {
                withoutRegion = b;
            }
        });
        if (withRegion) {
            selectBlock(withRegion.file);
            t("composed region offered for a block whose tiles form a rectangle",
              viewAllowed("region"), "0x" + hex(withRegion.file));
            view = "region";
            syncBlockControls();
            t("the View control shows the view actually in use",
              $("view").value === "region", "shows " + $("view").value);
        }
        if (withoutRegion) {
            selectBlock(withoutRegion.file);
            t("and not offered when the tiles are scattered chrome",
              !viewAllowed("region"), "0x" + hex(withoutRegion.file));
        }

        /// the second portrait: a different character, found the same way
        var other = byFile[0x0a0ef];
        if (other) {
            selectBlock(other.file);
            var rw = regionFor(other);
            t("another character's portrait is found automatically",
              !!rw && rw.region.w === 96 && rw.region.h === 88,
              rw ? rw.scene + " " + rw.region.w + "x" + rw.region.h : "no region");
            view = "region";
            buildRegionGrid(other);
            var nonEmpty = 0;
            for (var oy = 0; oy < imgH; oy += 8) {
                for (var ox = 0; ox < imgW; ox += 8) {
                    if (grid[oy][ox].value !== 0) { nonEmpty += 1; }
                }
            }
            t("it renders as a real picture, not blank tiles", nonEmpty > 40,
              nonEmpty + " of " + (imgW / 8 * imgH / 8) + " cells have pixels");
        }

        /// the palette source must follow the block, not a fixed screen
        var single = null, ambiguous = null;
        blocks.forEach(function (b) {
            var lb = b.loadedBy || [];
            if (!single && lb.length === 1 && lb[0] !== "lana") { single = b; }
            if (!ambiguous && lb.length > 1 && !(b.where || []).length) { ambiguous = b; }
        });
        if (single) {
            selectBlock(single.file);
            var src = paletteScene();
            t("a block from one screen uses that screen's colours, not Lana's",
              src === single.loadedBy[0], "0x" + hex(single.file) + " -> " + src);
        }
        if (ambiguous) {
            selectBlock(ambiguous.file);
            t("a block on several screens with no known position says so",
              paletteScene() === null && /ambiguous|no screen/i.test($("palnote").textContent),
              $("palnote").textContent);
            var shown = $("palette").querySelectorAll(".sw").length;
            t("it still offers all 16 values", shown === 16, shown + " swatches");
        }
        /// ---- mouth animation: edit a chosen frame ------------------------
        /// A talking portrait swaps the tile index in a few cells; every frame's
        /// tiles are in VRAM at once, so the editor must be able to show and
        /// paint the frame the user picks, not only the captured instant.
        var talker = null;
        blocks.forEach(function (b) {
            (b.where || []).forEach(function (w) {
                if (!talker && w.region && w.region.frames && w.region.frames.length >= 2 &&
                    w.region.anim && w.region.anim.length && w.region.anim[0].cells < 64) {
                    talker = { b: b, w: w };
                }
            });
        });
        if (talker) {
            scope = talker.w.scene;
            selectBlock(talker.b.file);
            view = "region";
            syncBlockControls();
            rebuild();
            var fr = regionFrames(regionFor(talker.b));
            t("a talking portrait offers a frame selector",
              !!fr && fr.length >= 2 && !$("framewrap").hidden,
              (fr ? fr.length + " frames" : "none") + " on 0x" + hex(talker.b.file));
            if (fr && fr.length >= 2) {
                var cols = talker.w.region.c1 - talker.w.region.c0 + 1;
                var at = -1;
                for (var ci = 0; ci < fr[0].cells.length && at < 0; ++ci) {
                    if (MW.ntTile(fr[0].cells[ci]) !== MW.ntTile(fr[1].cells[ci])) { at = ci; }
                }
                t("an animated cell changes tile index between frames", at >= 0,
                  at >= 0 ? "cell " + at + ": " + MW.ntTile(fr[0].cells[at]) + " -> " +
                            MW.ntTile(fr[1].cells[at]) : "none found");
                if (at >= 0) {
                    var t0 = MW.ntTile(fr[0].cells[at]), t1 = MW.ntTile(fr[1].cells[at]);
                    frameIdx = 1;
                    syncBlockControls();
                    rebuild();
                    var gy = Math.floor(at / cols), gx = at % cols;
                    var cell = grid[gy * 8][gx * 8];
                    t("frame 2 composites the region from frame 2's cells",
                      cell.tile === t1, "tile " + cell.tile + ", expected " + t1);
                    var v = (cell.value + 1) % 16;
                    function bytesOf(tile) {
                        var b = tileBytes(talker.w.scene, talker.w.layer, tile);
                        return b ? Array.prototype.slice.call(b) : null;
                    }
                    var before0 = bytesOf(t0), before1 = bytesOf(t1);
                    beginStroke();
                    setValue(gx * 8, gy * 8, v);
                    endStroke();
                    var after0 = bytesOf(t0), after1 = bytesOf(t1);
                    function differs(a, b) {
                        if (!a || !b || a.length !== b.length) { return false; }
                        for (var qi = 0; qi < a.length; ++qi) { if (a[qi] !== b[qi]) { return true; } }
                        return false;
                    }
                    t("painting frame 2 writes the tile frame 2 uses", differs(before1, after1),
                      "tile " + t1);
                    t("painting frame 2 leaves frame 1's tile alone",
                      !differs(before0, after0), "tile " + t0);
                    undo();
                    t("undo restores the frame that was painted", !differs(before1, bytesOf(t1)));
                    frameIdx = 0;
                }
            }
        } else {
            t("a talking portrait offers a frame selector", false, "no animated region in the manifest");
        }
        /// ---- the one list: named things, grouped by screen --------------
        renderThingSelect();
        var opts = Array.prototype.map.call($("thing").options, function (o) { return o.textContent; });
        var groups = Array.prototype.map.call($("thing").querySelectorAll("optgroup"),
                                              function (g) { return g.label; });
        t("the picker lists named things, not block numbers",
          opts.length >= 20 && opts.every(function (s) { return !/^0x/.test(s); }),
          opts.length + " entries");
        t("the picker is grouped by screen, named as the game names them",
          groups.indexOf("Galatea main menu") >= 0 && groups.indexOf("Club Zero-Zero") >= 0 &&
          (groups.indexOf("'Mech Complex") >= 0 || groups.indexOf("Mech Complex") >= 0),
          groups.join(" | "));
        // every entry a captured screen produces - the screen, its buttons, its
        // faces, its separate layers - must fold into that screen's one group.
        // Per-layer entries used to leak the capture's own label ("Holovid: Lana
        // Mann", "Dialogue: Meece Yerta") in as stray groups.
        var byScene = {}, stray = [];
        man.assets.forEach(function (x) {
            if (x.kind === "font") { return; }   // one shared font, not a screen's
            var g = byScene[x.scene];
            if (g && g !== x.group) { stray.push(x.scene + ": " + g + " / " + x.group); }
            byScene[x.scene] = x.group;
        });
        t("a screen's entries all live in that screen's group",
          !stray.length, stray.join("; ") || Object.keys(byScene).length + " scenes, one group each");
        // a label is for a person: no PPU register names, no block counts, no
        // extraction artefacts
        t("no picker label names a PPU layer or counts blocks",
          man.assets.every(function (x) { return !/\bBG[1-4]\b|\(\d+ blocks?\)/.test(x.name); }),
          man.assets.map(function (x) { return x.name; })
                     .filter(function (s) { return /\bBG[1-4]\b|\(\d+ blocks?\)/.test(s); }).join(", "));
        t("the Battle, G.H.Q. and Sell buttons are findable by name",
          opts.some(function (s) { return /^Battle/.test(s); }) &&
          opts.some(function (s) { return /^G\.H\.Q\./.test(s); }) &&
          opts.some(function (s) { return /^Sell/.test(s); }),
          opts.filter(function (s) { return /^(Battle|G\.H\.Q\.|Sell|Buy|Customize)/.test(s); }).join(", "));
        // choosing an entry must land on a real picture with no further hunting
        for (var ti = 0; ti < assetList().length; ++ti) {
            if (/^Lana Mann$/.test(assetList()[ti].name)) { break; }
        }
        $("thing").value = ti;
        $("thing").onchange();
        t("one choice lands on the portrait, painted",
          view === "region" && imgW === 96 && imgH === 88 && $("frame").options.length >= 2,
          imgW + "x" + imgH + ", " + $("frame").options.length + " frames, " +
          curAsset.group + " / " + curAsset.name);
        // a menu button must not come up black: its frame is one layer and the
        // glyph inside it another, so compositing the stack is the only thing
        // that can work. (There is no kind "frame" in the manifest - this loop
        // used to search for it, run off the end, and quietly test the portrait
        // chosen a few lines above instead.)
        for (var fi = 0; fi < assetList().length; ++fi) {
            if (assetList()[fi].kind === "icon") { break; }
        }
        $("thing").value = fi;
        $("thing").onchange();
        var lit = 0, tot = imgW * imgH;
        for (var yy = 0; yy < imgH; ++yy) {
            for (var xx = 0; xx < imgW; ++xx) { if (grid[yy][xx].value !== 0) { lit += 1; } }
        }
        t("a frame composites every layer instead of a black rectangle",
          lit / tot > 0.25, curAsset.name + ": " + Math.round(100 * lit / tot) +
          "% of " + imgW + "x" + imgH + " has pixels");
        // a font entry has no rectangle on a screen - it must open in the tile
        // atlas with its letters actually drawn, not come up empty
        var fontAt = -1;
        for (var qi = 0; qi < assetList().length; ++qi) {
            if (assetList()[qi].kind === "font") { fontAt = qi; break; }
        }
        if (fontAt >= 0) {
            $("thing").value = fontAt;
            $("thing").onchange();
            var litf = 0;
            for (var fy = 0; fy < imgH; ++fy) {
                for (var fx = 0; fx < imgW; ++fx) { if (grid[fy][fx].value !== 0) { litf += 1; } }
            }
            t("a font opens in the tile atlas with its letters drawn",
              view === "atlas" && litf > 500,
              curAsset.name + ": view " + view + ", " + imgW + "x" + imgH +
              ", " + litf + " pixels with a value");
        }
        for (var gi = 0; gi < assetList().length; ++gi) {
            if (assetList()[gi].kind === "full") { break; }
        }
        $("thing").value = gi;
        $("thing").onchange();
        var lit2 = 0;
        for (var y2 = 0; y2 < imgH; ++y2) {
            for (var x2 = 0; x2 < imgW; ++x2) { if (grid[y2][x2].value !== 0) { lit2 += 1; } }
        }
        t("the whole screen is one choice, and it is not black",
          imgW === 256 && imgH === 224 && lit2 / (imgW * imgH) > 0.25,
          imgW + "x" + imgH + ", " + Math.round(100 * lit2 / (imgW * imgH)) + "% lit");
        // an icon's box is BG2 and the word inside it is BG1: both must show
        var sell = -1;
        for (var si = 0; si < assetList().length; ++si) {
            if (assetList()[si].name === "Sell") { sell = si; break; }
        }
        $("thing").value = sell;
        $("thing").onchange();
        var lit3 = 0;
        for (var y3 = 0; y3 < imgH; ++y3) {
            for (var x3 = 0; x3 < imgW; ++x3) { if (grid[y3][x3].value !== 0) { lit3 += 1; } }
        }
        var files = {};
        for (var y4 = 0; y4 < imgH; ++y4) {
            for (var x4 = 0; x4 < imgW; ++x4) { if (grid[y4][x4].file) { files[grid[y4][x4].file] = 1; } }
        }
        var tiles3 = {};
        for (var y4 = 0; y4 < imgH; ++y4) {
            for (var x4 = 0; x4 < imgW; ++x4) {
                if (grid[y4][x4].file) { files[grid[y4][x4].file] = 1; }
                tiles3[grid[y4][x4].file + ":" + grid[y4][x4].tile] = 1;
            }
        }
        // the word, not just the box: a border alone is a handful of tiles, the
        // four letters of "SELL" plus the frame are dozens
        t("the Sell button shows the word, not just its box",
          sell >= 0 && lit3 / (imgW * imgH) > 0.12 && Object.keys(tiles3).length >= 20,
          imgW + "x" + imgH + ", " + Math.round(100 * lit3 / (imgW * imgH)) + "% lit, " +
          Object.keys(tiles3).length + " distinct tiles from " +
          Object.keys(files).length + " blocks");
        selectBlock(man.portrait.block);
        $("report").textContent = r.lines.join("\n");
        $("selftest").textContent = L.join("\n") + "\n" + pass + " passed, " + fail + " failed";
        $("selftest").className = fail ? "bad" : "good";
        return Promise.resolve(fail === 0);
    }

    /// ---------------------------------------------------------------------
    /// colour-indexed PNG export / import
    ///
    /// Export writes a real 16-colour indexed PNG (colour type 3): the palette
    /// is the game's own colours in tile-value order, and each pixel byte is the
    /// tile value itself, so the file round-trips exactly rather than going
    /// through a lossy colour match. Value 0 (transparent in the game) is given
    /// a magenta sentinel because value 1 is also black and the two would
    /// otherwise be indistinguishable in an editor.
    /// ---------------------------------------------------------------------
    var CRC_TABLE = (function ()
    {
        var t = new Uint32Array(256);
        for (var n = 0; n < 256; ++n) {
            var c = n;
            for (var k = 0; k < 8; ++k) { c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); }
            t[n] = c >>> 0;
        }
        return t;
    }());

    function crc32(bytes)
    {
        var c = 0xFFFFFFFF;
        for (var i = 0; i < bytes.length; ++i) { c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8); }
        return (c ^ 0xFFFFFFFF) >>> 0;
    }

    function adler32(bytes)
    {
        var a = 1, b = 0;
        for (var i = 0; i < bytes.length; ++i) { a = (a + bytes[i]) % 65521; b = (b + a) % 65521; }
        return ((b << 16) | a) >>> 0;
    }

    /// zlib stream using stored (uncompressed) deflate blocks: valid, and avoids
    /// needing a deflater. Files are small enough that this is fine.
    function zlibStored(data)
    {
        var out = [0x78, 0x01];
        var off = 0;
        while (off < data.length) {
            var n = Math.min(0xFFFF, data.length - off);
            var last = (off + n >= data.length) ? 1 : 0;
            out.push(last);
            out.push(n & 0xFF, (n >> 8) & 0xFF, (~n) & 0xFF, ((~n) >> 8) & 0xFF);
            for (var i = 0; i < n; ++i) { out.push(data[off + i]); }
            off += n;
        }
        if (data.length === 0) { out.push(1, 0, 0, 0xFF, 0xFF); }
        var a = adler32(data);
        out.push((a >>> 24) & 0xFF, (a >>> 16) & 0xFF, (a >>> 8) & 0xFF, a & 0xFF);
        return new Uint8Array(out);
    }

    function chunk(type, data)
    {
        var t = [];
        for (var i = 0; i < type.length; ++i) { t.push(type.charCodeAt(i)); }
        var len = data.length;
        var head = new Uint8Array(4 + 4 + 4 + data.length);
        head[0] = (len >>> 24) & 0xFF; head[1] = (len >>> 16) & 0xFF;
        head[2] = (len >>> 8) & 0xFF; head[3] = len & 0xFF;
        head.set(new Uint8Array(t), 4);
        head.set(data, 8);
        /// CRC covers the type and the data only - not the four placeholder
        /// CRC bytes that sit at the end of this buffer
        var crc = crc32(head.subarray(4, 8 + len));
        head[4 + 4 + data.length] = (crc >>> 24) & 0xFF;
        head[5 + 4 + data.length] = (crc >>> 16) & 0xFF;
        head[6 + 4 + data.length] = (crc >>> 8) & 0xFF;
        head[7 + 4 + data.length] = crc & 0xFF;
        return head;
    }

    var SENTINEL = [255, 0, 255];

    function exportPalette()
    {
        // 16 entries in tile-value order; index 0 replaced by the sentinel
        var p = paletteOf(palBits, paletteScene() || "lana") || [];
        var out = [];
        for (var v = 0; v < 16; ++v) {
            var c = v === 0 ? SENTINEL : (p[v] || [0, 0, 0]);
            out.push(c[0], c[1], c[2]);
        }
        return out;
    }

    function buildIndexedPNG()
    {
        if (!grid) { return null; }
        var W = imgW, H = imgH;
        var raw = new Uint8Array(H * (W + 1));
        for (var y = 0; y < H; ++y) {
            raw[y * (W + 1)] = 0;                    // filter type 0 (none)
            for (var x = 0; x < W; ++x) {
                raw[y * (W + 1) + 1 + x] = grid[y][x].value & 0xFF;
            }
        }
        var plte = new Uint8Array(exportPalette());
        var ihdr = new Uint8Array(13);
        ihdr[0] = (W >>> 24) & 0xFF; ihdr[1] = (W >>> 16) & 0xFF; ihdr[2] = (W >>> 8) & 0xFF; ihdr[3] = W & 0xFF;
        ihdr[4] = (H >>> 24) & 0xFF; ihdr[5] = (H >>> 16) & 0xFF; ihdr[6] = (H >>> 8) & 0xFF; ihdr[7] = H & 0xFF;
        ihdr[8] = 8;        // bit depth
        ihdr[9] = 3;        // colour type: indexed
        ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
        var parts = [
            new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
            chunk("IHDR", ihdr),
            chunk("PLTE", plte),
            chunk("IDAT", zlibStored(raw)),
            chunk("IEND", new Uint8Array(0))
        ];
        var total = 0;
        parts.forEach(function (p) { total += p.length; });
        var out = new Uint8Array(total), o = 0;
        parts.forEach(function (p) { out.set(p, o); o += p.length; });
        return out;
    }

    /// ---------------------------------------------------------------------
    /// A picture PNG: the colours the console would really show, one per pixel,
    /// using each cell's OWN palette bits. This is what "export the title screen"
    /// should mean. The indexed format below is a different thing - a tile-value
    /// map for lossless round-tripping - and it only means anything when the view
    /// is drawn from one 16-colour palette. Exporting a title screen background,
    /// which spans six blocks and most of the palettes, as a 16-colour tile-value
    /// map is exactly why it came out garbled.
    /// ---------------------------------------------------------------------
    function paletteCache()
    {
        var cache = {}, pscene = paletteScene() || "lana";
        return function (pb) {
            if (!(pb in cache)) { cache[pb] = paletteOf(pb, pscene); }
            return cache[pb];
        };
    }

    function viewPalettes()
    {
        var seen = {};
        for (var y = 0; y < imgH; ++y) {
            for (var x = 0; x < imgW; ++x) { if (grid[y][x].file) { seen[grid[y][x].palbits] = 1; } }
        }
        return Object.keys(seen).map(Number);
    }

    function buildPicturePNG()
    {
        if (!grid) { return null; }
        var W = imgW, H = imgH, pal = paletteCache(), bd = backdropRGB();
        var raw = new Uint8Array(H * (1 + W * 3));
        for (var y = 0; y < H; ++y) {
            raw[y * (1 + W * 3)] = 0;                    // filter type 0 (none)
            for (var x = 0; x < W; ++x) {
                var c = grid[y][x], o = y * (1 + W * 3) + 1 + x * 3;
                var rgb = (!c.file || c.value === 0) ? bd : (pal(c.palbits) || [])[c.value];
                if (!rgb) { rgb = [34, 34, 34]; }
                raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2];
            }
        }
        var ihdr = new Uint8Array(13);
        ihdr[0] = (W >>> 24) & 0xFF; ihdr[1] = (W >>> 16) & 0xFF;
        ihdr[2] = (W >>> 8) & 0xFF; ihdr[3] = W & 0xFF;
        ihdr[4] = (H >>> 24) & 0xFF; ihdr[5] = (H >>> 16) & 0xFF;
        ihdr[6] = (H >>> 8) & 0xFF; ihdr[7] = H & 0xFF;
        ihdr[8] = 8; ihdr[9] = 2;                        // bit depth 8, truecolour
        var parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
                     chunk("IHDR", ihdr),
                     chunk("IDAT", zlibStored(raw)),
                     chunk("IEND", new Uint8Array(0))];
        var total = 0; parts.forEach(function (p) { total += p.length; });
        var out = new Uint8Array(total), o = 0;
        parts.forEach(function (p) { out.set(p, o); o += p.length; });
        return out;
    }

    function download(bytes, name)
    {
        var blob = new Blob([bytes], { type: "image/png" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    function exportPNG()
    {
        if (!grid) { setStatus("nothing to export"); return; }
        var bytes = buildPicturePNG();
        if (!bytes) { setStatus("nothing to export"); return; }
        download(bytes, viewName() + "_" + imgW + "x" + imgH + ".png");
        setStatus("exported the picture as the console draws it, " + imgW + "x" + imgH +
                  " (" + viewPalettes().length + " palettes)");
    }

    function exportValuesPNG()
    {
        var bytes = buildIndexedPNG();
        if (!bytes) { setStatus("nothing to export"); return; }
        download(bytes, viewName() + "_" + imgW + "x" + imgH + "_tilevalues.png");
        var n = viewPalettes().length;
        setStatus("exported a tile-value map (one index per pixel, for importing back)" +
                  (n > 1 ? "  -  WARNING: this view uses " + n + " palettes, so the map " +
                   "flattens them to 16 colours and will not look right as a picture" : ""));
    }

    function viewName()
    {
        if (curAsset) { return (curAsset.group + " " + curAsset.name).replace(/\W+/g, "_"); }
        var b = curBlock != null ? byFile[curBlock] : null;
        return b ? "block_" + hex(b.file) : "view";
    }

    function importValues(values, W, H)
    {
        // map imported pixels onto the current view; a whole-multiple image is
        // accepted and reduced by nearest neighbour
        if (W !== imgW || H !== imgH) {
            if (W % imgW || H % imgH) {
                setStatus("image is " + W + "x" + H + "; expected " + imgW + "x" + imgH +
                          " or a whole multiple of it");
                return false;
            }
            var sx = W / imgW, sy = H / imgH;
            var small = new Uint8Array(imgW * imgH);
            for (var y = 0; y < imgH; ++y) {
                for (var x = 0; x < imgW; ++x) { small[y * imgW + x] = values[(y * sy) * W + (x * sx)]; }
            }
            values = small;
        }
        // A tile drawn in several cells has one copy of its bytes, so an image
        // that wants those cells to look different cannot be made to. Resolve
        // every cell that shares a stored tile position to ONE value - the one
        // the image asks for most - and report the fights instead of letting the
        // last pixel written silently win.
        var groups = {}, order = [];
        for (var yy = 0; yy < imgH; ++yy) {
            for (var xx = 0; xx < imgW; ++xx) {
                var c = grid[yy][xx];
                if (!c.file) { continue; }
                var k = tileKey(c) + ":" + c.sy + "," + c.sx;
                if (!groups[k]) { groups[k] = { cells: [], votes: {} }; order.push(k); }
                var v = values[yy * imgW + xx] & 0xF;
                groups[k].cells.push([xx, yy]);
                groups[k].votes[v] = (groups[k].votes[v] || 0) + 1;
            }
        }
        beginStroke();
        var changed = 0, conflicts = 0, fight = [];
        order.forEach(function (k) {
            var g = groups[k], best = null, bestn = -1;
            for (var v in g.votes) {
                if (g.votes[v] > bestn) { bestn = g.votes[v]; best = +v; }
            }
            if (Object.keys(g.votes).length > 1)
            {
                conflicts += 1;
                if (fight.length < 4) { fight.push(k.split(":").pop() + " x" + g.votes[best]); }
            }
            g.cells.forEach(function (xy) {
                if (grid[xy[1]][xy[0]].value !== best && setValue(xy[0], xy[1], best))
                { changed += 1; }
            });
        });
        endStroke();
        redraw();
        setStatus(changed + " pixels changed" +
                  (conflicts ? "  -  " + conflicts + " tiles are drawn in more than one " +
                   "cell and the image asked for different pixels there (" +
                   fight.join(", ") + "); the most common value was used" : ""));
        return conflicts === 0;
    }

    function importPNG(file)
    {
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
            URL.revokeObjectURL(url);
            var cv = document.createElement("canvas");
            cv.width = img.width; cv.height = img.height;
            var cx = cv.getContext("2d");
            cx.drawImage(img, 0, 0);
            var d = cx.getImageData(0, 0, cv.width, cv.height).data;
            var pal = exportPalette();
            var lookup = {};
            for (var v = 0; v < 16; ++v) {
                lookup[pal[3 * v] + "," + pal[3 * v + 1] + "," + pal[3 * v + 2]] = v;
            }
            // Which kind of PNG is this? A tile-value map written by the editor
            // uses exactly those 16 entries (value 0 is the magenta sentinel), so
            // if nearly every pixel is one of them, read it as values. Anything
            // else - a picture exported from the editor, a screenshot, a scan -
            // is matched against the palette the pixel's OWN cell is drawn with,
            // which is the only way a multi-palette view comes back right.
            var exact = 0;
            for (var i = 0; i < cv.width * cv.height; ++i) {
                if (d[i * 4 + 3] === 0) { exact += 1; continue; }
                if ((d[i * 4] + "," + d[i * 4 + 1] + "," + d[i * 4 + 2]) in lookup) { exact += 1; }
            }
            var asValues = exact >= 0.9 * cv.width * cv.height;
            var values = new Uint8Array(cv.width * cv.height);
            var guessed = 0, sx = cv.width / imgW, sy = cv.height / imgH;
            var cellPal = paletteCache();
            for (var p = 0; p < cv.width * cv.height; ++p) {
                var r = d[p * 4], g = d[p * 4 + 1], b = d[p * 4 + 2], a = d[p * 4 + 3];
                if (asValues) {
                    if (a === 0) { values[p] = 0; continue; }
                    var key = r + "," + g + "," + b;
                    if (key in lookup) { values[p] = lookup[key]; continue; }
                    values[p] = nearest(r, g, b, pal, 16); guessed += 1;
                    continue;
                }
                // picture: nearest value in that cell's own 16 colours
                var gx = Math.floor((p % cv.width) / (sx || 1));
                var gy = Math.floor(Math.floor(p / cv.width) / (sy || 1));
                var c = (gy < imgH && gx < imgW) ? grid[gy][gx] : null;
                var set = (c && c.file && cellPal(c.palbits)) || null;
                if (!set) { values[p] = 0; continue; }
                if (a === 0) { values[p] = 0; continue; }
                var flat = [];
                for (var q = 0; q < 16; ++q) { flat.push(set[q][0], set[q][1], set[q][2]); }
                var nv = nearest(r, g, b, flat, 16);
                values[p] = nv;
                if (set[nv][0] !== r || set[nv][1] !== g || set[nv][2] !== b) { guessed += 1; }
            }
            if (!importValues(values, cv.width, cv.height)) { return; }
            setStatus("imported as " + (asValues ? "a tile-value map" : "a picture") +
                      (guessed ? "  -  " + guessed + " pixels were not an exact palette " +
                       "colour and were snapped to the nearest one" : ""));
        };
        img.onerror = function () { URL.revokeObjectURL(url); setStatus("could not read that image"); };
        img.src = url;
    }

    function nearest(r, g, b, flat, n)
    {
        var best = 0, bd = 1 << 30;
        for (var v = 0; v < n; ++v) {
            var dr = r - flat[3 * v], dg = g - flat[3 * v + 1], db = b - flat[3 * v + 2];
            var dd = dr * dr + dg * dg + db * db;
            if (dd < bd) { bd = dd; best = v; }
        }
        return best;
    }

    /// ---------------------------------------------------------------------
    function boot()
    {
        canvas = $("c");
        return fetch("manifest.json").then(function (r) {
            if (!r.ok) { throw new Error("manifest.json " + r.status); }
            return r.json();
        })
        .then(function (m) {
            man = m;
            romName = m.rom;
            blocks = m.blocks;
            blocks.forEach(function (b) { byFile[b.file] = b; });
            /// neutral default: every block, generic atlas view, the first block
            /// in the ROM. Nothing about the landing state favours one screen.
            curBlock = blocks.length ? blocks[0].file : null;
            view = "atlas";
            var b0 = byFile[curBlock];
            var w0 = b0 && b0.where && b0.where[0];
            if (w0 && w0.palbits != null) { palBits = w0.palbits; }

            /// shareable state: ?scope=practice&view=layer&block=ec5c&zoom=6
            var q = {};
            location.search.replace(/^\?/, "").split("&").forEach(function (kv) {
                var p2 = kv.split("=");
                if (p2.length === 2) { q[p2[0]] = decodeURIComponent(p2[1]); }
            });
            if (q.scope && (q.scope === "all" || man.scenes.some(function (s) { return s.name === q.scope; }))) {
                scope = q.scope;
            }
            if (q.zoom) { zoom = +q.zoom; }
            if (q.block) {
                var wantBlock = parseInt(q.block, 16);
                if (byFile[wantBlock]) { curBlock = wantBlock; }
            }
            if (q.view && viewAllowed(q.view)) { view = q.view; }

            renderScopeSelect();
            ensureBlockInScope();
            renderPalSelect();
            renderPalette();
            renderBlockList();
            renderThingSelect();
            syncBlockControls();
            drawPlaceholder("Load a ROM to paint \u2014 the list on the left names everything the game draws");

            $("scope").onchange = function () {
                scope = $("scope").value;
                renderBlockList();
                ensureBlockInScope();
                syncBlockControls();
                rebuild();
            };
            $("view").onchange = function () { view = $("view").value; syncBlockControls(); rebuild(); };
            $("thing").onchange = function () {
            var i = parseInt($("thing").value, 10) || 0;
            var a = assetList()[i];
            // remember what this browser was last editing, so a reload does not
            // throw the work away
            if (a) {
                try {
                    window.localStorage.setItem("mwgfx.thing", a.group + "\u0000" + a.name);
                } catch (e) { /* storage unavailable: the picker still works */ }
            }
            selectAsset(i);
        };
            $("frame").onchange = function () {
                frameIdx = parseInt($("frame").value, 10) || 0;
                syncBlockControls();
                rebuild();
            };
            $("pal").onchange = function () { palBits = +$("pal").value; renderPalette(); rebuild(); };
            $("screen").onchange = function () {
                screenChoice = $("screen").value;
                renderPalette();
                rebuild();
            };
            $("transp").onchange = function () { transpMode = $("transp").value; redraw(); };
            $("exportpng").onclick = exportPNG;
            $("exportvalues").onclick = exportValuesPNG;
            $("importpng").onclick = function () { $("pngfile").click(); };
            $("pngfile").onchange = function (ev) {
                var f = ev.target.files[0];
                if (f) { importPNG(f); }
                ev.target.value = "";
            };
            $("tool").onchange = function () { tool = $("tool").value; };
            $("zoom").onchange = function () { zoom = +$("zoom").value; redraw(); };
            $("undo").onclick = undo;
            $("redo").onclick = redo;
            $("revert").onclick = revertBlock;
            $("export").onclick = exportROM;
            $("forceexport").onclick = function () {
                var r = buildROM();
                $("report").textContent = "FORCED DOWNLOAD - these checks did not pass:\n" +
                                          r.lines.join("\n");
                downloadROM(r);
            };
            /// Ctrl+Z / Ctrl+Shift+Z (and Ctrl+Y) for undo and redo, as in every
            /// other editor. Ignored while typing in a field.
            window.addEventListener("keydown", function (e) {
                var tag = (e.target && e.target.tagName || "").toLowerCase();
                if (tag === "input" || tag === "textarea" || tag === "select") { return; }
                if (!(e.ctrlKey || e.metaKey)) { return; }
                var k = e.key.toLowerCase();
                if (k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
                else if ((k === "z" && e.shiftKey) || k === "y") { e.preventDefault(); redo(); }
            });
            $("romfile").onchange = onRomFile;
            $("loadrom").onclick = function () { $("romfile").click(); };
            $("forgetrom").onclick = function () { idbForget(); };

            canvas.addEventListener("contextmenu", function (e) { e.preventDefault(); });
            canvas.addEventListener("pointerdown", onPointerDown);
            /// one move handler on window: canvas events bubble here, and with
            /// pointer capture the moves keep arriving even off the canvas
            window.addEventListener("pointermove", onPointerMove);
            window.addEventListener("pointerup", onPointerUp);
            window.addEventListener("pointercancel", onPointerUp);

            return tryFetchRom().then(function (hit) {
                if (hit) { return hit; }
                return idbLoad(man.rom);
            }).then(function (res) {
                if (!res) { setStatus("load a ROM"); return null; }
                adoptROM(res.bytes, res.name, res.source);
                if (/[?&]pngb64=1/.test(location.search)) {
                    selectBlock(man.portrait.block);
                    view = "region";
                    syncBlockControls();
                    rebuild();
                    var pb = buildIndexedPNG();
                    var bin = "";
                    for (var bi = 0; bi < pb.length; ++bi) { bin += String.fromCharCode(pb[bi]); }
                    $("report").textContent = "PNG_B64 " + btoa(bin);
                }
                if (/[?&]autotest=1/.test(location.search)) { return runEditTest(); }
                return null;
            });
        })
        .catch(function (e) {
            $("selftest").textContent = "boot failed: " + e.message +
                "\n" + String(e.stack || "").split("\n").slice(0, 4).join("\n");
            $("selftest").className = "bad";
        });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot);
    } else {
        boot();
    }

    return { selfTest: selfTest, runEditTest: runEditTest, exportROM: exportROM };
})();
