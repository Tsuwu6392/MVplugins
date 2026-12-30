//=============================================================================
// RPG Maker MZ - HirokaFreezeStageTimer
//=============================================================================
/*:
 * @target MZ
 * @plugindesc Freezes the quest stage countdown timer added by HirokaHeader (QuestHeaderController). v1.0.0
 * @author Wrench
 * @base PluginCommonBase
 * @base HirokaHeader
 * @orderAfter HirokaHeader
 *
 * @help HirokaFreezeStageTimer.js
 *
 * Version: 1.0.0
 *
 * ============================================================================
 * What this does
 * ============================================================================
 * The stage countdown is managed by QuestHeaderController in HirokaHeader.js
 * (window.questHeaderController). Its updateRemainTime() is the only place
 * the remaining time ever decreases: it accumulates Date.now() deltas into
 * totalErappsed and recomputes remainTime = timeLimitMillis - (totalErappsed
 * - totalPausedMillis). The clock is armed on stage start by
 * HirokaQuestController.startStage() -> startTimeCount().
 *
 * While this plugin is enabled, updateRemainTime() never accumulates elapsed
 * time, so the displayed countdown and getRemainTime() stay at the full time
 * limit for the whole stage. Because HirokaQuestController.updateRunning()
 * triggers timeupStage() only when getRemainTime() <= 0, time-up can never
 * fire.
 *
 * The game's own pause/resume state machine (pauseTimeCount/resumeTimeCount,
 * driven by pauseStage/resumeStage while events run) is left untouched and
 * keeps working. Follower/aphrodisiac/rescue counters and the HUD still
 * render normally. The random log-event spawner (updateEventLog) runs on its
 * own clock and is unaffected.
 *
 * ============================================================================
 * Toggle
 * ============================================================================
 * - Plugin parameter "enabled" (default true).
 * - Plugin command "setTimerFreeze" toggles it at runtime. Un-freezing is
 *   seamless: while frozen the elapsed-time anchor (lastUpdatedTime) is kept
 *   current, so resuming counts from the exact frozen moment with no jump.
 *
 * ============================================================================
 * Notes
 * ============================================================================
 * - If window.questHeaderController is missing (HirokaHeader not loaded),
 *   this plugin logs an error to the console and does nothing; it never
 *   fakes a class.
 * - No save data is touched; the timer is runtime state recreated on each
 *   stage setup.
 */

(() => {
    "use strict";

    const pluginName = "HirokaFreezeStageTimer";
    const script = document.currentScript;
    const param = PluginManagerEx.createParameter(script);

    const controllerClass = window.questHeaderController;
    if (!controllerClass || typeof controllerClass.prototype.updateRemainTime !== "function") {
        console.error(
            `[${pluginName}] window.questHeaderController (HirokaHeader.js) not found ` +
            `or updateRemainTime() is missing; timer freeze NOT installed. ` +
            `Check that HirokaHeader loads before this plugin.`
        );
        return;
    }

    // Original countdown tick from HirokaHeader.js QuestHeaderController.
    const originalUpdateRemainTime = controllerClass.prototype.updateRemainTime;

    controllerClass.prototype.updateRemainTime = function() {
        if (!param.enabled) {
            originalUpdateRemainTime.call(this);
            return;
        }
        // Frozen: do not accumulate elapsed time, do not recompute remainTime.
        // Keep the anchor current so a later un-freeze resumes counting from
        // the frozen moment with zero time jump.
        if (this.state === "running") {
            this.lastUpdatedTime = this.getCurrentTime();
        }
    };

    console.log(
        `[${pluginName}] stage timer freeze installed on ` +
        `QuestHeaderController.updateRemainTime (source: HirokaHeader.js)`
    );

    //========================================================================
    // Plugin commands
    //========================================================================
    PluginManagerEx.registerCommand(script, "setTimerFreeze", args => {
        param.enabled = !!args.enabled;
        console.log(`[${pluginName}] timer freeze = ${param.enabled}`);
    });
})();
