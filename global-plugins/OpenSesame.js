//=============================================================================
// OpenSesame.js
//=============================================================================
/*:
 * @target MV MZ
 * @plugindesc Hotkey-opened item / weapon / armor editor. (MV + MZ)
 * @author Alfred
 *
 * @param Hotkey
 * @desc Key that opens/closes the editor: A-Z, 0-9 or F1-F12.
 * @type string
 * @default B
 *
 * @param Hide Unnamed
 * @desc Hide database entries with no name or starting with "---".
 * @type boolean
 * @default true
 *
 * @help
 * Save as js/plugins/OpenSesame.js and enable it in the Plugin Manager.
 * Press the hotkey on the map to open.
 *
 *   Category bar   Left/Right pick, OK enter, Cancel close
 *   Item list      Left/Right      -1 / +1
 *                  Shift+Left/Right -10 / +10
 *                  Tap Shift       show/hide description tooltip
 *                  OK              exact amount box
 *                  Q / W (PageUp/PageDown)  switch category
 *   Amount box     Type digits (top row), Backspace to delete
 *                  Left/Right -1/+1, Down/Up -10/+10
 *                  OK apply, Cancel discard
 *                  Mouse: wheel adjusts; click left third -1,
 *                  right third +1, middle applies
 *
 * Amounts are capped at the game's own max (normally 99).
 * Equipped gear is not counted or removed.
 * The hotkey overrides any existing binding on that key, so avoid
 * Q, W, X and Z.
 */

(function() {
    'use strict';

    var isMZ = Utils.RPGMAKER_NAME === 'MZ';
    var params = PluginManager.parameters('OpenSesame');
    var hideUnnamed = String(params['Hide Unnamed'] || 'true') !== 'false';
    var ACTION = 'openSesame';

    function keyCodeOf(name) {
        var key = String(name || '').trim().toUpperCase();
        if (/^[A-Z0-9]$/.test(key)) return key.charCodeAt(0);
        var f = /^F([1-9]|1[0-2])$/.exec(key);
        return f ? 111 + Number(f[1]) : 66; // fallback: B
    }

    Input.keyMapper[keyCodeOf(params['Hotkey'] || 'B')] = ACTION;

    var tooltipOn = false; // remembered until the game is closed

    function databaseFor(category) {
        var data = category === 'weapon' ? $dataWeapons :
                   category === 'armor' ? $dataArmors : $dataItems;
        return data.filter(function(item) {
            if (!item) return false;
            if (!hideUnnamed) return true;
            return item.name !== '' && item.name.indexOf('---') !== 0;
        });
    }

    function setAmount(item, amount) {
        var target = Math.max(0, Math.min(amount, $gameParty.maxItems(item)));
        $gameParty.gainItem(item, target - $gameParty.numItems(item), false);
    }

    // Shared MV/MZ constructor for plain selectable windows
    function initSelectable(win, x, y, width, height) {
        if (isMZ) {
            Window_Selectable.prototype.initialize.call(
                win, new Rectangle(x, y, width, height));
        } else {
            Window_Selectable.prototype.initialize.call(win, x, y, width, height);
        }
    }

    //-------------------------------------------------------------------------
    // Category bar
    //-------------------------------------------------------------------------
    function Window_SesameCategory() {
        this.initialize.apply(this, arguments);
    }
    Window_SesameCategory.prototype = Object.create(Window_HorzCommand.prototype);
    Window_SesameCategory.prototype.constructor = Window_SesameCategory;

    Window_SesameCategory.prototype.initialize = function(y, height) {
        if (isMZ) {
            Window_HorzCommand.prototype.initialize.call(
                this, new Rectangle(0, y, Graphics.boxWidth, height));
        } else {
            Window_HorzCommand.prototype.initialize.call(this, 0, y);
        }
    };

    Window_SesameCategory.prototype.windowWidth = function() {
        return Graphics.boxWidth;
    };

    Window_SesameCategory.prototype.maxCols = function() {
        return 3;
    };

    Window_SesameCategory.prototype.makeCommandList = function() {
        this.addCommand(TextManager.item, 'item');
        this.addCommand(TextManager.weapon, 'weapon');
        this.addCommand(TextManager.armor, 'armor');
    };

    Window_SesameCategory.prototype.update = function() {
        Window_HorzCommand.prototype.update.call(this);
        if (this._list_) this._list_.setCategory(this.currentSymbol());
    };

    Window_SesameCategory.prototype.setListWindow = function(listWindow) {
        this._list_ = listWindow;
        listWindow.setCategory(this.currentSymbol());
    };

    //-------------------------------------------------------------------------
    // Item list
    //-------------------------------------------------------------------------
    function Window_SesameList() {
        this.initialize.apply(this, arguments);
    }
    Window_SesameList.prototype = Object.create(Window_Selectable.prototype);
    Window_SesameList.prototype.constructor = Window_SesameList;

    Window_SesameList.prototype.initialize = function(x, y, width, height) {
        this._data = [];
        this._category = null;
        initSelectable(this, x, y, width, height);
    };

    Window_SesameList.prototype.setCategory = function(category) {
        if (this._category === category) return;
        this._category = category;
        this._data = databaseFor(category);
        this.setTopRow(0);
        this.refresh();
    };

    Window_SesameList.prototype.maxItems = function() {
        return this._data ? this._data.length : 0;
    };

    Window_SesameList.prototype.item = function() {
        return this._data[this.index()];
    };

    Window_SesameList.prototype.drawItem = function(index) {
        var item = this._data[index];
        if (!item) return;
        var rect = this.itemRect(index);
        var countWidth = this.textWidth('< 0000 >');
        var nameWidth = rect.width - countWidth - 24;
        var y = rect.y + Math.max(0, (rect.height - this.lineHeight()) / 2);
        this.drawItemName(item, rect.x + 8, y, nameWidth);
        this.resetTextColor();
        this.drawText('< ' + $gameParty.numItems(item) + ' >',
            rect.x + rect.width - countWidth - 8, y, countWidth, 'right');
    };

    Window_SesameList.prototype.adjust = function(direction) {
        var item = this.item();
        if (!item) return;
        var shift = Input.isPressed('shift');
        if (shift) this._shiftUsed = true;
        var step = shift ? 10 : 1;
        var before = $gameParty.numItems(item);
        setAmount(item, before + direction * step);
        if ($gameParty.numItems(item) !== before) {
            SoundManager.playCursor();
            this.redrawItem(this.index());
        }
    };

    Window_SesameList.prototype.update = function() {
        Window_Selectable.prototype.update.call(this);
        this.updateShiftTap();
    };

    // Toggle on release, so Shift+Left/Right doesn't also flip the tooltip
    Window_SesameList.prototype.updateShiftTap = function() {
        if (this.active && Input.isPressed('shift')) {
            this._shiftHeld = true;
            return;
        }
        if (this.active && this._shiftHeld && !this._shiftUsed) {
            tooltipOn = !tooltipOn;
            SoundManager.playCursor();
        }
        this._shiftHeld = false;
        this._shiftUsed = false;
    };

    Window_SesameList.prototype.cursorRight = function() {
        this.adjust(1);
    };

    Window_SesameList.prototype.cursorLeft = function() {
        this.adjust(-1);
    };

    //-------------------------------------------------------------------------
    // Description tooltip
    //-------------------------------------------------------------------------
    function Window_SesameTooltip() {
        this.initialize.apply(this, arguments);
    }
    Window_SesameTooltip.prototype = Object.create(Window_Base.prototype);
    Window_SesameTooltip.prototype.constructor = Window_SesameTooltip;

    Window_SesameTooltip.prototype.initialize = function(listWindow) {
        var width = Graphics.boxWidth;
        var height = Window_Base.prototype.fittingHeight.call(this, 2);
        if (isMZ) {
            Window_Base.prototype.initialize.call(
                this, new Rectangle(0, 0, width, height));
        } else {
            Window_Base.prototype.initialize.call(this, 0, 0, width, height);
        }
        this._list_ = listWindow;
        this._item = null;
        this.backOpacity = 255;
        this.visible = false;
    };

    Window_SesameTooltip.prototype.update = function() {
        Window_Base.prototype.update.call(this);
        var list = this._list_;
        var item = list.active ? list.item() : null;
        this.visible = tooltipOn && !!item;
        if (!this.visible) return;
        this.setItem(item);
        this.place(list);
    };

    Window_SesameTooltip.prototype.setItem = function(item) {
        if (this._item === item) return;
        this._item = item;
        this.contents.clear();
        this.drawTextEx(item.description || 'No description.', 8, 0,
            this.contents.width - 16);
    };

    // Below the selected row, or above it when there is no room
    Window_SesameTooltip.prototype.place = function(list) {
        var rect = list.itemRect(list.index());
        var top = list.y + list.padding + rect.y;
        var below = top + rect.height;
        this.y = below + this.height <= Graphics.boxHeight ?
            below : top - this.height;
    };

    //-------------------------------------------------------------------------
    // Exact amount box
    //-------------------------------------------------------------------------
    function Window_SesameAmount() {
        this.initialize.apply(this, arguments);
    }
    Window_SesameAmount.prototype = Object.create(Window_Selectable.prototype);
    Window_SesameAmount.prototype.constructor = Window_SesameAmount;

    Window_SesameAmount.prototype.initialize = function() {
        this._item = null;
        this._value = 0;
        this._typing = false;
        var width = Math.min(480, Graphics.boxWidth);
        // MZ's fittingHeight counts in itemHeight (2 lines here), MV's in lines
        var height = Window_Base.prototype.fittingHeight.call(this, isMZ ? 1 : 2);
        initSelectable(this, (Graphics.boxWidth - width) / 2,
            (Graphics.boxHeight - height) / 2, width, height);
        this.openness = 0;
    };

    Window_SesameAmount.prototype.maxItems = function() {
        return 1;
    };

    Window_SesameAmount.prototype.itemHeight = function() {
        return this.lineHeight() * 2;
    };

    Window_SesameAmount.prototype.setup = function(item) {
        this._item = item;
        this._value = $gameParty.numItems(item);
        this._typing = false;
        this.refresh();
        this.open();
        this.activate();
        this.select(0);
    };

    Window_SesameAmount.prototype.value = function() {
        return this._value;
    };

    Window_SesameAmount.prototype.setValue = function(value) {
        var max = $gameParty.maxItems(this._item);
        var next = Math.max(0, Math.min(value, max));
        if (next === this._value) return;
        this._value = next;
        SoundManager.playCursor();
        this.refresh();
    };

    Window_SesameAmount.prototype.step = function(delta) {
        this._typing = false;
        this.setValue(this._value + delta);
    };

    // The first digit replaces the old value, later digits append
    Window_SesameAmount.prototype.typeDigit = function(digit) {
        var base = this._typing ? this._value : 0;
        this._typing = true;
        this.setValue(base * 10 + digit);
    };

    Window_SesameAmount.prototype.backspace = function() {
        this._typing = true;
        this.setValue(Math.floor(this._value / 10));
    };

    Window_SesameAmount.prototype.drawItem = function() {
        if (!this._item) return;
        var rect = this.itemRect(0);
        var width = rect.width - 16;
        this.drawItemName(this._item, rect.x + 8, rect.y, width);
        this.resetTextColor();
        this.drawText('<   ' + this._value + ' / ' +
            $gameParty.maxItems(this._item) + '   >',
            rect.x + 8, rect.y + this.lineHeight(), width, 'center');
    };

    Window_SesameAmount.prototype.cursorRight = function() { this.step(1); };
    Window_SesameAmount.prototype.cursorLeft = function() { this.step(-1); };
    Window_SesameAmount.prototype.cursorUp = function() { this.step(10); };
    Window_SesameAmount.prototype.cursorDown = function() { this.step(-10); };

    // Replace the default scroll / click behaviour in both engines
    Window_SesameAmount.prototype.processWheel = function() {};
    Window_SesameAmount.prototype.processWheelScroll = function() {};
    Window_SesameAmount.prototype.processTouchScroll = function() {};

    Window_SesameAmount.prototype.processTouch = function() {
        if (!this.isOpenAndActive()) return;
        if (TouchInput.isCancelled()) {
            this.processCancel();
            return;
        }
        if (TouchInput.wheelY < 0) this.step(1);
        if (TouchInput.wheelY > 0) this.step(-1);
        if (!TouchInput.isTriggered()) return;
        var x = TouchInput.x - (Graphics.width - Graphics.boxWidth) / 2 - this.x;
        var y = TouchInput.y - (Graphics.height - Graphics.boxHeight) / 2 - this.y;
        if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
        if (x < this.width / 3) {
            this.step(-1);
        } else if (x >= this.width * 2 / 3) {
            this.step(1);
        } else {
            this.processOk();
        }
    };

    //-------------------------------------------------------------------------
    // Scene
    //-------------------------------------------------------------------------
    function Scene_OpenSesame() {
        this.initialize.apply(this, arguments);
    }
    Scene_OpenSesame.prototype = Object.create(Scene_MenuBase.prototype);
    Scene_OpenSesame.prototype.constructor = Scene_OpenSesame;

    Scene_OpenSesame.prototype.create = function() {
        Scene_MenuBase.prototype.create.call(this);
        this.createCategoryWindow();
        this.createListWindow();
        this.addWindow(new Window_SesameTooltip(this._listWindow));
        this.createAmountWindow();
    };

    Scene_OpenSesame.prototype.createCategoryWindow = function() {
        // MZ reserves a strip for its touch buttons
        var top = 0;
        if (isMZ && this.buttonAreaTop() === 0) top = this.buttonAreaBottom();
        var height = Window_Base.prototype.fittingHeight.call(
            Window_Selectable.prototype, 1);
        if (isMZ) height = this.calcWindowHeight(1, true);
        this._categoryWindow = new Window_SesameCategory(top, height);
        this._categoryWindow.setHandler('ok', this.onCategoryOk.bind(this));
        this._categoryWindow.setHandler('cancel', this.popScene.bind(this));
        this.addWindow(this._categoryWindow);
    };

    Scene_OpenSesame.prototype.createListWindow = function() {
        var y = this._categoryWindow.y + this._categoryWindow.height;
        var bottom = Graphics.boxHeight;
        if (isMZ && this.buttonAreaTop() > 0) bottom = this.buttonAreaTop();
        this._listWindow = new Window_SesameList(
            0, y, Graphics.boxWidth, bottom - y);
        this._listWindow.setHandler('ok', this.onListOk.bind(this));
        this._listWindow.setHandler('cancel', this.onListCancel.bind(this));
        this._listWindow.setHandler('pagedown', this.cycle.bind(this, 1));
        this._listWindow.setHandler('pageup', this.cycle.bind(this, -1));
        this.addWindow(this._listWindow);
        this._categoryWindow.setListWindow(this._listWindow);
    };

    Scene_OpenSesame.prototype.createAmountWindow = function() {
        this._amountWindow = new Window_SesameAmount();
        this._amountWindow.setHandler('ok', this.onAmountOk.bind(this));
        this._amountWindow.setHandler('cancel', this.closeAmount.bind(this));
        this.addWindow(this._amountWindow);
    };

    Scene_OpenSesame.prototype.onCategoryOk = function() {
        this._listWindow.activate();
        this._listWindow.select(0);
    };

    Scene_OpenSesame.prototype.onListCancel = function() {
        this._listWindow.deselect();
        this._categoryWindow.activate();
    };

    Scene_OpenSesame.prototype.cycle = function(direction) {
        var index = (this._categoryWindow.index() + direction + 3) % 3;
        this._categoryWindow.select(index);
        this._listWindow.setCategory(this._categoryWindow.currentSymbol());
        this.onCategoryOk();
    };

    Scene_OpenSesame.prototype.onListOk = function() {
        var item = this._listWindow.item();
        if (item) {
            this._amountWindow.setup(item);
        } else {
            this._listWindow.activate();
        }
    };

    Scene_OpenSesame.prototype.onAmountOk = function() {
        setAmount(this._listWindow.item(), this._amountWindow.value());
        this._listWindow.redrawItem(this._listWindow.index());
        this.closeAmount();
    };

    Scene_OpenSesame.prototype.closeAmount = function() {
        this._amountWindow.deactivate();
        this._amountWindow.close();
        this._listWindow.activate();
    };

    Scene_OpenSesame.prototype.start = function() {
        Scene_MenuBase.prototype.start.call(this);
        this._onDigitKey = this.onDigitKey.bind(this);
        document.addEventListener('keydown', this._onDigitKey);
    };

    Scene_OpenSesame.prototype.terminate = function() {
        document.removeEventListener('keydown', this._onDigitKey);
        Scene_MenuBase.prototype.terminate.call(this);
    };

    // Top-row digits only: numpad keys double as arrows in RPG Maker
    Scene_OpenSesame.prototype.onDigitKey = function(event) {
        var box = this._amountWindow;
        if (!box.active) return;
        if (event.keyCode >= 48 && event.keyCode <= 57) {
            box.typeDigit(event.keyCode - 48);
        } else if (event.keyCode === 8) {
            box.backspace();
        }
    };

    Scene_OpenSesame.prototype.update = function() {
        Scene_MenuBase.prototype.update.call(this);
        // A digit hotkey must not close the scene while typing an amount
        if (!this._amountWindow.active && Input.isTriggered(ACTION) &&
                !SceneManager.isSceneChanging()) {
            SoundManager.playCancel();
            this.popScene();
        }
    };

    //-------------------------------------------------------------------------
    // Hotkey on the map
    //-------------------------------------------------------------------------
    var _Scene_Map_update = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function() {
        _Scene_Map_update.call(this);
        if (Input.isTriggered(ACTION) && !SceneManager.isSceneChanging() &&
                !$gameMap.isEventRunning() && !$gameMessage.isBusy()) {
            SoundManager.playOk();
            SceneManager.push(Scene_OpenSesame);
        }
    };
})();
