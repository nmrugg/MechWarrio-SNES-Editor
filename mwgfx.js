/// mwgfx.js - block codec and PPU model for MechWarrior (USA) graphics.
///
/// The format and the rendering model were read back from the running game, so
/// the constants here are measured rather than assumed. See README.md.
/// Loads in the browser and in Node (module.exports at the bottom).

var MW = (function ()
{
    "use strict";

    function bitlen(n)
    {
        /// n >= 0
        return n <= 0 ? 0 : 32 - Math.clz32(n);
    }

    /// ----------------------------------------------------------------------
    /// Bit reader: models $ACFC.
    /// Refill is `LDA [$BA],Y` then `XBA`, bits pop MSB-first via `ASL $C6`,
    /// so a 16-bit buffer is loaded as (lo<<8)|hi and bit 15 comes out first.
    /// ----------------------------------------------------------------------
    function BitStream(d, pos)
    {
        this.d = d;
        this.pos = pos;
        this.buf = 0;
        this.cnt = -1;
    }

    BitStream.prototype.bit = function ()
    {
        if (this.cnt < 0) {
            var lo = this.d[this.pos], hi = this.d[this.pos + 1];
            this.pos += 2;
            this.buf = ((lo << 8) | hi) & 0xFFFF;
            this.cnt = 15;
        }
        var b = (this.buf >> 15) & 1;
        this.buf = (this.buf << 1) & 0xFFFF;
        this.cnt -= 1;
        return b;
    };

    BitStream.prototype.gamma = function ()
    {
        var a = 1;
        for (;;) {
            if (this.bit()) {
                return a;
            }
            a = ((a << 1) | this.bit()) & 0xFFFF;
        }
    };

    BitStream.prototype.get = function (n)
    {
        var v = 0;
        for (var i = 0; i < n; ++i) {
            v = ((v << 1) | this.bit()) & 0xFFFF;
        }
        return v;
    };

    /// ----------------------------------------------------------------------
    /// Decoder. Header:
    ///   word @0 outLen | word @2 (compressed-4) | word @4 (bitstream start-4)
    /// Literals always begin at offset +6. Two independent cursors: the
    /// bitstream and the literal bytes do NOT share a pointer.
    /// ----------------------------------------------------------------------
    function decodeBlock(rom, src)
    {
        var outLen = rom[src] | (rom[src + 1] << 8);
        var srcEnd = (rom[src + 2] | (rom[src + 3] << 8)) + 4;
        var bitOff = (rom[src + 4] | (rom[src + 5] << 8)) + 4;

        var bs = new BitStream(rom, src + bitOff);
        var lit = src + 6;
        var out = new Uint8Array(outLen);
        var o = 0;
        var stats = { literals: 0, litBytes: 0, refs: 0, refBytes: 0 };

        while (o < outLen) {
            if (bs.bit() === 0) {
                var n = bs.gamma();
                var take = Math.min(n, outLen - o);
                for (var i = 0; i < take; ++i) {
                    out[o + i] = rom[lit + i];
                }
                lit += take;
                o += take;
                stats.literals += 1;
                stats.litBytes += take;
            } else {
                var pos = o;
                var v = bs.get(bitlen(pos));
                var ln = bs.gamma() + 2;
                if (v >= pos) {
                    throw new Error("back-ref source " + v + " >= position " + pos + " at " + src.toString(16));
                }
                var t2 = Math.min(ln, outLen - o);
                for (var j = 0; j < t2; ++j) {
                    out[o + j] = out[v + j];
                }
                o += t2;
                stats.refs += 1;
                stats.refBytes += t2;
            }
        }
        return { payload: out, srcEnd: srcEnd, stats: stats };
    }

    function headerOf(rom, off)
    {
        return {
            outLen: rom[off] | (rom[off + 1] << 8),
            budget: (rom[off + 2] | (rom[off + 3] << 8)) + 4,
            bitOff: (rom[off + 4] | (rom[off + 5] << 8)) + 4
        };
    }

    /// ----------------------------------------------------------------------
    /// Encoder. Exact bit costs, verified against the game's decoder:
    ///   literal run of n : 1 + gcost(n) + 8n
    ///   back-ref at pos  : 1 + bit_length(pos) + gcost(L-2)   for L >= 3
    /// ----------------------------------------------------------------------
    function gcost(n)
    {
        return 2 * (bitlen(n) - 1) + 1;
    }

    function gammaBits(n)
    {
        var bits = [], k = bitlen(n) - 1;
        for (var j = 0; j < k; ++j) {
            bits.push(0);
            bits.push((n >> (k - 1 - j)) & 1);
        }
        bits.push(1);
        return bits;
    }

    function matchArrays(payload, minlen, limit, maxml)
    {
        var n = payload.length, ML = new Int32Array(n), SRC = new Int32Array(n);
        var first = new Map();
        var hardcap = maxml == null ? 0x7FFFFFFF : maxml;
        for (var s = 0; s < n; ++s) {
            var key = payload.subarray(s, s + minlen);
            if (key.length < minlen) {
                break;
            }
            var ck = key.join(",");
            var cands = first.get(ck);
            var best = 0, bsrc = 0;
            if (cands) {
                var from = limit && cands.length > limit ? cands.length - limit : 0;
                for (var ci = from; ci < cands.length; ++ci) {
                    var srci = cands[ci], L = minlen;
                    while (s + L < n && L < hardcap && payload[srci + L] === payload[s + L]) {
                        ++L;
                    }
                    if (L > best) {
                        best = L; bsrc = srci;
                    }
                    if (best >= hardcap) {
                        break;
                    }
                }
            }
            ML[s] = best; SRC[s] = bsrc;
            if (!cands) {
                first.set(ck, [s]);
            } else {
                cands.push(s);
            }
        }
        return { ML: ML, SRC: SRC };
    }

    function optimalParse(payload, minlen, maxrun, maxml, limit)
    {
        minlen = minlen || 3;
        maxrun = maxrun || 4096;
        var n = payload.length;
        var mm = matchArrays(payload, minlen, limit, maxml);
        var ML = mm.ML, SRC = mm.SRC;
        var INF = Infinity;
        var f = new Float64Array(n + 1);
        var back = new Array(n + 1);
        f[0] = 0;
        for (var i = 1; i <= n; ++i) {
            f[i] = INF;
        }
        for (var s = 0; s < n; ++s) {
            if (f[s] === INF) {
                continue;
            }
            var top = Math.min(maxrun, n - s);
            for (var ln = 1; ln <= top; ++ln) {
                var c = f[s] + 1 + gcost(ln) + 8 * ln;
                if (c < f[s + ln]) {
                    f[s + ln] = c;
                    back[s + ln] = ["lit", s, ln, 0];
                }
            }
            if (ML[s] >= minlen) {
                var top2 = Math.min(ML[s], n - s);
                for (var L = minlen; L <= top2; ++L) {
                    var c2 = f[s] + 1 + bitlen(s) + gcost(L - 2);
                    if (c2 < f[s + L]) {
                        f[s + L] = c2;
                        back[s + L] = ["ref", s, L, SRC[s]];
                    }
                }
            }
        }
        var ops = [], i2 = n;
        while (i2 > 0) {
            var b = back[i2];
            if (!b) {
                throw new Error("no parse");
            }
            ops.push(b);
            i2 = b[1];
        }
        ops.reverse();
        return { cost: f[n], ops: ops };
    }

    function packBits(bits)
    {
        var out = new Uint8Array(Math.ceil(bits.length / 16) * 2);
        for (var i = 0; i < bits.length; ++i) {
            if (!bits[i]) {
                continue;
            }
            var w = Math.floor(i / 16), within = i % 16;
            out[w * 2 + Math.floor(within / 8)] |= 1 << (7 - (within % 8));
        }
        return out;
    }

    function encodeBlock(payload, opts)
    {
        opts = opts || {};
        var minlen = 3, maxrun = 4096, maxml = null, limit = null;
        if (opts.fast) {
            maxrun = 256; maxml = 256; limit = 48;
        }
        if (opts.maxrun) { maxrun = opts.maxrun; }
        if (opts.maxml) { maxml = opts.maxml; }
        if (opts.limit) { limit = opts.limit; }

        var ops = opts.ops ? opts.ops : optimalParse(payload, minlen, maxrun, maxml, limit).ops;
        var bits = [], lits = [];
        for (var i = 0; i < ops.length; ++i) {
            var op = ops[i], kind = op[0], s = op[1], ln = op[2];
            if (kind === "lit") {
                bits.push(0);
                bits = bits.concat(gammaBits(ln));
                for (var j = 0; j < ln; ++j) {
                    lits.push(payload[s + j]);
                }
            } else {
                var src = op[3];
                bits.push(1);
                var nb = bitlen(s);
                for (var b = nb - 1; b >= 0; --b) {
                    bits.push((src >> b) & 1);
                }
                bits = bits.concat(gammaBits(ln - 2));
            }
        }
        var body = packBits(bits);
        var bitOff = 6 + lits.length;
        var total = 6 + lits.length + body.length;
        var out = new Uint8Array(total);
        out[0] = payload.length & 0xFF; out[1] = payload.length >> 8;
        out[2] = (total - 4) & 0xFF; out[3] = (total - 4) >> 8;
        out[4] = (bitOff - 4) & 0xFF; out[5] = (bitOff - 4) >> 8;
        for (var k = 0; k < lits.length; ++k) {
            out[6 + k] = lits[k];
        }
        out.set(body, 6 + lits.length);
        return out;
    }

    /// ----------------------------------------------------------------------
    /// Patch in place, preserving the block chain.
    /// next_block = base + (header word @2) + 4, so that word MUST stay the
    /// same; the tail of the budget is padded with original bytes that the
    /// decoder never reaches.
    /// ----------------------------------------------------------------------
    function patchBlock(rom, off, newPayload, opts)
    {
        var old = decodeBlock(rom, off);
        var budget = headerOf(rom, off).budget;
        var enc = encodeBlock(newPayload, opts);
        if (enc.length > budget) {
            throw new Error("re-encode " + enc.length + " > budget " + budget +
                            " - cannot patch block " + off.toString(16) + " in place");
        }
        var out = new Uint8Array(rom);
        out.set(enc, off);
        /// pad the rest of the budget with the original (never-reached) bytes
        for (var i = enc.length; i < budget; ++i) {
            out[off + i] = rom[off + i];
        }
        out[off] = newPayload.length & 0xFF;
        out[off + 1] = newPayload.length >> 8;
        out[off + 2] = (budget - 4) & 0xFF;
        out[off + 3] = (budget - 4) >> 8;
        out[off + 4] = enc[4];
        out[off + 5] = enc[5];
        return { rom: out, encoded: enc.length, budget: budget, pad: budget - enc.length,
                 oldLen: old.payload.length };
    }

    /// ----------------------------------------------------------------------
    /// 4bpp 8x8 tile, VRAM byte order (verified on the console):
    ///   row y: byte[2y]=plane0, byte[2y+1]=plane1,
    ///          byte[16+2y]=plane2, byte[17+2y]=plane3
    ///   bit 7 of each byte is the LEFTMOST pixel
    /// ----------------------------------------------------------------------
    function decodeTile(buf, tileIndex)
    {
        var b = tileIndex * 32, rows = [];
        for (var y = 0; y < 8; ++y) {
            var p0 = buf[b + 2 * y], p1 = buf[b + 2 * y + 1];
            var p2 = buf[b + 16 + 2 * y], p3 = buf[b + 17 + 2 * y];
            var row = [];
            for (var x = 0; x < 8; ++x) {
                var sh = 7 - x;
                row.push(((p0 >> sh) & 1) | (((p1 >> sh) & 1) << 1) |
                         (((p2 >> sh) & 1) << 2) | (((p3 >> sh) & 1) << 3));
            }
            rows.push(row);
        }
        return rows;
    }

    function encodeTile(rows)
    {
        var out = new Uint8Array(32);
        for (var y = 0; y < 8; ++y) {
            var p0 = 0, p1 = 0, p2 = 0, p3 = 0;
            for (var x = 0; x < 8; ++x) {
                var v = rows[y][x], sh = 7 - x;
                p0 |= (v & 1) << sh;
                p1 |= ((v >> 1) & 1) << sh;
                p2 |= ((v >> 2) & 1) << sh;
                p3 |= ((v >> 3) & 1) << sh;
            }
            out[2 * y] = p0; out[2 * y + 1] = p1;
            out[16 + 2 * y] = p2; out[17 + 2 * y] = p3;
        }
        return out;
    }

    /// CGRAM word -> 8-bit rgb. luna expands 5 bits as (v<<3)|(v>>2),
    /// which is NOT the same as round(v*255/31).
    function cgramRGB(word)
    {
        function e5(v) { return ((v << 3) | (v >> 2)) & 0xFF; }
        return [e5(word & 31), e5((word >> 5) & 31), e5((word >> 10) & 31)];
    }

    /// Nametable word fields. Measured against the emulator, not from docs:
    /// bit 14 is the horizontal flip, and no vertical flip is in use. Bit 13 is
    /// set on most background cells yet has no visible effect. Applying the
    /// documented bit-13-as-hflip rule makes the render disagree badly with the
    /// emulator (9340 wrong pixels on one screen); bit 14 gives 6.
    function ntTile(w) { return w & 0x3FF; }
    function ntPal(w) { return (w >> 10) & 7; }
    function ntFlipH(w) { return (w >> 14) & 1; }
    function ntFlag13(w) { return (w >> 13) & 1; }
    function ntPrio(w) { return (w >> 15) & 1; }

    /// CGRAM index for a pixel: palette bits * 16 + tile value (verified).
    function cgramIndex(palbits, value) { return palbits * 16 + value; }

    function nametableWords(hex)
    {
        var w = new Uint16Array(1024);
        for (var k = 0; k < 1024; ++k) {
            w[k] = parseInt(hex.substr(k * 4, 2), 16) | (parseInt(hex.substr(k * 4 + 2, 2), 16) << 8);
        }
        return w;
    }

    /// FNV-1a 64-bit, hex string. Used to prove the browser and Node produce
    /// byte-identical patched ROMs for the same edit. BigInt keeps the 64-bit
    /// multiply exact; a 1 MB ROM takes tens of ms.
    function hashROM(bytes)
    {
        var MASK = 0xFFFFFFFFFFFFFFFFn;
        var PRIME = 0x100000001b3n;
        var h = 0xcbf29ce484222325n;
        for (var i = 0; i < bytes.length; ++i) {
            h = ((h ^ BigInt(bytes[i])) * PRIME) & MASK;
        }
        var s = h.toString(16);
        while (s.length < 16) { s = "0" + s; }
        return s;
    }

    /// ----------------------------------------------------------------------
    /// Header checksum, LoROM mapheader at $7FC0.
    ///
    ///   $7FDC  checksum, old, 8 bit        $7FDE  its complement, 8 bit
    ///   $7FDD  checksum, new, 8 bit        $7FDF  its complement, 8 bit
    ///   $7FF4  checksum, old, 8 bit
    ///   $7FF5  checksum, new, 16 bit, high byte
    ///   $7FF6  checksum, new, 16 bit, low byte
    ///
    /// The 16-bit value is the sum of every byte in the file with those seven
    /// bytes read as zero. A patcher that changes bytes and leaves the header
    /// alone hands out a file whose header describes some other file: emulators
    /// shrug, flash carts and copiers do not.
    ///
    /// Measured here, not assumed: MechWarrior (USA) ships $7FDC..$7FDF =
    /// 7A D0 85 2F, and the sum of all its bytes is 0x2F85. No standard
    /// combination of range, zeroed fields and byte/word order reproduces the
    /// shipped pair, so the shipped value follows no rule anyone can re-derive.
    /// Recomputing it is therefore a correction, not a restoration - and it
    /// changes the file's hash, which is enough to invalidate every save state
    /// locked to it.
    /// ----------------------------------------------------------------------
    var CK_FIELDS = [0x7FDC, 0x7FDD, 0x7FDE, 0x7FDF, 0x7FF4, 0x7FF5, 0x7FF6];

    function checksumOf(rom)
    {
        var sum = 0, skip = {};
        for (var i = 0; i < CK_FIELDS.length; ++i) { skip[CK_FIELDS[i]] = 1; }
        for (var k = 0; k < rom.length; ++k) {
            if (!skip[k]) { sum = (sum + rom[k]) & 0xFFFF; }
        }
        return sum;
    }

    function fixChecksum(rom)
    {
        var out = new Uint8Array(rom);
        var sum = checksumOf(out);
        var was = (rom[0x7FF5] << 8 | rom[0x7FF6]) >>> 0;
        var c8 = sum & 0xFF;
        out[0x7FDC] = c8;  out[0x7FDD] = c8;
        out[0x7FDE] = (0xFF - c8) & 0xFF; out[0x7FDF] = (0xFF - c8) & 0xFF;
        out[0x7FF4] = c8;
        out[0x7FF5] = (sum >> 8) & 0xFF; out[0x7FF6] = sum & 0xFF;
        return { rom: out, sum: sum, was: was, changed: sum !== was };
    }

    return {
        decodeBlock: decodeBlock,
        encodeBlock: encodeBlock,
        optimalParse: optimalParse,
        patchBlock: patchBlock,
        checksumOf: checksumOf,
        fixChecksum: fixChecksum,
        headerOf: headerOf,
        decodeTile: decodeTile,
        encodeTile: encodeTile,
        cgramRGB: cgramRGB,
        cgramIndex: cgramIndex,
        ntTile: ntTile, ntPal: ntPal, ntFlipH: ntFlipH, ntFlag13: ntFlag13, ntPrio: ntPrio,
        nametableWords: nametableWords,
        hashROM: hashROM,
        bitlen: bitlen
    };
})();

if (typeof module !== "undefined" && module.exports) {
    module.exports = MW;
}
