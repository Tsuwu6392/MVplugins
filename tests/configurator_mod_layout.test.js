"use strict";

// Integration tests for the configurator's two game layouts:
//  - standard: js/plugins.js + js/plugins/
//  - bundled mod-loader: js/game.js + mods/_loader/core.js (no plugins.js);
//    the tool manages mods/local-plugins/mod.json + its js/plugins/ folder.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const test = require("node:test");

const SCRIPT = path.join(__dirname, "..", "plugin_configurator.js");
const RENAMES = path.join(__dirname, "..", "renamed-plugins.json");

function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
}

// Copies the configurator into a temp dir so profiles.json / syncedFiles stay
// out of the repo and out of the user's real profiles.
function makeToolDir(tmp) {
    const toolDir = path.join(tmp, "tool");
    fs.mkdirSync(toolDir, { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(toolDir, "plugin_configurator.js"));
    fs.copyFileSync(RENAMES, path.join(toolDir, "renamed-plugins.json"));
    return toolDir;
}

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.on("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

async function startConfigurator(toolDir, args) {
    const port = await freePort();
    const child = spawn(
        process.execPath,
        [path.join(toolDir, "plugin_configurator.js"), ...args, String(port)],
        { stdio: ["ignore", "pipe", "pipe"] }
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("server did not start: " + out + err)), 5000);
        const check = () => {
            if (out.includes("running at")) {
                clearTimeout(timer);
                resolve();
            }
        };
        child.stdout.on("data", check);
        child.on("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`server exited ${code}: ${out}${err}`));
        });
    });
    const base = `http://127.0.0.1:${port}`;
    const request = async (method, urlPath, body) => {
        const res = await fetch(base + urlPath, {
            method,
            headers: body ? { "Content-Type": "application/json" } : undefined,
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* HTML page */ }
        return { status: res.status, text, json };
    };
    const stop = () => new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
    });
    return { request, stop };
}

const SAMPLE_PLUGIN = `/*:
 * @plugindesc Sample plugin
 * @author test
 *
 * @param SomeParam
 * @text Some Param
 * @type string
 * @default hello
 */
`;

function makeBundledGame(tmp) {
    const gameRoot = path.join(tmp, "game_data");
    write(path.join(gameRoot, "index.html"), "<html><head><title>Bundled</title></head><body></body></html>");
    write(path.join(gameRoot, "js", "game.js"), "//#region js/game.js\nvar fixture = true;\n");
    write(path.join(gameRoot, "mods", "_loader", "core.js"), "// fixture loader\n");
    write(path.join(gameRoot, "mods", "mods.json"), JSON.stringify({ order: ["en-translation"], disabled: [] }));
    return gameRoot;
}

test("bundled mod-loader layout: sync, save, preserve, orphan, stale", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-mod-"));
    const toolDir = makeToolDir(tmp);
    const gameRoot = makeBundledGame(tmp);
    const globDir = path.join(tmp, "global-plugins");
    const specDir = path.join(tmp, "game-plugins", "game_data");
    write(path.join(globDir, "CoordDisplay.js"), SAMPLE_PLUGIN);
    write(path.join(globDir, "SecondPlugin.js"), SAMPLE_PLUGIN);
    fs.mkdirSync(specDir, { recursive: true });

    const modDir = path.join(gameRoot, "mods", "local-plugins");
    const manifestPath = path.join(modDir, "mod.json");
    const modPluginsDir = path.join(modDir, "js", "plugins");
    const loadManifest = () => JSON.parse(fs.readFileSync(manifestPath, "utf8"));

    const server = await startConfigurator(toolDir, [gameRoot, globDir, specDir]);
    try {
        // Startup sync: creates the mod manifest skeleton (no entries yet) and
        // copies source files; nothing is enabled until saved.
        assert.deepEqual(fs.existsSync(path.join(gameRoot, "js", "plugins.js")), false);
        const skeleton = loadManifest();
        assert.equal(skeleton.id, "local-plugins");
        assert.equal(skeleton.autoReplacePlugins, false);
        assert.deepEqual(skeleton.plugins, []);
        assert.ok(fs.existsSync(path.join(modPluginsDir, "CoordDisplay.js")));
        assert.ok(fs.existsSync(path.join(modPluginsDir, "SecondPlugin.js")));

        const page = await server.request("GET", "/");
        assert.equal(page.status, 200);
        assert.match(page.text, /"installed":false/);
        assert.match(page.text, /mods\/local-plugins\/mod\.json/);

        // Save enabled with parameters -> explicit loader entry.
        let res = await server.request("POST", "/save-plugin", {
            name: "CoordDisplay",
            status: true,
            parameters: { SomeParam: "world" },
        });
        assert.equal(res.status, 200);
        res = await server.request("POST", "/save-plugin", {
            name: "SecondPlugin",
            status: false,
            parameters: {},
        });
        assert.equal(res.status, 200);
        let manifest = loadManifest();
        assert.equal(manifest.plugins.length, 2);
        assert.deepEqual(manifest.plugins[0], {
            file: "js/plugins/CoordDisplay.js",
            enabled: true,
            parameters: { SomeParam: "world" },
        });
        assert.deepEqual(manifest.plugins[1], {
            file: "js/plugins/SecondPlugin.js",
            enabled: false,
            parameters: {},
        });
        assert.ok(fs.existsSync(manifestPath + ".bak"));

        // Loader-only fields (before/after) survive a save; params merge.
        manifest.plugins[0].after = "CoordDisplay";
        write(manifestPath, JSON.stringify(manifest, null, 2));
        res = await server.request("POST", "/save-plugin", {
            name: "CoordDisplay",
            status: true,
            parameters: { SomeParam: "again" },
        });
        assert.equal(res.status, 200);
        manifest = loadManifest();
        assert.equal(manifest.plugins[0].after, "CoordDisplay");
        assert.equal(manifest.plugins[0].parameters.SomeParam, "again");

        // Orphan cleanup inside the dedicated mod folder.
        write(path.join(modPluginsDir, "Foreign.js"), "// foreign\n");
        const pageOrphan = await server.request("GET", "/");
        assert.match(pageOrphan.text, /Foreign/);
        res = await server.request("POST", "/remove-orphan", { name: "Foreign" });
        assert.equal(res.status, 200);
        assert.equal(res.json.ok, true);
        assert.equal(fs.existsSync(path.join(modPluginsDir, "Foreign.js")), false);

        // Stale cleanup: source file disappears -> sync removes file + entry.
        fs.unlinkSync(path.join(globDir, "SecondPlugin.js"));
        res = await server.request("POST", "/sync");
        assert.equal(res.status, 200);
        assert.equal(res.json.ok, true);
        manifest = loadManifest();
        assert.deepEqual(manifest.plugins.map((p) => p.file), ["js/plugins/CoordDisplay.js"]);
        assert.equal(fs.existsSync(path.join(modPluginsDir, "SecondPlugin.js")), false);
    } finally {
        await server.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("standard layout still uses js/plugins.js", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-std-"));
    const toolDir = makeToolDir(tmp);
    const gameRoot = path.join(tmp, "game");
    write(path.join(gameRoot, "index.html"), "<html><head><title>Std</title></head><body></body></html>");
    write(
        path.join(gameRoot, "js", "plugins.js"),
        "// Generated by RPG Maker.\n// Do not edit this file directly.\nvar $plugins =\n[\n];\n"
    );
    const globDir = path.join(tmp, "global-plugins");
    const specDir = path.join(tmp, "game-plugins", "game");
    write(path.join(globDir, "CoordDisplay.js"), SAMPLE_PLUGIN);
    fs.mkdirSync(specDir, { recursive: true });

    const server = await startConfigurator(toolDir, [gameRoot, globDir, specDir]);
    try {
        const res = await server.request("POST", "/save-plugin", {
            name: "CoordDisplay",
            status: true,
            parameters: { SomeParam: "x" },
        });
        assert.equal(res.status, 200);
        const text = fs.readFileSync(path.join(gameRoot, "js", "plugins.js"), "utf8");
        assert.match(text, /"name":"CoordDisplay"/);
        assert.match(text, /"status":true/);
        assert.equal(fs.existsSync(path.join(gameRoot, "mods", "local-plugins", "mod.json")), false);
    } finally {
        await server.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
