"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const PLUGIN_PATH = path.join(__dirname, "..", "global-plugins", "SwiDebugMenu.js");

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

// Switch 1 is an "ex-self switch" (resolved per running event by plugins
// like SelfVariable.js). Switches 2 and 3 are plain switches.
const NAMES = [null, "esS[1] DoorFlag", "Gate Open", "Bridge"];

function makeContext({ values = { 1: false, 2: true, 3: false } } = {}) {
    const registry = { elements: [], lastFocused: null, intervalCbs: [] };
    const docListeners = {};

    function Game_Switches() {
        this._data = Object.assign({}, values);
    }
    Game_Switches.prototype.clear = function () {};
    Game_Switches.prototype.value = function (id) {
        return !!this._data[id];
    };
    Game_Switches.prototype.setValue = function (id, v) {
        this._data[id] = v;
    };

    function Scene_Map() {}
    Scene_Map.prototype.start = function () {};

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
        Game_Switches,
        Scene_Map,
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
        $dataSystem: { switches: NAMES.slice() },
        $gameSwitches: new Game_Switches(),
        console: { log() {}, warn() {}, error() {} }
    };

    return { context, registry, docListeners, switches: context.$gameSwitches, Game_Switches, Scene_Map };
}

function loadPlugin(box) {
    const source = fs.readFileSync(PLUGIN_PATH, "utf8");
    vm.runInNewContext(source, box.context, { filename: PLUGIN_PATH });
}

// Mimics SelfVariable.js: an ex-self switch's value depends on the running
// event and both reading and writing one outside an event throw. Tests can
// set box.switches.activeContext to simulate an owning event being active.
function installEventSwitchHook(box) {
    const baseValue = box.Game_Switches.prototype.value;
    const baseSetValue = box.Game_Switches.prototype.setValue;
    const blocked = (self, id) => id === 1 && !self.activeContext;
    box.Game_Switches.prototype.value = function (id) {
        if (blocked(this, id)) {
            throw new Error(
                "An access to the self variable(ID:1) occurred at an incorrect timing."
            );
        }
        return baseValue.call(this, id);
    };
    box.Game_Switches.prototype.setValue = function (id, v) {
        if (blocked(this, id)) {
            throw new Error(
                "An access to the self variable(ID:1) occurred at an incorrect timing."
            );
        }
        return baseSetValue.call(this, id, v);
    };
}

function openMenu(box) {
    for (const fn of box.docListeners.keydown || []) {
        fn({
            key: "s",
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

// Row cell order: ID, Name, Now, State, Lock.
function nowCell(box, row) {
    return rows(box)[row].children[2].textContent;
}

function stateSelect(box, row) {
    return rows(box)[row].children[3].children[0];
}

function lockBox(box, row) {
    return rows(box)[row].children[4].children[0];
}

test("menu opens while an event-dependent switch throws outside event context", () => {
    const box = makeContext();
    loadPlugin(box);
    installEventSwitchHook(box);

    assert.doesNotThrow(() => openMenu(box));
    assert.equal(rows(box).length, 3);
    assert.equal(nowCell(box, 0), "–", "event-dependent switch shows the unavailable dash");
    assert.equal(nowCell(box, 1), "ON", "plain switch keeps its value");
    assert.equal(nowCell(box, 2), "OFF", "a real false still shows OFF, not the dash");
});

test("live refresh shows the dash instead of crashing for unreadable switches", () => {
    const box = makeContext();
    loadPlugin(box);
    installEventSwitchHook(box);
    openMenu(box);

    assert.equal(box.registry.intervalCbs.length, 1, "refresh interval registered");
    assert.doesNotThrow(() => box.registry.intervalCbs[0]());
    assert.equal(nowCell(box, 0), "–");
});

test("locking an unreadable switch neither crashes nor writes out of context", () => {
    const box = makeContext();
    loadPlugin(box);
    installEventSwitchHook(box);
    openMenu(box);

    const lock = lockBox(box, 0);
    lock.checked = true;
    assert.doesNotThrow(() => lock.dispatch("change"));
    assert.equal(box.switches._data[1], false, "no out-of-context write");

    // Map-start enforcement must survive too.
    assert.doesNotThrow(() => box.Scene_Map.prototype.start.call({}));

    // With the owning event active, toggling the state applies the lock.
    box.switches.activeContext = { eventId: 5 };
    const state = stateSelect(box, 0);
    state.value = "off";
    state.dispatch("change"); // now false === locked state, no write needed
    assert.equal(box.switches._data[1], false);
    state.value = "on";
    state.dispatch("change"); // now false !== true: locked state is applied
    assert.equal(box.switches._data[1], true, "lock applies once readable");
});

test("search by ON/OFF still matches, unreadable switches match nothing and crash nothing", () => {
    const box = makeContext();
    loadPlugin(box);
    installEventSwitchHook(box);
    openMenu(box);

    const search = box.registry.lastFocused;
    search.value = "off";
    search.dispatch("input");

    const list = rows(box);
    assert.equal(list.length, 1);
    assert.equal(list[0].children[0].textContent, "3");
});

test("plain switches are unaffected by the fix: locks still apply immediately", () => {
    const box = makeContext();
    loadPlugin(box);

    openMenu(box);
    const state = stateSelect(box, 1);
    state.value = "off";
    state.dispatch("change");
    const lock = lockBox(box, 1);
    lock.checked = true;
    lock.dispatch("change");

    assert.equal(box.switches._data[2], false, "lock forced the switch OFF right away");
});
