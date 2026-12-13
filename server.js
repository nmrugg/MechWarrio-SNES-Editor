#!/usr/bin/env node
/// server.js - static file server for the MechWarrior graphics editor.
///
///   node server.js                 -> http://localhost:8080/
///   node server.js --port 9000
///
/// Serves this folder and nothing else. Paths that try to leave it are refused.
/// The editor does not need the ROM to be served: it loads it from your machine
/// with the "Load ROM" button, and remembers it in the browser afterwards.

"use strict";

var http = require("http");
var fs = require("fs");
var p = require("path");
var url = require("url");

function getFlag(longName, shortName)
{
    var argv = process.argv.slice(2);
    for (var i = 0; i < argv.length; ++i) {
        if (argv[i] === longName || argv[i] === shortName) { return argv[i + 1]; }
        if (argv[i].indexOf(longName + "=") === 0) { return argv[i].split("=")[1]; }
    }
}

var DIR = __dirname;
var PORT = Number(getFlag("--port", "-p") || 8080);

var MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/vnd.microsoft.icon",
    ".md": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".sfc": "application/octet-stream",
    ".smc": "application/octet-stream",
    ".bin": "application/octet-stream"
};

function notFound(res)
{
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found\n");
}

function sendFile(res, filename)
{
    fs.readFile(filename, function (err, buf) {
        if (err) { return notFound(res); }
        res.writeHead(200, {
            "Content-Type": MIME[p.extname(filename).toLowerCase()] || "application/octet-stream",
            "Content-Length": buf.length,
            "Cache-Control": "no-cache"
        });
        res.end(buf);
    });
}

http.createServer(function (req, res)
{
    var uri;
    var target;
    var rel;

    try {
        uri = decodeURIComponent(url.parse(req.url).pathname);
    } catch (e) {
        return notFound(res);
    }

    target = p.join(DIR, uri);
    rel = p.relative(DIR, target);

    /// refuse anything that resolves outside this folder
    if (rel === ".." || rel.indexOf(".." + p.sep) === 0 || p.isAbsolute(rel)) {
        return notFound(res);
    }

    fs.stat(target, function (err, st) {
        if (!err && st.isDirectory()) {
            return sendFile(res, p.join(target, "index.html"));
        }
        sendFile(res, target);
    });
}).listen(PORT, function ()
{
    console.log("serving " + DIR);
    console.log("editor: http://localhost:" + PORT + "/");
});
