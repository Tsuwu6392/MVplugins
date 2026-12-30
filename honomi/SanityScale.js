/*:
 * @target MZ
 * @plugindesc SanityScale: every Sanity loss hits x10 the vanilla amount, through the game's own CE187. (v1.0.0)
 * @author tsu
 *
 * @param sanityLossScale
 * @text Sanity Loss Scale
 * @desc Multiplier applied to every vanilla Sanity damage amount before CE187 applies it. Walls, floor, cache and wall-break events stay vanilla.
 * @type number
 * @default 10
 *
 * @help
 * SanityScale  v1.0.0
 * ============================================================================
 * All Sanity (理性, V59) losses in the game funnel through one sink: CE187
 * (理性値減少), which reads the damage register V86 (理性値減少量) and applies
 * the game's own walls (76/51/26/1, switches 137-140), the 0 floor, the
 * overflow cache V88 and the blocked flag S136. The wall-break events
 * (CE342-344) re-apply cached overflow via `V86 += V88`.
 *
 * A full database scan finds 65 vanilla damage writes, all constant sets in
 * CommonEvents.json (64x V86 = 1, 1x V86 = 2). This plugin multiplies each
 * positive constant by Sanity Loss Scale (default 10) inside the in-memory
 * event data - so every Sanity drop, from any source, is x10 the vanilla
 * amount before CE187 applies it.
 *
 * Deliberately untouched:
 * - The cache re-applications (`V86 += V88` in CE342-344): cached overflow is
 *   already-scaled leftover, so scaling them again would double-count.
 * - The zero resets (`V86 = 0`).
 * - CE187 itself, the walls, the 0 floor, the cache flow and the wall-break
 *   events stay exactly vanilla - sanity can never be pushed past a wall or
 *   below 0.
 * - The one scripted sanity change outside this register - the first stream
 *   event setting V59 = 99 directly - is a one-off story value, not scaled.
 *
 * The patch lives in memory only: no game data file on disk is modified, and
 * it re-applies on every boot (also after a GameUpdate restores data files).
 *
 * Loaded by the local-plugins configurator from local-plugins/honomi/.
 * PluginManager.parameters is empty, so the fallback default below applies;
 * tune it in this file.
 * ============================================================================
 */

(function() {
    'use strict';

    const PLUGIN_NAME = 'SanityScale';
    const params = PluginManager.parameters(PLUGIN_NAME);

    let sanityLossScale = Number(params['sanityLossScale'] != null && params['sanityLossScale'] !== '' ? params['sanityLossScale'] : 10);
    if (!Number.isFinite(sanityLossScale) || sanityLossScale <= 0) sanityLossScale = 10;

    function fxLog(label, data) {
        console.log('[SanityScale] ' + label, data !== undefined ? data : '');
    }

    // ----- scale every vanilla Sanity damage source at its register ----------
    const SANITY_DAMAGE_VAR = 86; // V86 理性値減少量

    function patchList(list) {
        let patched = 0;
        for (const command of list || []) {
            if (!command || command.code !== 122) continue;
            const p = command.parameters;
            // Control Variables: SET V86 = <positive constant> (a damage amount)
            if (p[0] === SANITY_DAMAGE_VAR && p[1] === SANITY_DAMAGE_VAR &&
                p[2] === 0 && p[3] === 0 && p[4] > 0) {
                p[4] = p[4] * sanityLossScale;
                patched++;
            }
        }
        return patched;
    }

    function patchSanitySources() {
        const commonEvents = $dataCommonEvents;
        if (!commonEvents || !commonEvents.length) {
            console.error('[SanityScale] $dataCommonEvents not found - sanity scaling skipped.');
            return;
        }
        let patched = 0;
        for (const ce of commonEvents) {
            if (ce && Array.isArray(ce.list)) patched += patchList(ce.list);
        }
        fxLog('SANITY_SOURCES_PATCHED', { damageWrites: patched, scale: sanityLossScale });
    }

    const _DataManager_isDatabaseLoaded = DataManager.isDatabaseLoaded;
    DataManager.isDatabaseLoaded = function() {
        const loaded = _DataManager_isDatabaseLoaded.call(this);
        if (loaded && $dataCommonEvents && !$dataCommonEvents._sanityScalePatched) {
            $dataCommonEvents._sanityScalePatched = true;
            patchSanitySources();
        }
        return loaded;
    };

})();
