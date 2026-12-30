"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const PLUGIN_PATH = path.join(__dirname, "..", "global-plugins", "CoordDisplay.js");

function makeContext({ params = {}, boxWidth = 816, boxHeight = 624, map = {}, player = {} } = {}) {
    const state = {
        drawTexts: [],
        clearCalls: 0,
        sceneChildren: [],
        windowLayerInserts: []
    };

    function Sprite() {}
    Sprite.prototype.initialize = function () {
        this.x = 0;
        this.y = 0;
    };
    Sprite.prototype.move = function (x, y) {
        this.x = x;
        this.y = y;
    };
    Sprite.prototype.update = function () {};

    function Bitmap(width, height) {
        this.width = width;
        this.height = height;
        this.fontSize = 0;
        this.fontBold = false;
        this.textColor = "";
    }
    Bitmap.prototype.clear = function () {
        state.clearCalls++;
    };
    Bitmap.prototype.drawText = function (text, x, y, maxWidth, lineHeight, align) {
        state.drawTexts.push({ text, x, y, align, color: this.textColor });
    };

    const graphics = { boxWidth, boxHeight };

    const context = {
        PluginManager: {
            parameters(name) {
                assert.equal(name, "CoordDisplay");
                return params;
            }
        },
        Graphics: graphics,
        Sprite,
        Bitmap,
        Scene_Map: {
            prototype: {
                createAllWindows() {}
            }
        },
        $gameMap: Object.assign({ mapId: () => 3, displayName: () => "Shrine" }, map),
        $dataMap: { displayName: "" },
        $gamePlayer: Object.assign({ x: 10.5, y: 20.25 }, player),
        console: { warn() {}, log() {}, error() {} }
    };

    return { context, state, graphics };
}

function loadPlugin(box) {
    const source = fs.readFileSync(PLUGIN_PATH, "utf8");
    vm.runInNewContext(source, box.context, { filename: PLUGIN_PATH });
}

function createSceneMap(box) {
    loadPlugin(box);
    const scene = {
        addChild(child) {
            box.state.sceneChildren.push(child);
        }
    };
    box.context.Scene_Map.prototype.createAllWindows.call(scene);
    assert.equal(box.state.sceneChildren.length, 1, "exactly one scene-level child");
    const sprite = box.state.sceneChildren[0];
    assert.equal(sprite.constructor.name, "Sprite_CoordDisplay");
    assert.notEqual(sprite._isWindow, true, "must not be a window");
    return sprite;
}

function lastMainText(box) {
    assert.ok(box.state.drawTexts.length >= 2, "shadow + main pass drawn");
    return box.state.drawTexts[box.state.drawTexts.length - 1].text;
}

test("shows map id and map name, id leading", () => {
    const box = makeContext();
    const sprite = createSceneMap(box);
    assert.equal(sprite.buildText(), "#3 Shrine - 11;20");
});

test("shows only the id when the map has no name", () => {
    for (const map of [
        { displayName: () => "" },
        { displayName: () => null },
        { displayName: undefined }
    ]) {
        const box = makeContext({ map });
        const sprite = createSceneMap(box);
        assert.equal(sprite.buildText(), "#3 - 11;20");
    }
});

test("the old mapLabel select is dead: params cannot hide id or name", () => {
    const box = makeContext({ params: { mapLabel: "id" } });
    const sprite = createSceneMap(box);
    assert.equal(sprite.buildText(), "#3 Shrine - 11;20");
});

test("display is a plain sprite added above the window layer, not into it", () => {
    const box = makeContext();
    loadPlugin(box);
    const scene = {
        _windowLayer: {
            addChildAt(child, index) {
                box.state.windowLayerInserts.push([child, index]);
            }
        },
        addChild(child) {
            box.state.sceneChildren.push(child);
        }
    };
    box.context.Scene_Map.prototype.createAllWindows.call(scene);

    assert.equal(box.state.windowLayerInserts.length, 0, "never inserted into the window layer");
    assert.equal(box.state.sceneChildren.length, 1);
    const sprite = box.state.sceneChildren[0];
    assert.equal(sprite instanceof box.context.Sprite, true);
    assert.equal(sprite._isWindow, undefined);
});

test("bitmap is one fixed line tall with room for the shadow pass", () => {
    const box = makeContext({ params: { fontSize: "18" } });
    const sprite = createSceneMap(box);
    assert.equal(sprite.bitmap.width, 320);
    assert.equal(sprite.bitmap.height, 18 + 8 + 2);
});

test("default anchor is bottom right with corner padding", () => {
    const box = makeContext({ boxWidth: 816, boxHeight: 624 });
    const sprite = createSceneMap(box);
    assert.equal(sprite.x, 816 - 320 - 8);
    assert.equal(sprite.y, 624 - (18 + 8 + 2) - 8);
});

test("position param re-anchors the sprite", () => {
    const box = makeContext({ params: { position: "topLeft" }, boxWidth: 816, boxHeight: 624 });
    const sprite = createSceneMap(box);
    assert.equal(sprite.x, 8);
    assert.equal(sprite.y, 8);
});

test("sprite re-anchors when the game resolution changes", () => {
    const box = makeContext({ boxWidth: 816, boxHeight: 624 });
    const sprite = createSceneMap(box);
    box.graphics.boxWidth = 1280;
    box.graphics.boxHeight = 720;
    sprite.update();
    assert.equal(sprite.x, 1280 - 320 - 8);
    assert.equal(sprite.y, 720 - (18 + 8 + 2) - 8);
});

test("redraws only when the built text changes", () => {
    const box = makeContext();
    const sprite = createSceneMap(box);
    const drawsAfterCreate = box.state.drawTexts.length;
    const clearsAfterCreate = box.state.clearCalls;

    sprite.update();
    sprite.update();
    assert.equal(box.state.drawTexts.length, drawsAfterCreate, "no redraw while text is unchanged");
    assert.equal(box.state.clearCalls, clearsAfterCreate, "no bitmap clear while text is unchanged");

    box.context.$gamePlayer.x = 11.5;
    sprite.update();
    assert.equal(box.state.drawTexts.length, drawsAfterCreate + 2, "shadow + main pass after change");
    assert.equal(box.state.clearCalls, clearsAfterCreate + 1);
    assert.equal(lastMainText(box), "#3 Shrine - 12;20");
});

test("draws a shadow pass then the main pass, bold, with param colors", () => {
    const box = makeContext({
        params: { textColor: "#00ff00", shadowColor: "rgba(9,9,9,0.9)" }
    });
    createSceneMap(box);
    assert.deepEqual(
        box.state.drawTexts.map((d) => d.color),
        ["rgba(9,9,9,0.9)", "#00ff00"]
    );
    assert.equal(box.state.drawTexts[1].x, 0);
    assert.equal(box.state.drawTexts[0].x, 1);
});

test("never writes Sprite's internal _width/_height frame fields", () => {
    const box = makeContext();
    const sprite = createSceneMap(box);
    assert.equal(sprite._width, undefined);
    assert.equal(sprite._height, undefined);
});
