//=============================================================================
// NWJS_LagReduction.js
//=============================================================================

/*:
 * @target MV MZ
 * @plugindesc Lag reduction toolkit for NW.js: FPS cap + lazy animation preload.
 * @author Tsuwu6392
 *
 * @param FrameRateCap
 * @text Frame Rate Cap
 * @desc Enable the rendering frame rate cap (method 1). true/false.
 * @type boolean
 * @default true
 *
 * @param DrawFps
 * @text Draw FPS
 * @desc Maximum renders per second while the cap is active. 1-60.
 * @type number
 * @min 1
 * @max 60
 * @default 30
 *
 * @param LazyAnimations
 * @text Lazy Animations
 * @desc Enable lazy loading of Sprite_SimpleAnimation frames (method 2). true/false.
 * @type boolean
 * @default true
 *
 * @help NWJS_LagReduction.js
 *
 * Combines independent lag-reduction methods under one toggleable plugin:
 *
 * Method 1 — Frame Rate Cap (FrameRateCap, DrawFps):
 *   Throttles rendering to at most DrawFps frames per second while keeping
 *   game logic ticking at full speed. Supports both RPG Maker MZ and MV.
 *
 * Method 2 — Lazy Animation Preload (LazyAnimations):
 *   Replaces the eager frame preload in Sprite_SimpleAnimation's
 *   AnimationController with deferred, concurrency-bounded loading and LRU
 *   eviction of stopped animations. Animations do not load frame bitmaps
 *   until they are started (or placed via placeAnimation), concurrent frame
 *   loads are capped so large animation banks do not exhaust Chromium file
 *   descriptors or block Scene_Map readiness, and stopped animations are
 *   evicted past a frame budget so /dev/shm FDs stay bounded across long
 *   sessions. Stands down automatically if LazyAnimationPreload is active.
 */

(() => {
    "use strict";

    const pluginName = "NWJS_LagReduction";
    const pluginParams = typeof PluginManager !== "undefined"
        ? PluginManager.parameters(pluginName) || {}
        : {};

    const isEnabled = (name) => {
        const raw = pluginParams[name];
        if (raw === undefined || String(raw).trim() === "") {
            return true;
        }
        const value = String(raw).trim().toLowerCase();
        return value !== "false" && value !== "0" && value !== "off";
    };

    // =====================================================================
    // Method 1: frame rate cap
    // =====================================================================
    const installFrameRateCap = () => {
        const rawDrawFps = pluginParams.DrawFps;
        const parsedDrawFps =
            rawDrawFps === undefined || String(rawDrawFps).trim() === ""
                ? NaN
                : Number(rawDrawFps);
        const drawFps = Number.isFinite(parsedDrawFps)
            ? Math.min(60, Math.max(1, parsedDrawFps))
            : 30;
        const frameInterval = 1000 / drawFps;
        const slack = Math.min(4, frameInterval * 0.25);

        let lastRenderTime = -Infinity;

        function now() {
            return typeof performance !== "undefined" && performance.now
                ? performance.now()
                : Date.now();
        }

        function canDraw() {
            const t = now();
            if (t - lastRenderTime < frameInterval - slack) {
                return false;
            }
            lastRenderTime = t;
            return true;
        }

        function warnMissing(hook) {
            if (typeof console !== "undefined" && console.warn) {
                console.warn(`${pluginName}: ${hook} not found; render throttling disabled.`);
            }
        }

        function installMz() {
            if (!Graphics || typeof Graphics._canRender !== "function") {
                warnMissing("Graphics._canRender");
                return;
            }
            const _Graphics_canRender = Graphics._canRender;
            Graphics._canRender = function () {
                if (!_Graphics_canRender.call(this)) {
                    return false;
                }
                return canDraw();
            };
        }

        function installMv() {
            if (!Graphics || typeof Graphics.render !== "function") {
                warnMissing("Graphics.render");
                return;
            }
            const _Graphics_render = Graphics.render;
            Graphics.render = function (stage) {
                if (!canDraw()) {
                    this.frameCount++;
                    this._rendered = false;
                    return;
                }
                return _Graphics_render.call(this, stage);
            };
        }

        const engine = typeof Utils !== "undefined" ? Utils.RPGMAKER_NAME : undefined;
        if (engine === "MZ") {
            installMz();
        } else if (engine === "MV") {
            installMv();
        } else if (typeof Graphics !== "undefined" && typeof Graphics._canRender === "function") {
            installMz();
        } else if (typeof Graphics !== "undefined" && typeof Graphics.render === "function") {
            installMv();
        } else {
            warnMissing("Graphics render hook");
        }
    };

    // =====================================================================
    // Method 2: lazy animation preload (deferred-until-start + bounded LRU)
    // =====================================================================
    const installLazyPreload = () => {
        if (typeof PluginManager === "undefined" ||
            typeof ImageManager === "undefined" ||
            typeof Sprite_SimpleAnimation === "undefined" ||
            typeof AnimationController === "undefined") {
            return;
        }

        try {
            const plugins = typeof $plugins !== "undefined" ? $plugins : null;
            if (Array.isArray(plugins) &&
                plugins.some(p => p && p.name === "LazyAnimationPreload" && p.status !== false)) {
                if (typeof console !== "undefined" && console.info) {
                    console.info(`${pluginName}: LazyAnimationPreload patch active; lazy preload standing down.`);
                }
                return;
            }
        } catch (e) {
            // Proceed if $plugins inspection fails in a non-standard host.
        }

        const MAX_CONCURRENT_FRAMES = 12;
        const MAX_CACHED_FRAMES = 1800;

        const parseJson = (value) => {
            let current = value;
            for (let i = 0; i < 3 && typeof current === "string"; i++) {
                try {
                    current = JSON.parse(current);
                } catch (e) {
                    return null;
                }
            }
            return current;
        };

        const toNumber = (value) => {
            const n = Number(value);
            return Number.isFinite(n) ? n : 0;
        };

        const pictureUrl = (path) => {
            if (!path) {
                return null;
            }
            const encoded = typeof Utils !== "undefined" && typeof Utils.encodeURI === "function"
                ? Utils.encodeURI(path)
                : encodeURIComponent(path);
            return `img/pictures/${encoded}.png`;
        };

        const registeredTables = [];
        let loadGeneration = 0;
        const activeTasks = [];
        const loadedOrder = [];
        let globalInFlight = 0;
        let watchdogTimer = null;

        const buildLazyTable = () => {
            const raw = PluginManager.parameters("Sprite_SimpleAnimation") || {};
            let list = parseJson(raw.sprites);
            if (!Array.isArray(list)) {
                list = [];
            }
            const entries = [];
            for (const item of list) {
                const p = parseJson(item);
                if (!p || typeof p !== "object" || !p.name) {
                    continue;
                }
                let frame = parseJson(p.frame);
                if (frame == null) {
                    frame = [];
                }
                if (!Array.isArray(frame)) {
                    frame = [frame];
                }
                entries.push([p.name, {
                    name: p.name,
                    framePaths: frame,
                    offset: { x: toNumber(p.offsetX), y: toNumber(p.offsetY) },
                    depth: p.depth,
                    loop: toNumber(p.loop),
                    fps: toNumber(p.fps),
                    bgv: !!p.bgv ? { name: p.bgv, volume: 50, pitch: 100, pan: 0, pos: 0 } : null,
                    __sprites: [],
                }]);
            }
            const table = Object.fromEntries(entries);
            registeredTables.push(table);
            return table;
        };

        const hasValidFrames = (spriteParam) => {
            const frames = spriteParam && spriteParam.frames;
            if (!Array.isArray(frames)) {
                return false;
            }
            return frames.every(bitmap =>
                bitmap &&
                !bitmap.isError() &&
                bitmap.isReady() &&
                (!("_baseTexture" in bitmap) || bitmap._baseTexture !== null)
            );
        };

        const isSpriteParamInUse = (spriteParam) => {
            if (spriteParam.__loading) {
                return true;
            }
            const sprites = spriteParam.__sprites;
            if (!Array.isArray(sprites)) {
                return false;
            }
            return sprites.some(s =>
                s._isRunning ||
                (typeof s.inFade === "function" && s.inFade()) ||
                s.__lazyPendingStart ||
                s.visible
            );
        };

        const touchLoaded = (spriteParam) => {
            const idx = loadedOrder.indexOf(spriteParam);
            if (idx >= 0) {
                loadedOrder.splice(idx, 1);
            }
            loadedOrder.push(spriteParam);
        };

        const isUrlReferencedElsewhere = (url, excludingParam) => {
            for (const other of loadedOrder) {
                if (other === excludingParam || !other.frames) {
                    continue;
                }
                for (const p of other.framePaths) {
                    if (pictureUrl(p) === url) {
                        return true;
                    }
                }
            }
            for (const task of activeTasks) {
                if (task === excludingParam) {
                    continue;
                }
                for (const p of task.framePaths) {
                    if (pictureUrl(p) === url) {
                        return true;
                    }
                }
            }
            return false;
        };

        const evictSpriteParam = (spriteParam) => {
            const idx = loadedOrder.indexOf(spriteParam);
            if (idx >= 0) {
                loadedOrder.splice(idx, 1);
            }
            const sprites = spriteParam.__sprites || [];
            for (const s of sprites) {
                s.__lazyWaiting = true;
                s.__lazyPendingStart = false;
                s.__lazyWaiterGen = -1;
                s._isReady = false;
                s._frames = null;
            }
            const oldFrames = spriteParam.frames;
            spriteParam.frames = null;
            spriteParam.__bitmaps = null;
            spriteParam.__settledFlags = null;

            const cache = ImageManager._cache;
            if (cache && Array.isArray(spriteParam.framePaths)) {
                for (let i = 0; i < spriteParam.framePaths.length; i++) {
                    const url = pictureUrl(spriteParam.framePaths[i]);
                    if (!url || isUrlReferencedElsewhere(url, spriteParam)) {
                        continue;
                    }
                    const bmp = cache[url] || (oldFrames && oldFrames[i]);
                    if (cache[url]) {
                        delete cache[url];
                    }
                    if (bmp) {
                        if (bmp._image) {
                            bmp._image.onload = null;
                            bmp._image.onerror = null;
                            bmp._image.src = "";
                            bmp._image = null;
                        }
                        if (typeof bmp.destroy === "function") {
                            bmp.destroy();
                        }
                    }
                }
            }
        };

        const enforceFrameBudget = () => {
            let total = 0;
            for (const sp of loadedOrder) {
                total += sp.framePaths.length;
            }
            if (total <= MAX_CACHED_FRAMES) {
                return;
            }
            for (let i = 0; i < loadedOrder.length && total > MAX_CACHED_FRAMES;) {
                const candidate = loadedOrder[i];
                if (isSpriteParamInUse(candidate)) {
                    i++;
                    continue;
                }
                total -= candidate.framePaths.length;
                evictSpriteParam(candidate);
            }
        };

        const finishTask = (spriteParam) => {
            const idx = activeTasks.indexOf(spriteParam);
            if (idx >= 0) {
                activeTasks.splice(idx, 1);
            }
            spriteParam.frames = spriteParam.__bitmaps;
            spriteParam.__loading = false;
            touchLoaded(spriteParam);
            const waiters = spriteParam.__waiters || [];
            spriteParam.__waiters = [];
            for (const waiter of waiters) {
                waiter();
            }
            enforceFrameBudget();
        };

        const onFrameSettled = (spriteParam, frameIndex, bitmap, taskGen) => {
            if (taskGen !== loadGeneration || spriteParam.__taskGen !== taskGen) {
                return;
            }
            const flags = spriteParam.__settledFlags;
            if (!flags || flags[frameIndex]) {
                return;
            }
            flags[frameIndex] = true;
            if (globalInFlight > 0) {
                globalInFlight--;
            }
            spriteParam.__doneCount++;
            if (spriteParam.__doneCount >= spriteParam.framePaths.length) {
                finishTask(spriteParam);
            }
            pumpLoadQueue();
        };

        const pickNextTask = () => {
            let best = null;
            let bestRemaining = Infinity;
            for (const task of activeTasks) {
                const remaining = task.framePaths.length - task.__nextIndex;
                if (remaining > 0 && remaining < bestRemaining) {
                    best = task;
                    bestRemaining = remaining;
                }
            }
            return best;
        };

        const ensureWatchdog = () => {
            if (watchdogTimer !== null || activeTasks.length === 0) {
                return;
            }
            watchdogTimer = setTimeout(() => {
                watchdogTimer = null;
                const gen = loadGeneration;
                for (let i = activeTasks.length - 1; i >= 0; i--) {
                    const task = activeTasks[i];
                    if (task.__taskGen !== gen) {
                        continue;
                    }
                    for (let j = 0; j < task.__nextIndex; j++) {
                        if (!task.__settledFlags[j]) {
                            const bmp = task.__bitmaps[j];
                            if (bmp && (bmp.isReady() || bmp.isError())) {
                                onFrameSettled(task, j, bmp, gen);
                            }
                        }
                    }
                }
                if (activeTasks.length > 0) {
                    ensureWatchdog();
                }
            }, 200);
        };

        const dispatchOneFrame = (task, frameIndex, taskGen) => {
            const path = task.framePaths[frameIndex];
            const bitmap = ImageManager.loadPicture(path);
            task.__bitmaps[frameIndex] = bitmap;
            globalInFlight++;

            if (!bitmap || bitmap.isReady() || bitmap.isError()) {
                setTimeout(() => onFrameSettled(task, frameIndex, bitmap, taskGen), 0);
                return;
            }

            let handled = false;
            const settleOnce = () => {
                if (handled) {
                    return;
                }
                handled = true;
                onFrameSettled(task, frameIndex, bitmap, taskGen);
            };
            bitmap.addLoadListener(settleOnce);
            if (typeof bitmap.addErrorListener === "function") {
                bitmap.addErrorListener(settleOnce);
            }
        };

        const pumpLoadQueue = () => {
            while (globalInFlight < MAX_CONCURRENT_FRAMES) {
                const task = pickNextTask();
                if (!task) {
                    break;
                }
                const frameIndex = task.__nextIndex++;
                dispatchOneFrame(task, frameIndex, task.__taskGen);
            }
            if (activeTasks.length > 0) {
                ensureWatchdog();
            }
        };

        const startLoading = (spriteParam) => {
            const total = spriteParam.framePaths.length;
            spriteParam.__loading = true;
            spriteParam.__taskGen = loadGeneration;
            spriteParam.__nextIndex = 0;
            spriteParam.__doneCount = 0;
            spriteParam.__bitmaps = new Array(total);
            spriteParam.__settledFlags = new Array(total).fill(false);
            spriteParam.__waiters = [];

            if (total === 0) {
                finishTask(spriteParam);
                return;
            }
            activeTasks.push(spriteParam);
            pumpLoadQueue();
        };

        const onFramesReady = (spriteParam, waiter) => {
            if (hasValidFrames(spriteParam)) {
                touchLoaded(spriteParam);
                waiter();
                return;
            }
            spriteParam.frames = null;
            if (!spriteParam.__loading) {
                startLoading(spriteParam);
            }
            if (spriteParam.frames) {
                waiter();
                return;
            }
            spriteParam.__waiters.push(waiter);
        };

        // Reset lazy frame caches when ImageManager.clear() destroys bitmaps on map transfer.
        const _ImageManager_clear = ImageManager.clear;
        ImageManager.clear = function () {
            loadGeneration++;
            activeTasks.length = 0;
            loadedOrder.length = 0;
            globalInFlight = 0;
            if (watchdogTimer !== null) {
                clearTimeout(watchdogTimer);
                watchdogTimer = null;
            }
            for (const table of registeredTables) {
                for (const name in table) {
                    const sp = table[name];
                    if (sp) {
                        sp.frames = null;
                        sp.__loading = false;
                        sp.__bitmaps = null;
                        sp.__settledFlags = null;
                        sp.__waiters = [];
                        for (const s of sp.__sprites || []) {
                            s.__lazyWaiting = true;
                            s.__lazyPendingStart = false;
                            s.__lazyWaiterGen = -1;
                            s._isReady = false;
                            s._frames = null;
                        }
                    }
                }
            }
            return _ImageManager_clear.apply(this, arguments);
        };

        const eagerPlace = AnimationController.prototype.placeAnimation;

        AnimationController.prototype.setupAnimations = function () {
            return buildLazyTable();
        };

        AnimationController.prototype.placeAnimation = function (name, hPos, vPos, offX, offY, event) {
            const spriteParam = this.animations[name];
            if (!spriteParam) {
                return;
            }
            onFramesReady(spriteParam, () => {
                eagerPlace.call(this, name, hPos, vPos, offX, offY, event);
            });
        };

        const eagerGet = AnimationController.prototype.getAnimationSprite;

        const upgradePlaceholder = (sprite, spriteParam) => {
            if (!sprite.__lazyWaiting) {
                return;
            }
            const bitmaps = spriteParam.frames;
            if (!bitmaps || bitmaps.length === 0) {
                return;
            }
            const width = bitmaps[0].width;
            const height = bitmaps[0].height;
            const deltaX = (sprite.width - width) / 2;
            const deltaY = (sprite.height - height) / 2;
            sprite._frames = bitmaps;
            sprite.width = width;
            sprite.height = height;
            sprite.bitmap = new Bitmap(width, height);
            sprite._isTransparetPanel = false;
            sprite._isReady = true;
            sprite.__lazyWaiting = false;
            sprite._updateFrame(sprite._currentFrameIndex || 0);
            sprite.move(sprite.x + deltaX, sprite.y + deltaY);
            if (sprite.__lazyPendingStart) {
                sprite.__lazyPendingStart = false;
                sprite.start();
            }
        };

        AnimationController.prototype.getAnimationSprite = function (name) {
            const spriteParam = this.animations[name];
            if (!spriteParam) {
                return undefined;
            }
            if (hasValidFrames(spriteParam)) {
                touchLoaded(spriteParam);
                const sprite = eagerGet.call(this, name);
                if (sprite) {
                    sprite.__lazySpriteParam = spriteParam;
                    spriteParam.__sprites.push(sprite);
                }
                return sprite;
            }
            spriteParam.frames = null;
            const placeholder = new Sprite_SimpleAnimation(
                name, [new Bitmap(1, 1)], spriteParam.offset, spriteParam.loop, spriteParam.bgv, spriteParam.fps
            );
            placeholder._isTransparetPanel = false;
            placeholder._updateFrame(0);
            placeholder.__lazyWaiting = true;
            placeholder.__lazySpriteParam = spriteParam;
            placeholder.__lazyWaiterGen = -1;
            spriteParam.__sprites.push(placeholder);
            return placeholder;
        };

        const eagerStart = Sprite_SimpleAnimation.prototype.start;
        Sprite_SimpleAnimation.prototype.start = function () {
            const sp = this.__lazySpriteParam;
            if (sp && !hasValidFrames(sp)) {
                this.__lazyWaiting = true;
            }
            if (this.__lazyWaiting) {
                this.__lazyPendingStart = true;
                if (sp && (this.__lazyWaiterGen !== loadGeneration || (!sp.frames && !sp.__loading))) {
                    this.__lazyWaiterGen = loadGeneration;
                    onFramesReady(sp, () => {
                        upgradePlaceholder(this, sp);
                    });
                }
                return;
            }
            if (sp) {
                touchLoaded(sp);
            }
            return eagerStart.apply(this, arguments);
        };

        const eagerStop = Sprite_SimpleAnimation.prototype.stop;
        Sprite_SimpleAnimation.prototype.stop = function () {
            this.__lazyPendingStart = false;
            return eagerStop.apply(this, arguments);
        };

        const eagerDestroy = Sprite_SimpleAnimation.prototype.destroy;
        Sprite_SimpleAnimation.prototype.destroy = function () {
            const sp = this.__lazySpriteParam;
            if (sp && Array.isArray(sp.__sprites)) {
                const idx = sp.__sprites.indexOf(this);
                if (idx >= 0) {
                    sp.__sprites.splice(idx, 1);
                }
            }
            if (typeof eagerDestroy === "function") {
                return eagerDestroy.apply(this, arguments);
            }
        };
    };

    // =====================================================================
    // Install
    // =====================================================================
    if (isEnabled("FrameRateCap")) {
        installFrameRateCap();
    }

    if (typeof SceneManager !== "undefined" && typeof SceneManager.run === "function") {
        const _SceneManager_run = SceneManager.run;
        SceneManager.run = function () {
            if (isEnabled("LazyAnimations")) {
                installLazyPreload();
            }
            return _SceneManager_run.apply(this, arguments);
        };
    }
})();
