"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const PLUGIN_PATH = path.join(__dirname, "..", "global-plugins", "VarDebugMenu.js");

function makeEl(tag, registry) {
    const node = {
        tagName: String(tag || "div").toUpperCase(),
        children: [],
        listeners: {},
        style: {},
        value: "",
        checked: false,
        title: "",
        disabled: false,
        className: "",
        classList: {
            add() {},
            remove() {},
            toggle(_cls, force) { return force; }
        },
        setAttribute(key, val) { node["attr_" + key] = val; },
        appendChild(child) { node.children.push(child); return child; },
        addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); },
        dispatch(type, event) {
            for (const fn of node.listeners[type] || []) fn(event || {});
        },
        focus() { if (registry) registry.lastFocused = node; },
        blur() {},
        remove() {}
    };
    // DOM semantics: assigning textContent replaces all children.
    let text = "";
    Object.defineProperty(node, "textContent", {
        get: () => text,
        set: (val) => {
            text = String(val);
            node.children.length = 0;
        }
    });
    if (registry) registry.elements.push(node);
    return node;
}

// Variable 1 is a "self variable" (name-prefixed, resolved per running event
// by plugins like SelfVariable.js). ids 2 and 3 are plain variables.
const NAMES = [null, "sV[1] Depth", "Gold", "Mana"];

function makeContext({ values = { 2: 42, 3: 7 } } = {}) {
    const registry = { elements: [], lastFocused: null, intervalCbs: [] };
    const docListeners = {};

    function Game_Variables() {
        // Game_Variables.clear() seeds every variable with 0.
        this._data = Object.assign({ 1: 0 }, values);
    }
    Game_Variables.prototype.clear = function () {};
    Game_Variables.prototype.value = function (id) {
        return this._data[id] || 0;
    };
    Game_Variables.prototype.setValue = function (id, v) {
        this._data[id] = v;
    };

    function Game_BattlerBase() {}
    Game_BattlerBase.prototype.setHp = function () {};
    Game_BattlerBase.prototype.setMp = function () {};
    Game_BattlerBase.prototype.setTp = function () {};
    Game_BattlerBase.prototype.paySkillCost = function () {};

    function Scene_Map() {}
    Scene_Map.prototype.start = function () {};
    function Scene_Battle() {}
    Scene_Battle.prototype.start = function () {};

    const document = {
        currentScript: null,
        head: makeEl("head", registry),
        body: makeEl("body", registry),
        activeElement: null,
        createElement: (tag) => makeEl(tag, registry),
        createTextNode: (text) => ({ text }),
        addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); }
    };

    const context = {
        document,
        PluginManager: { parameters: () => ({}) },
        ConfigManager: {
            makeData: () => ({}),
            applyData() {}
        },
        Game_Variables,
        Game_BattlerBase,
        Scene_Map,
        Scene_Battle,
        Input: { clear() {} },
        TouchInput: { clear() {} },
        Utils: { isOptionValid: () => false },
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: (fn) => {
            registry.intervalCbs.push(fn);
            return registry.intervalCbs.length;
        },
        clearInterval: () => {},
        $dataSystem: { variables: NAMES.slice() },
        $dataActors: [],
        $gameVariables: new Game_Variables(),
        $gameActors: { actor: () => null },
        $gameParty: { allMembers: () => [] },
        $gameTroop: { members: () => [] },
        console: { log() {}, warn() {}, error() {} }
    };

    return { context, registry, docListeners, game: context.$gameVariables, Game_Variables, Scene_Map };
}

function loadPlugin(box) {
    const source = fs.readFileSync(PLUGIN_PATH, "utf8");
    vm.runInNewContext(source, box.context, { filename: PLUGIN_PATH });
}

// Mimics SelfVariable.js: a self variable's value depends on the running
// event and reading one outside an event throws. Tests can set
// box.game.activeContext to simulate the menu being open while an event runs.
function installSelfVariableHook(box) {
    const base = box.Game_Variables.prototype.value;
    box.Game_Variables.prototype.value = function (id) {
        if (id === 1 && !this.activeContext) {
            throw new Error(
                "An access to the self variable(ID:1) occurred at an incorrect timing."
            );
        }
        return base.call(this, id);
    };
}

function openMenu(box) {
    for (const fn of box.docListeners.keydown || []) {
        fn({
            key: "v",
            repeat: false,
            ctrlKey: false,
            altKey: false,
            metaKey: false,
            preventDefault() {},
            target: { tagName: "BODY" }
        });
    }
}

function rows(box) {
    const tbody = box.registry.elements.find((n) => n.tagName === "TBODY");
    return tbody.children;
}

// Row cell order: ID, Name, Now, Direction, Mode, Value.
function nowCell(box, row) {
    return rows(box)[row].children[2].textContent;
}

function setRule(box, row, dir, mode, value) {
    const tr = rows(box)[row];
    const dirSel = tr.children[3].children[0];
    const modeSel = tr.children[4].children[0];
    const input = tr.children[5].children[0];
    if (dir !== undefined) { dirSel.value = dir; dirSel.dispatch("change"); }
    if (mode !== undefined) { modeSel.value = mode; modeSel.dispatch("change"); }
    if (value !== undefined) { input.value = value; input.dispatch("input"); }
}

test("menu opens while a self variable throws outside event context", () => {
    const box = makeContext();
    loadPlugin(box);
    installSelfVariableHook(box);

    assert.doesNotThrow(() => openMenu(box));
    assert.equal(rows(box).length, 3);
    assert.equal(nowCell(box, 0), "–", "self variable shows the unavailable dash");
    assert.equal(nowCell(box, 1), "42", "plain variable keeps its value");
    assert.equal(nowCell(box, 2), "7");
});

test("live refresh shows the dash instead of crashing for unreadable variables", () => {
    const box = makeContext();
    loadPlugin(box);
    installSelfVariableHook(box);
    openMenu(box);

    assert.equal(box.registry.intervalCbs.length, 1, "refresh interval registered");
    assert.doesNotThrow(() => box.registry.intervalCbs[0]());
    assert.equal(nowCell(box, 0), "–");
});

test("the dash is reserved for unreadable values: a real 0 still shows 0", () => {
    const box = makeContext({ values: { 2: 42, 3: 0 } });
    loadPlugin(box);
    installSelfVariableHook(box);
    openMenu(box);

    assert.equal(nowCell(box, 2), "0");
});

test("setting an any+input rule on a self variable neither crashes nor locks from the menu", () => {
    const box = makeContext();
    loadPlugin(box);
    installSelfVariableHook(box);
    openMenu(box);

    assert.doesNotThrow(() => setRule(box, 0, "any", "input", "10"));
    // The map/battle start re-enforcement must survive too.
    assert.doesNotThrow(() => box.Scene_Map.prototype.start.call({}));

    // Out of context the menu cannot force the value; the lock must NOT be
    // applied by the menu itself.
    assert.equal(box.game._data[1], 0, "no out-of-context write");

    // But whenever the game itself changes the variable inside an event, the
    // lock applies exactly as for plain variables.
    box.game.activeContext = { eventId: 5 };
    box.game.setValue(1, 50);
    assert.equal(box.game._data[1], 10, "locked to the rule value in context");
});

test("flip rule on an unreadable variable degrades to pass-through, without crashing", () => {
    const box = makeContext();
    loadPlugin(box);
    installSelfVariableHook(box);
    openMenu(box);

    assert.doesNotThrow(() => setRule(box, 0, "up", "flip"));
    assert.doesNotThrow(() => box.game.setValue(1, 50));
    assert.equal(box.game._data[1], 50, "no old value to mirror, change passes through");
});

test("search by value still matches, unreadable values match nothing and crash nothing", () => {
    const box = makeContext();
    loadPlugin(box);
    installSelfVariableHook(box);
    openMenu(box);

    const search = box.registry.lastFocused;
    search.value = "42";
    search.dispatch("input");

    const list = rows(box);
    assert.equal(list.length, 1);
    assert.equal(list[0].children[0].textContent, "2");
});

test("plain variables are unaffected by the fix: rules still lock and flip", () => {
    const box = makeContext();
    loadPlugin(box);

    openMenu(box);
    // Variable 2 (Gold, currently 42): any+input lock at 10.
    setRule(box, 1, "any", "input", "10");
    box.game.setValue(2, 50);
    assert.equal(box.game._data[2], 10);

    // Variable 3 (Mana, currently 7): up+flip mirrors an increase of 3.
    setRule(box, 2, "up", "flip");
    box.game.setValue(3, 10);
    assert.equal(box.game._data[3], 4);
});
