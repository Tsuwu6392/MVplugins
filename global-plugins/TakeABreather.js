//=============================================================================
// RPG Maker MV + MZ - Take a Breather
//=============================================================================

/*:
 * @target MV MZ
 * @plugindesc Adds a "Take a Breather" battle command. Heals the user but
 * makes them more susceptible to status effects for the rest of the turn.
 * @author You
 *
 * @param HealPercent
 * @text Heal Percent
 * @desc Percent of MaxHP healed. 20 = 20%.
 * @type number
 * @min 0
 * @max 100
 * @default 20
 *
 * @param CommandName
 * @text Command Name
 * @desc Name shown in the actor command window.
 * @type text
 * @default Take a Breather
 *
 * @param VulnerableStateId
 * @text Vulnerable State ID
 * @desc Optional state ID to apply for visibility. 0 = use internal flag only.
 * @type state
 * @default 0
 *
 * @param StateRateMultiplier
 * @text State Rate Multiplier
 * @desc Multiplier applied to incoming state rates while vulnerable. 1.5 = +50%.
 * @type number
 * @decimals 2
 * @min 0
 * @default 1.5
 *
 * @param HpFloor
 * @text HP Floor
 * @desc Minimum HP the battler is left at when taking lethal damage. 0 = normal.
 * @type number
 * @min 0
 * @default 0
 *
 * @help
 * TakeABreather.js
 *
 * Works in both RPG Maker MV and MZ. Save this file as TakeABreather.js
 * (no spaces) in your js/plugins folder. PluginManager.parameters() looks
 * up parameters by filename, so a mismatched name causes every parameter
 * to silently fall back to its default.
 *
 * Note on large heal percentages: HP gains are clamped at MaxHP by the
 * engine (setHp), so a breather from high HP shows a smaller gain than
 * the configured percent — everyone still uses the same configured
 * percent.
 *
 * Adds a new battle command to every actor: "Take a Breather".
 *   - Heals the user for a % of MaxHP (default 20%).
 *   - Applies a hidden "vulnerable" flag to the user until end of turn.
 *   - While vulnerable, incoming state application rates are multiplied
 *     by a configurable factor (default 1.5x).
 *
 * Optional: point "Vulnerable State ID" at a state in your database if you
 * want a visible icon. Set it to 0 to use the internal flag only.
 *
 * Optional: "HP Floor" prevents death from lethal damage. Set to 1 to make
 * the user survive at 1 HP. Set to 0 for normal behavior. Applies only to
 * actors (the party) during battle — enemies are untouched and remain
 * killable, and the floor is automatically suspended whenever the battle
 * was flagged "Can Lose" via the Battle Processing event command, so a
 * scripted defeat still actually kills the party. Applies to all in-battle
 * HP loss for actors while active, not just Breather vulnerability. This
 * is intentional: it's meant to be an always-on anti-death net for normal
 * battles, not something scoped to the breather mechanic.
 *
 * Compatibility: the pending breather action is removed from the battle
 * queue before other processTurn plugins run. Some plugins assume every
 * queued action carries a skill/item object and read its meta without a
 * null check — the intentionally itemless breather action would crash
 * them (observed with ExecuteCommonEventBeforeAttack.js).
 *
 * Parameter keys: this file reads camelCase keys ("HealPercent") and, as a
 * fallback, the older spaced keys ("Heal Percent") used by pre-merge MV
 * installs. Existing saves' parameter values keep working either way.
 *
 * No plugin commands. No database edits required.
 */

(function() {
    'use strict';

    // Standard plugin version marker (read by diagnostics; bump on changes).
    var Imported = Imported || {};
    Imported.TakeABreather = 1.02;

    function numberParam(value, fallback) {
        if (value === undefined || value === null || value === '') {
            return fallback;
        }
        var parsed = Number(value);
        return isFinite(parsed) ? parsed : fallback;
    }

    var params = PluginManager.parameters('TakeABreather');

    // Reads a parameter under its camelCase key first, then the spaced key
    // used by pre-merge MV installs, so both generations of plugins.js keep
    // working against this one file.
    function paramValue(camel, spaced) {
        if (params[camel] !== undefined) return params[camel];
        return params[spaced];
    }

    var HEAL_PERCENT       = numberParam(paramValue('HealPercent', 'Heal Percent'), 20);
    var COMMAND_NAME       = String(paramValue('CommandName', 'Command Name') || 'Take a Breather');
    var VULN_STATE_ID      = numberParam(paramValue('VulnerableStateId', 'Vulnerable State ID'), 0);
    var STATE_RATE_MULT    = numberParam(paramValue('StateRateMultiplier', 'State Rate Multiplier'), 1.5);
    var HP_FLOOR           = numberParam(paramValue('HpFloor', 'HP Floor'), 0);

    //---------------------------------------------------------------------
    // Game_Battler - vulnerability flag
    //---------------------------------------------------------------------

    var _Game_Battler_initMembers = Game_Battler.prototype.initMembers;
    Game_Battler.prototype.initMembers = function() {
        _Game_Battler_initMembers.call(this);
        this._breatherVulnerable = false;
    };

    Game_Battler.prototype.setBreatherVulnerable = function(value) {
        this._breatherVulnerable = !!value;
        if (VULN_STATE_ID > 0) {
            if (value) {
                this.addState(VULN_STATE_ID);
            } else {
                this.removeState(VULN_STATE_ID);
            }
        }
    };

    Game_Battler.prototype.isBreatherVulnerable = function() {
        return !!this._breatherVulnerable;
    };

    //---------------------------------------------------------------------
    // Game_Battler - stateRate multiplier while vulnerable
    //---------------------------------------------------------------------

    var _Game_Battler_stateRate = Game_Battler.prototype.stateRate;
    Game_Battler.prototype.stateRate = function(stateId) {
        var rate = _Game_Battler_stateRate.call(this, stateId);
        if (this.isBreatherVulnerable()) {
            rate *= STATE_RATE_MULT;
        }
        return rate;
    };

    //---------------------------------------------------------------------
    // Game_Actor - HP floor (optional non-lethal mode for the PARTY only).
    // Patched on Game_Actor, not Game_Battler, so enemies are unaffected
    // and remain killable. Only applies during battle, and is suspended
    // whenever BattleManager.canLose() is true — i.e. the battle was set
    // up with the "Can Lose" option on the "Battle Processing" event
    // command, RPG Maker's standard way to script a loss without kicking
    // to the Game Over screen. That lets a scripted defeat actually kill
    // the party as intended, instead of everyone bobbing at HP_FLOOR.
    // Caveat: this only catches losses scripted through that flag. A
    // death forced via a Common Event's "Change HP" command outside a
    // Can-Lose battle will still be floored, since there's no generic
    // signal to detect "this HP=0 is intentional" in that case.
    //---------------------------------------------------------------------

    if (HP_FLOOR > 0) {
        var _Game_Actor_setHp = Game_Actor.prototype.setHp;
        Game_Actor.prototype.setHp = function(hp) {
            var inBattle = $gameParty && $gameParty.inBattle && $gameParty.inBattle();
            var canLose = inBattle && BattleManager && BattleManager.canLose && BattleManager.canLose();
            var floored = inBattle && !canLose ? Math.max(hp, HP_FLOOR) : hp;
            _Game_Actor_setHp.call(this, floored);
        };
    }

    //---------------------------------------------------------------------
    // Game_Actor - breather action
    //---------------------------------------------------------------------

    Game_Actor.prototype.performBreather = function() {
        var heal = Math.floor(this.mhp * HEAL_PERCENT / 100);
        this.gainHp(heal);
        this.startDamagePopup && this.startDamagePopup();
        this.setBreatherVulnerable(true);
    };

    //---------------------------------------------------------------------
    // Window_ActorCommand - add the command
    //---------------------------------------------------------------------

    var _Window_ActorCommand_makeCommandList = Window_ActorCommand.prototype.makeCommandList;
    Window_ActorCommand.prototype.makeCommandList = function() {
        _Window_ActorCommand_makeCommandList.call(this);
        if (this._actor) {
            this.addCommand(COMMAND_NAME, 'breather', this._actor.canMove());
        }
    };

    //---------------------------------------------------------------------
    // Scene_Battle - handle command selection and execution
    //---------------------------------------------------------------------

    var _Scene_Battle_createActorCommandWindow = Scene_Battle.prototype.createActorCommandWindow;
    Scene_Battle.prototype.createActorCommandWindow = function() {
        _Scene_Battle_createActorCommandWindow.call(this);
        this._actorCommandWindow.setHandler('breather', this.commandBreather.bind(this));
    };

    // The breather takes effect immediately and consumes the actor's action
    // slot. Mark the slot so it is skipped when its turn comes up instead of
    // being left as an unset (null-item) action.
    var _Game_Action_prepare = Game_Action.prototype.prepare;
    Game_Action.prototype.prepare = function() {
        if (this._takabSkip) {
            return;
        }
        _Game_Action_prepare.call(this);
    };

    var _Game_Action_needsSelection = Game_Action.prototype.needsSelection;
    Game_Action.prototype.needsSelection = function() {
        if (this._takabSkip) {
            return false;
        }
        return _Game_Action_needsSelection.call(this);
    };

    var _Game_Action_isValid = Game_Action.prototype.isValid;
    Game_Action.prototype.isValid = function() {
        if (this._takabSkip) {
            return false;
        }
        return _Game_Action_isValid.call(this);
    };

    Scene_Battle.prototype.commandBreather = function() {
        var actor = BattleManager.actor();
        var action = BattleManager.inputtingAction();
        if (actor && action) {
            action._takabSkip = true;
            actor.performBreather();
            this.onSelectAction();
        } else {
            this.selectNextCommand();
        }
    };

    //---------------------------------------------------------------------
    // BattleManager - discard the breather action before other plugins see it
    //
    // The breather action is intentionally itemless: its Game_Item has no
    // data class, so Game_Item.object() returns null. Stock BattleManager
    // never touches the item — its processTurn asks prepare() (no-op here)
    // and isValid() (false here), then discards the action via
    // removeCurrentAction(). Plugins that wrap processTurn are not always
    // so careful: some games ship plugins such as
    // ExecuteCommonEventBeforeAttack.js, which read
    // action.item().meta.eventId on every queued action without a null
    // check and throw "Cannot read property 'meta' of null" on the
    // itemless breather action.
    //
    // This wrapper therefore removes the skip-marked action from the
    // subject's queue before any inner processTurn wrapper runs (this
    // plugin loads after that one, so this is the outer layer).
    // removeCurrentAction() is exactly what stock MV ends up executing
    // for this action, and the subject is not advanced, so the next
    // processTurn call takes the normal null-action path
    // (onAllActionsEnd -> next subject). Games without such plugins
    // behave identically: the action is dropped and the turn moves on.
    //---------------------------------------------------------------------

    var _BattleManager_processTurn = BattleManager.processTurn;
    BattleManager.processTurn = function() {
        var subject = this._subject;
        var action = subject && subject.currentAction();
        if (action && action._takabSkip) {
            subject.removeCurrentAction();
            return;
        }
        _BattleManager_processTurn.call(this);
    };

    //---------------------------------------------------------------------
    // Cleanup - clear the flag at end of turn and end of battle
    //---------------------------------------------------------------------

    var _BattleManager_endTurn = BattleManager.endTurn;
    BattleManager.endTurn = function() {
        _BattleManager_endTurn.call(this);
        this.clearBreatherFlags();
    };

    var _BattleManager_endBattle = BattleManager.endBattle;
    BattleManager.endBattle = function(result) {
        this.clearBreatherFlags();
        _BattleManager_endBattle.call(this, result);
    };

    BattleManager.clearBreatherFlags = function() {
        if ($gameParty && $gameParty.members) {
            $gameParty.members().forEach(function(actor) {
                actor.setBreatherVulnerable(false);
            });
        }
        if ($gameTroop && $gameTroop.members) {
            $gameTroop.members().forEach(function(enemy) {
                enemy.setBreatherVulnerable(false);
            });
        }
    };

})();
