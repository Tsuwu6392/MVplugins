/*:
 * @target MZ
 * @plugindesc FXForBaby: natural chart bias + always-full focus + big session confidence for the FX minigame. (v1.2.0)
 * @author tsu
 *
 * @param alwaysFullFocus
 * @text Always Full Focus
 * @desc Pins the FX concentration gauge at the session's starting value (respects skill 19's x1.2 max). Exhaustion can never trigger. Focus mode (Shift) still works.
 * @type boolean
 * @default true
 *
 * @param biasMode
 * @text Bias Mode
 * @desc Which of the engine's own news strengths to reuse while holding a position. drift = gentle profile with normal volatility, surge = strong profile with 2x volatility.
 * @type select
 * @option drift (clean)
 * @value drift
 * @option surge (punchy)
 * @value surge
 * @default drift
 *
 * @param strengthScale
 * @text Strength Scale
 * @desc Multiplier applied to the bias effect's trendBias. 1 = the game's plain news strength. 6 = a strong tailwind (about 0.9 sigma per tick on any market). Real breaking news is never scaled.
 * @type number
 * @decimals 1
 * @default 6
 *
 * @param biasDuration
 * @text Bias Duration (ticks)
 * @desc Ticks one applied bias lasts. Re-applied automatically while the position is held. Real breaking news can still override it for its own duration.
 * @type number
 * @default 300
 *
 * @param sessionConfidence
 * @text Session Confidence
 * @desc Confidence granted per successful FX session (day P&L over 1,000). Applied through the game's own CE188, so the 25/50/75/99 walls, the 100 cap and the wall-break flow all stay vanilla.
 * @type number
 * @default 20
 *
 * @help
 * FXForBaby  v1.2.0
 * ============================================================================
 * Natural-bias flavor: no P&L flooring, no money injection, no forced prices.
 *
 * CHART BIAS
 * While a position is open the plugin reuses FXSimulation's own directional
 * carrier, FXEngine.applyNewsEffect(type, duration) - the exact mechanism the
 * breaking-news ticker uses:
 *   Long  (Buy)  -> 'drift'      (up,   trendBias x1.2, volMult 1.0)
 *                 or 'surge'     (up,   trendBias x3.0, volMult 2.0)
 *   Short (Sell) -> 'drift_down' (down, trendBias x1.2, volMult 1.0)
 *                 or 'crash'     (down, trendBias x3.0, volMult 2.0)
 * chosen by Bias Mode. After applying, the effect's trendBias is multiplied by
 * Strength Scale - this only touches effects this plugin applied; real news
 * keeps its vanilla strength.
 *
 * While held, _updateTicks re-applies the bias whenever the engine has no
 * active news effect, so it persists for long holds. Real breaking news still
 * lands: the ticker overwrites the single _newsEffect slot for 150-300 ticks,
 * so a hostile report can briefly move the chart against you; the bias resumes
 * when the news effect expires.
 *
 * Closing the position (manual close, Exit, forced liquidation path) clears
 * the effect by setting engine._newsEffect = null - the same field and value
 * the engine itself uses on expiry. The chart then behaves exactly like
 * vanilla.
 *
 * FOCUS GAUGE (Always Full Focus = ON)
 * _updateConcentration is the game function that owns the gauge drain and the
 * skill-27 revive. When the toggle is on, this plugin replaces it so the
 * gauge stays at the session's starting value, which the game itself computed
 * via skillMaxConcentration() at trade start (1000, x1.2 with skill 19).
 * Consequences: the focus gauge never drains, exhaustion can never end the
 * session, the skill-27 one-time revive is never consumed (switch 315 stays
 * untouched), and the gauge display reads 100%. Focus mode (Shift) still
 * slows ticks to x0.25 (x0.15 with skill 21) - with no drain it becomes a
 * pure slow-time button. Turning the toggle off restores vanilla drain.
 *
 * SESSION CONFIDENCE (Session Confidence = 20)
 * Vanilla CE324 (FX汎用) grants +1 confidence (day P&L > 1,000) or +2
 * (> 100,000) by writing the amount register V87 (自信値上昇量) and calling
 * CE188 (自信値上昇). CE188 is the game's own legit confidence path: it
 * enforces the 25/50/75/99 walls (switches 161-164), caps at 100, stores
 * blocked overflow in the cache V89, sets the blocked flag S165 and announces
 * the actual gain. This plugin only rewrites the two positive grant amounts
 * inside CE324's in-memory event data to Session Confidence (default 20).
 * The success gate, CE188, every wall, the 100 cap and the wall-break events
 * stay exactly vanilla - confidence can never be pushed past a threshold.
 * The patch lives in memory only: no game data file on disk is modified, and
 * it re-applies on every boot (also after a GameUpdate restores data files).
 *
 * WHAT THIS DOES NOT DO
 * - No _calcPL changes, no margin or spread changes, no money injection.
 * - Losses remain theoretically possible: a hostile breaking-news spike
 *   against thin margin and extreme leverage can still liquidate.
 * - No UI, no plugin commands, no telop announcing the bias.
 *
 * Loaded by the local-plugins configurator from local-plugins/honomi/ - it
 * runs after every js/plugins.js plugin (including FXSimulation). No entry
 * in js/plugins.js: GameUpdate rewrites that file. PluginManager.parameters
 * is empty, so the fallback defaults below apply; tune them in this file.
 * ============================================================================
 */

(function() {
    'use strict';

    const PLUGIN_NAME = 'FXForBaby';
    const params = PluginManager.parameters(PLUGIN_NAME);

    // ----- parameters -----
    const ALWAYS_FULL_FOCUS = String(params['alwaysFullFocus'] || 'true') === 'true';

    // 'drift' -> drift / drift_down, 'surge' -> surge / crash (FXSimulation's own types)
    const BIAS_MODE = String(params['biasMode'] || 'drift') === 'surge' ? 'surge' : 'drift';

    let strengthScale = Number(params['strengthScale'] != null && params['strengthScale'] !== '' ? params['strengthScale'] : 6);
    if (!Number.isFinite(strengthScale) || strengthScale <= 0) strengthScale = 6;

    let biasDuration = Math.floor(Number(params['biasDuration'] != null && params['biasDuration'] !== '' ? params['biasDuration'] : 300));
    if (!Number.isFinite(biasDuration) || biasDuration < 1) biasDuration = 300;

    let sessionConfidence = Math.floor(Number(params['sessionConfidence'] != null && params['sessionConfidence'] !== '' ? params['sessionConfidence'] : 20));
    if (!Number.isFinite(sessionConfidence) || sessionConfidence < 0) sessionConfidence = 20;

    function fxLog(label, data) {
        console.log('[FXForBaby] ' + label, data !== undefined ? data : '');
    }

    if (!window.Scene_FX) {
        console.error('[FXForBaby] window.Scene_FX not found - load this plugin AFTER FXSimulation.');
        return;
    }

    const BIAS_TYPES = {
        drift: { long: 'drift',      short: 'drift_down' },
        surge: { long: 'surge',      short: 'crash' }
    };

    function biasTypeFor(direction) {
        return BIAS_TYPES[BIAS_MODE][direction === 'long' ? 'long' : 'short'];
    }

    // Applies the game's own news-effect carrier with our type and duration,
    // then scales only OUR effect's trendBias (real news is never scaled).
    function applyBias(scene) {
        if (!scene || !scene._engine || !scene._position) return;
        const engine = scene._engine;
        engine.applyNewsEffect(biasTypeFor(scene._position.direction), biasDuration);
        const effect = engine._newsEffect;
        if (effect && Number.isFinite(effect.trendBias)) {
            effect.trendBias *= strengthScale;
        }
    }

    // Same field and same value the engine itself uses when an effect expires.
    function clearBias(scene) {
        if (!scene || !scene._engine) return;
        scene._engine._newsEffect = null;
    }

    // ----- open: Long -> up bias, Short -> down bias -------------------------
    const _Scene_FX_executeBuy = Scene_FX.prototype._executeBuy;
    Scene_FX.prototype._executeBuy = function() {
        _Scene_FX_executeBuy.call(this);
        applyBias(this);
    };

    const _Scene_FX_executeSell = Scene_FX.prototype._executeSell;
    Scene_FX.prototype._executeSell = function() {
        _Scene_FX_executeSell.call(this);
        applyBias(this);
    };

    // ----- hold: re-assert whenever no news effect is active -----------------
    const _Scene_FX_updateTicks = Scene_FX.prototype._updateTicks;
    Scene_FX.prototype._updateTicks = function() {
        _Scene_FX_updateTicks.call(this);
        if (this._position && this._engine && !this._engine.hasActiveNewsEffect()) {
            applyBias(this);
        }
    };

    // ----- focus gauge: pin at the game-computed starting maximum ------------
    const _Scene_FX_updateConcentration = Scene_FX.prototype._updateConcentration;
    Scene_FX.prototype._updateConcentration = function() {
        if (!ALWAYS_FULL_FOCUS) {
            _Scene_FX_updateConcentration.call(this);
            return;
        }
        // First update of the session: the game has already set
        // _concentration = skillMaxConcentration() in its start path.
        // Capture that value once and pin to it - no drain, no skill-27
        // revive side effect, no exhaustion.
        if (!this._fxBabyMaxFocus && this._concentration > 0) {
            this._fxBabyMaxFocus = this._concentration;
        }
        if (this._fxBabyMaxFocus) {
            this._concentration = this._fxBabyMaxFocus;
        }
    };

    // ----- close: back to vanilla chart behavior -----------------------------
    const _Scene_FX_executeClose = Scene_FX.prototype._executeClose;
    Scene_FX.prototype._executeClose = function() {
        _Scene_FX_executeClose.call(this);
        if (!this._position) clearBias(this);
    };

    const _Scene_FX_endTrading = Scene_FX.prototype._endTrading;
    Scene_FX.prototype._endTrading = function(reason) {
        _Scene_FX_endTrading.call(this, reason);
        // All exit paths (exit / exhaustion / liquidation) force-close the
        // position, so the bias is always dropped with it.
        clearBias(this);
    };

    // ----- session confidence: scale the grant at its amount register --------
    // CE324 (FX汎用) feeds the grant into V87 (自信値上昇量) before calling
    // CE188 (自信値上昇), which applies the game's own walls (25/50/75/99 via
    // switches 161-164), the 100 cap, the overflow cache V89 and the blocked
    // flag S165. Only the two positive grant amounts (vanilla 1 and 2) inside
    // CE324's in-memory event data are rewritten; the V87 = 0 reset, the
    // success gate (day P&L > 1000) and CE188 itself stay untouched.
    const FX_CE_SESSION = 324;   // CE324 FX汎用
    const CONF_INCREASE_VAR = 87; // V87 自信値上昇量

    function patchSessionConfidence() {
        const commonEvents = $dataCommonEvents;
        const ce = commonEvents && commonEvents[FX_CE_SESSION];
        if (!ce || !Array.isArray(ce.list)) {
            console.error('[FXForBaby] CE' + FX_CE_SESSION + ' not found - session confidence boost skipped.');
            return;
        }
        let patched = 0;
        for (const command of ce.list) {
            if (!command || command.code !== 122) continue;
            const p = command.parameters;
            // Control Variables: SET V87 = <positive constant> (the grant tiers)
            if (p[0] === CONF_INCREASE_VAR && p[1] === CONF_INCREASE_VAR &&
                p[2] === 0 && p[3] === 0 && p[4] > 0) {
                p[4] = sessionConfidence;
                patched++;
            }
        }
        fxLog('SESSION_CONFIDENCE_PATCHED', { grantCommands: patched, amount: sessionConfidence });
    }

    const _DataManager_isDatabaseLoaded = DataManager.isDatabaseLoaded;
    DataManager.isDatabaseLoaded = function() {
        const loaded = _DataManager_isDatabaseLoaded.call(this);
        if (loaded && $dataCommonEvents && !$dataCommonEvents._fxBabyConfidencePatched) {
            $dataCommonEvents._fxBabyConfidencePatched = true;
            patchSessionConfidence();
        }
        return loaded;
    };

})();
