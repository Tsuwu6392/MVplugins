"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const PLUGIN_PATH = path.join(
    __dirname,
    "..",
    "global-plugins",
    "NWJS_LagReduction.js"
);

function loadPlugin({ engine, params = { DrawFps: "30" }, graphics, utils }) {
    const source = fs.readFileSync(PLUGIN_PATH, "utf8");
    let now = 0;
    const warnings = [];
    const context = {
        PluginManager: {
            parameters(name) {
                assert.equal(name, "NWJS_LagReduction");
                return params;
            }
        },
        Graphics: graphics,
        Utils: utils === undefined ? { RPGMAKER_NAME: engine } : utils,
        console: {
            warn(...args) {
                warnings.push(args.join(" "));
            },
            log() {},
            error() {}
        },
        performance: {
            now() {
                return now;
            }
        }
    };
    vm.runInNewContext(source, context, { filename: PLUGIN_PATH });
    return {
        warnings,
        advance(ms) {
            now += ms;
        }
    };
}

function makeMzGraphics() {
    const graphics = {
        originalCalls: 0,
        _canRender() {
            this.originalCalls++;
            return true;
        }
    };
    return graphics;
}

function makeMvGraphics() {
    const graphics = {
        frameCount: 0,
        _rendered: false,
        renderCalls: 0,
        render() {
            this.renderCalls++;
            this._rendered = true;
            this.frameCount++;
        }
    };
    return graphics;
}

function runFrames(load, { tickMs, frames, stepMs, onTick }) {
    let rendered = 0;
    for (let i = 0; i < frames; i++) {
        if (onTick()) rendered++;
        load.advance(tickMs);
    }
    return rendered;
}

test("MZ gates _canRender to the requested draw FPS", () => {
    const graphics = makeMzGraphics();
    const load = loadPlugin({ engine: "MZ", graphics });
    const rendered = runFrames(load, {
        tickMs: 1000 / 60,
        frames: 60,
        onTick: () => graphics._canRender()
    });

    assert.equal(rendered, 30);
    assert.equal(graphics.originalCalls, 60);
});

test("MZ does not consume the frame budget when the stage is not ready", () => {
    const graphics = {
        ready: false,
        _canRender() {
            return this.ready;
        }
    };
    const load = loadPlugin({ engine: "MZ", graphics });

    assert.equal(graphics._canRender(), false);
    load.advance(1000 / 60);
    graphics.ready = true;
    assert.equal(graphics._canRender(), true);
    assert.equal(graphics._canRender(), false);
});

test("MV gates Graphics.render while preserving frameCount", () => {
    const graphics = makeMvGraphics();
    const load = loadPlugin({ engine: "MV", graphics });
    const rendered = runFrames(load, {
        tickMs: 1000 / 60,
        frames: 60,
        onTick: () => {
            graphics.render({});
            return graphics._rendered;
        }
    });

    assert.equal(rendered, 30);
    assert.equal(graphics.renderCalls, 30);
    assert.equal(graphics.frameCount, 60);
});

test("MV throttle is time based on high refresh displays", () => {
    const graphics = makeMvGraphics();
    const load = loadPlugin({ engine: "MV", graphics });
    const rendered = runFrames(load, {
        tickMs: 1000 / 120,
        frames: 120,
        onTick: () => {
            graphics.render({});
            return graphics._rendered;
        }
    });

    assert.equal(rendered, 30);
});

test("60 FPS target does not halve a 60 Hz render loop", () => {
    const graphics = makeMzGraphics();
    const load = loadPlugin({
        engine: "MZ",
        params: { DrawFps: "60" },
        graphics
    });
    const rendered = runFrames(load, {
        tickMs: 1000 / 60,
        frames: 60,
        onTick: () => graphics._canRender()
    });

    assert.equal(rendered, 60);
});

test("invalid or missing DrawFps falls back to 30", () => {
    for (const params of [{}, { DrawFps: "" }, { DrawFps: "nope" }]) {
        const graphics = makeMzGraphics();
        const load = loadPlugin({ engine: "MZ", params, graphics });
        const rendered = runFrames(load, {
            tickMs: 1000 / 60,
            frames: 60,
            onTick: () => graphics._canRender()
        });

        assert.equal(rendered, 30);
    }
});

test("DrawFps is clamped to 1..60", () => {
    const low = makeMzGraphics();
    const lowLoad = loadPlugin({
        engine: "MZ",
        params: { DrawFps: "0" },
        graphics: low
    });
    const lowRendered = runFrames(lowLoad, {
        tickMs: 1000 / 60,
        frames: 60,
        onTick: () => low._canRender()
    });
    assert.equal(lowRendered, 1);

    const high = makeMzGraphics();
    const highLoad = loadPlugin({
        engine: "MZ",
        params: { DrawFps: "999" },
        graphics: high
    });
    const highRendered = runFrames(highLoad, {
        tickMs: 1000 / 60,
        frames: 60,
        onTick: () => high._canRender()
    });
    assert.equal(highRendered, 60);
});

test("MZ fallback detection works when RPGMAKER_NAME is absent", () => {
    const graphics = makeMzGraphics();
    const load = loadPlugin({
        engine: undefined,
        utils: {},
        graphics
    });
    let rendered = 0;
    for (let i = 0; i < 60; i++) {
        if (graphics._canRender()) rendered++;
        load.advance(1000 / 60);
    }
    assert.equal(rendered, 30);
});

test("missing hook warns and does not throw", () => {
    const load = loadPlugin({
        engine: "MZ",
        utils: { RPGMAKER_NAME: "MZ" },
        graphics: {}
    });
    assert.equal(load.warnings.length, 1);
    assert.match(load.warnings[0], /NWJS_LagReduction/);
});

function loadLazyHarness(options = {}) {
    const source = fs.readFileSync(PLUGIN_PATH, "utf8");
    const loadCalls = [];
    const destroyedUrls = [];
    const clearedSrcs = [];
    let activeLoads = 0;
    let maxActiveLoads = 0;
    const pendingBitmaps = [];

    class Bitmap {
        constructor(w = 0, h = 0) {
            this.width = w;
            this.height = h;
            this._loadingState = w > 0 ? "loaded" : "none";
            this._loadListeners = [];
            this._errorListeners = [];
            this._baseTexture = w > 0 ? { destroyed: false } : null;
            this._image = null;
            this._url = "";
        }
        isReady() {
            return this._loadingState === "loaded" || this._loadingState === "none";
        }
        isError() {
            return this._loadingState === "error";
        }
        addLoadListener(fn) {
            if (this.isReady()) {
                fn(this);
            } else {
                this._loadListeners.push(fn);
            }
        }
        addErrorListener(fn) {
            if (this.isError()) {
                fn(this);
            } else {
                this._errorListeners.push(fn);
            }
        }
        clear() {}
        blt() {}
        destroy() {
            if (this._baseTexture) {
                this._baseTexture.destroyed = true;
                this._baseTexture = null;
            }
            if (this._url) {
                destroyedUrls.push(this._url);
            }
        }
        _finishLoad(w = 300, h = 300) {
            if (this._loadingState !== "loading") return;
            activeLoads--;
            this.width = w;
            this.height = h;
            this._loadingState = "loaded";
            this._baseTexture = { destroyed: false };
            while (this._loadListeners.length > 0) {
                this._loadListeners.shift()(this);
            }
        }
    }

    class Sprite {
        constructor(bitmap) {
            this.bitmap = bitmap || null;
            this.x = 0;
            this.y = 0;
            this.width = 0;
            this.height = 0;
            this.visible = true;
        }
        move(x, y) { this.x = x; this.y = y; }
        show() { this.visible = true; }
        hide() { this.visible = false; }
        destroy() {}
    }

    class Sprite_SimpleAnimation extends Sprite {
        constructor(name, frames, offset, loop, bgv, fps) {
            super();
            this._name = name;
            this._offset = offset;
            this._loop = loop || 0;
            this._bgv = bgv;
            this._fps = fps;
            this._fadeState = "none";
            this._isTransparetPanel = false;
            this._isRunning = false;
            this._isReady = false;
            this._currentFrameIndex = 0;
            if (frames && frames.length > 0) {
                this._frames = frames;
                this.width = frames[0].width;
                this.height = frames[0].height;
                this.bitmap = new Bitmap(this.width, this.height);
                this._isReady = true;
            }
        }
        isReady() { return this._isReady; }
        inFade() { return this._fadeState !== "none"; }
        enableTouch() {}
        start() {
            if (!this.isReady()) return;
            this._fadeState = "fade_in";
            this.visible = true;
            this._isRunning = true;
            this._updateFrame(0);
        }
        stop() {
            this._fadeState = "none";
            this.visible = false;
            this._isRunning = false;
        }
        _updateFrame(i) { this._currentFrameIndex = i; }
    }

    const animSpecs = options.animations || [];
    const rawSpritesParam = JSON.stringify(
        animSpecs.map(spec => JSON.stringify({
            name: spec.name,
            frame: JSON.stringify(spec.frames),
            offsetX: "0",
            offsetY: "0",
            depth: "0",
            loop: "0",
            fps: "30",
            bgv: ""
        }))
    );

    const ImageManager = {
        _cache: {},
        loadPicture(imgPath) {
            const url = `img/pictures/${encodeURIComponent(imgPath)}.png`;
            loadCalls.push(imgPath);
            if (!this._cache[url]) {
                const bmp = new Bitmap(0, 0);
                bmp._url = url;
                bmp._loadingState = "loading";
                bmp._image = {
                    set src(v) { if (v === "") clearedSrcs.push(url); },
                    onload: null,
                    onerror: null
                };
                this._cache[url] = bmp;
                activeLoads++;
                if (activeLoads > maxActiveLoads) maxActiveLoads = activeLoads;
                pendingBitmaps.push(bmp);
            }
            return this._cache[url];
        },
        clear() {
            for (const url in this._cache) {
                this._cache[url].destroy();
            }
            this._cache = {};
        }
    };

    class AnimationController {
        constructor() {
            this.animations = this.setupAnimations();
        }
        setupAnimations() {
            throw new Error("stock eager setupAnimations should be replaced");
        }
        getAnimationSprite(name) {
            const p = this.animations[name];
            if (!p) return undefined;
            return new Sprite_SimpleAnimation(name, p.frames, p.offset, p.loop, p.bgv, p.fps);
        }
        placeAnimation(name) {
            const s = this.getAnimationSprite(name);
            if (s) s.start();
        }
    }

    const SceneManager = { run() {} };
    const context = {
        console: { warn() {}, info() {}, log() {}, error() {} },
        Date,
        performance: { now: () => Date.now() },
        setTimeout,
        clearTimeout,
        Utils: { RPGMAKER_NAME: "MZ", encodeURI: encodeURIComponent },
        $plugins: options.$plugins || [{ name: "NWJS_LagReduction", status: true }],
        Bitmap,
        Sprite,
        Sprite_SimpleAnimation,
        AnimationController,
        ImageManager,
        Graphics: { _canRender() { return true; } },
        SceneManager,
        PluginManager: {
            parameters(name) {
                if (name === "NWJS_LagReduction") {
                    return options.params || { FrameRateCap: "true", DrawFps: "30", LazyAnimations: "true" };
                }
                if (name === "Sprite_SimpleAnimation") {
                    return { sprites: rawSpritesParam };
                }
                return {};
            }
        }
    };

    vm.runInNewContext(source, context, { filename: PLUGIN_PATH });
    context.SceneManager.run();

    return {
        context,
        loadCalls,
        destroyedUrls,
        clearedSrcs,
        pendingBitmaps,
        getMaxActiveLoads: () => maxActiveLoads,
        async flushAll(w = 300, h = 300) {
            for (let step = 0; step < 120 && pendingBitmaps.length > 0; step++) {
                const batch = pendingBitmaps.splice(0, pendingBitmaps.length);
                for (const bmp of batch) bmp._finishLoad(w, h);
                await new Promise(r => setTimeout(r, 2));
            }
        }
    };
}

function makeFrames(prefix, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(`${prefix}_${i}`);
    return out;
}

test("LazyAnimations stands down when LazyAnimationPreload is active", () => {
    const h = loadLazyHarness({
        $plugins: [
            { name: "LazyAnimationPreload", status: true },
            { name: "NWJS_LagReduction", status: true }
        ],
        animations: [{ name: "A", frames: ["a0"] }]
    });
    assert.throws(() => new h.context.AnimationController(), /stock eager setupAnimations/);
});

test("LazyAnimations defers loading until start() and caps concurrent loads", async () => {
    const specs = [{ name: "MENU", frames: makeFrames("menu", 6) }];
    for (let i = 0; i < 10; i++) {
        specs.push({ name: `ANIM_${i}`, frames: makeFrames(`a${i}`, 120) });
    }
    const h = loadLazyHarness({ animations: specs });
    const ctrl = new h.context.AnimationController();
    assert.equal(h.loadCalls.length, 0);

    const sprites = {};
    for (const spec of specs) {
        const s = ctrl.getAnimationSprite(spec.name);
        s.move(100, 100);
        if (spec.name !== "MENU") s.hide();
        sprites[spec.name] = s;
    }
    assert.equal(h.loadCalls.length, 0);

    sprites.MENU.start();
    sprites.ANIM_0.start();
    await h.flushAll(400, 300);

    assert.ok(h.getMaxActiveLoads() <= 12);
    assert.equal(h.loadCalls.length, 126);
    assert.equal(sprites.MENU._isRunning, true);
    assert.equal(sprites.MENU.x, 100 + (1 - 400) / 2);
    assert.equal(sprites.ANIM_0._isRunning, true);
    assert.equal(sprites.ANIM_1._isRunning, false);
});

test("LazyAnimations stop() cancels pending start and ImageManager.clear() invalidates cache", async () => {
    const h = loadLazyHarness({
        animations: [{ name: "C", frames: makeFrames("c", 10) }]
    });
    const ctrl = new h.context.AnimationController();
    const s = ctrl.getAnimationSprite("C");
    s.start();
    s.stop();
    await h.flushAll(200, 200);
    assert.equal(s._isRunning, false);

    s.start();
    assert.equal(s._isRunning, true);
    s.stop();

    h.context.ImageManager.clear();
    assert.equal(ctrl.animations.C.frames, null);
    const before = h.loadCalls.length;
    s.start();
    await h.flushAll(200, 200);
    assert.equal(h.loadCalls.length, before + 10);
    assert.equal(s._isRunning, true);
});

test("LazyAnimations evicts oldest stopped animations past 1800-frame LRU budget", async () => {
    const specs = [];
    for (let i = 0; i < 5; i++) {
        specs.push({ name: `BIG_${i}`, frames: makeFrames(`big${i}`, 500) });
    }
    const h = loadLazyHarness({ animations: specs });
    const ctrl = new h.context.AnimationController();
    const sprites = specs.map(sp => ctrl.getAnimationSprite(sp.name));

    for (let i = 0; i < 5; i++) {
        if (i > 0) sprites[i - 1].stop();
        sprites[i].start();
        await h.flushAll(300, 300);
    }

    assert.equal(ctrl.animations.BIG_0.frames, null);
    assert.equal(ctrl.animations.BIG_1.frames, null);
    assert.ok(Array.isArray(ctrl.animations.BIG_4.frames));
    assert.ok(h.destroyedUrls.length >= 1000);
    assert.ok(h.clearedSrcs.length >= 1000);
});
