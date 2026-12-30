//=============================================================================
// CoordDisplay.js
//=============================================================================
// PORT NOTES (merged from CoordDisplay_MV.js and the MZ CoordDisplay.js):
//   - The display is a plain Sprite + Bitmap, NOT a Window. Both engines'
//     WindowLayer crops lower windows inside any higher window's rectangle:
//     MV erases its render texture inside every child window's rect before
//     that window draws (renderer.clear() behind a scissor mask in WebGL,
//     clearRect() on the canvas path); MZ renders child windows topmost-first
//     and stamps each window's rectangle into the stencil buffer
//     (blendFunc(ZERO, ONE) + stencil REPLACE) after drawing it. Same effect:
//     ANY window above the message window crops the textbox, even one with
//     opacity 0. Sprites are not windows: they never trigger that erase and
//     draw with plain alpha on top. (VX Ace blended windows with plain alpha,
//     which is why the old Ace version could sit above the textbox; MV and
//     MZ both cannot. MZ verified against rmmz corescripts @ 6e8334a,
//     WindowLayer.prototype.render.)
//   - The old MZ approach (a Window_Base pinned to the bottom of the window
//     layer with addChildAt(win, 0)) is gone on purpose. Do not keep a
//     Window-based fallback: windows crop by design.
//   - Map label format is settled: always "#<id> <name>" (id first, name
//     only when the map has one). Both engines render identically; there
//     are no engine branches in this plugin - the sprite approach sidesteps
//     every Window/WindowLayer difference between MV and MZ.
//=============================================================================

/*:
 * @target MV MZ
 * @plugindesc Shows the map name/id and player coordinates, anchored to a screen corner or edge.
 * @author Claude
 *
 * @param fontSize
 * @text Font Size
 * @type number
 * @min 8
 * @default 18
 *
 * @param textColor
 * @text Text Color
 * @desc CSS color string.
 * @default #ffffff
 *
 * @param xDecimals
 * @text X Decimals
 * @type number
 * @min 0
 * @max 3
 * @default 0
 *
 * @param yDecimals
 * @text Y Decimals
 * @type number
 * @min 0
 * @max 3
 * @default 0
 *
 * @param shadowColor
 * @text Shadow Color
 * @desc CSS color string for the drop shadow, keeps text legible over any background. Set alpha to 0 to disable.
 * @default rgba(0,0,0,0.6)
 *
 * @param padding
 * @text Corner Padding
 * @type number
 * @min 0
 * @default 8
 *
 * @param position
 * @text Screen Position
 * @desc Where to anchor the display: any corner or the middle of any edge.
 * @type select
 * @option Top Left
 * @value topLeft
 * @option Top Center
 * @value topCenter
 * @option Top Right
 * @value topRight
 * @option Middle Left
 * @value middleLeft
 * @option Middle Right
 * @value middleRight
 * @option Bottom Left
 * @value bottomLeft
 * @option Bottom Center
 * @value bottomCenter
 * @option Bottom Right
 * @value bottomRight
 * @default bottomRight
 *
 * @help CoordDisplay.js
 *
 * Displays "#MapID MapName - X;Y" anchored at a corner or edge-midpoint of
 * the map screen (configurable via the Screen Position parameter). The map
 * id always shows; the map name is appended only when the map actually
 * has one, so a map with no display name shows just the id.
 * X and Y decimal precision are configurable separately (player position
 * is fractional while moving).
 *
 * The display is a plain sprite, not a window, so it stays visible at all
 * times and never crops the textbox. Both engines' window layers erase
 * lower windows wherever a higher window sits - even a fully transparent
 * one - so no window can float above the message window without cutting a
 * hole in it. A sprite takes no part in that compositing: the text simply
 * draws over the map and over any window (message, choices, map name).
 *
 * Works in RPG Maker MV and MZ. No plugin commands. Just add to the plugin
 * list and turn it on.
 */

(() => {
    "use strict";

    const pluginName = "CoordDisplay";
    const params = PluginManager.parameters(pluginName);
    const fontSize     = Number(params.fontSize || 18);
    const textColor    = String(params.textColor || "#ffffff");
    const shadowColor  = String(params.shadowColor || "rgba(0,0,0,0.6)");
    const xDecimals    = Number(params.xDecimals || 0);
    const yDecimals    = Number(params.yDecimals || 0);
    const padding      = Number(params.padding || 8);
    const position     = String(params.position || "bottomRight");

    // Maps each of the 8 anchor points to a horizontal/vertical zone and
    // the text alignment that reads naturally from that zone.
    const POSITION_LAYOUT = {
        topLeft:      { h: "left",   v: "top",    align: "left"   },
        topCenter:    { h: "center", v: "top",    align: "center" },
        topRight:     { h: "right",  v: "top",    align: "right"  },
        middleLeft:   { h: "left",   v: "middle", align: "left"   },
        middleRight:  { h: "right",  v: "middle", align: "right"  },
        bottomLeft:   { h: "left",   v: "bottom", align: "left"   },
        bottomCenter: { h: "center", v: "bottom", align: "center" },
        bottomRight:  { h: "right",  v: "bottom", align: "right"  }
    };

    function getLayout() {
        return POSITION_LAYOUT[position] || POSITION_LAYOUT.bottomRight;
    }

    // "#<id> <name>" - the id always shows (that is the part that matters);
    // the name is only appended when the map actually has one. Nothing can
    // hide the id or the name.
    function currentMapLabel() {
        const id = String($gameMap.mapId());
        const name = $gameMap && typeof $gameMap.displayName === "function"
            ? $gameMap.displayName()
            : $dataMap && $dataMap.displayName;
        return name ? `#${id} ${name}` : `#${id}`;
    }

    function computeRect(width, height, layout) {
        let x;
        if (layout.h === "left") {
            x = padding;
        } else if (layout.h === "center") {
            x = Math.round((Graphics.boxWidth - width) / 2);
        } else {
            x = Graphics.boxWidth - width - padding;
        }

        let y;
        if (layout.v === "top") {
            y = padding;
        } else if (layout.v === "middle") {
            y = Math.round((Graphics.boxHeight - height) / 2);
        } else {
            y = Graphics.boxHeight - height - padding;
        }

        return { x: x, y: y, width: width, height: height };
    }

    function Sprite_CoordDisplay() {
        this.initialize.apply(this, arguments);
    }

    Sprite_CoordDisplay.prototype = Object.create(Sprite.prototype);
    Sprite_CoordDisplay.prototype.constructor = Sprite_CoordDisplay;

    Sprite_CoordDisplay.prototype.initialize = function() {
        Sprite.prototype.initialize.call(this);

        // Bitmap.width is the text box; never store into this._width/
        // this._height here - Sprite uses those fields for its frame.
        // 320: the old 240 fit "Name - X;Y"; the "#<id> " prefix added
        // by the id+name label needs the extra headroom.
        const width = 320;
        const lineHeight = fontSize + 8;
        // +2 so the (1,1) shadow pass can never clip at the bitmap edge.
        const height = lineHeight + 2;
        this._lineHeight = lineHeight;
        this._layout = getLayout();
        this._lastText = null;
        this._lastBoxWidth = Graphics.boxWidth;
        this._lastBoxHeight = Graphics.boxHeight;

        this.bitmap = new Bitmap(width, height);
        this.reposition();

        this.refresh();
    };

    Sprite_CoordDisplay.prototype.buildText = function() {
        const x = $gamePlayer.x.toFixed(xDecimals);
        const y = $gamePlayer.y.toFixed(yDecimals);
        return `${currentMapLabel()} - ${x};${y}`;
    };

    // Re-anchors the sprite for the current layout / screen size.
    Sprite_CoordDisplay.prototype.reposition = function() {
        const rect = computeRect(this.bitmap.width, this.bitmap.height, this._layout);
        this.move(rect.x, rect.y);
    };

    Sprite_CoordDisplay.prototype.refresh = function() {
        const text = this.buildText();
        this._lastText = text;

        const bitmap = this.bitmap;
        bitmap.clear();
        bitmap.fontSize = fontSize;
        // Bold only applies on cores whose Bitmap supports fontBold.
        bitmap.fontBold = true;

        const align = this._layout.align;
        const width = bitmap.width;

        // Shadow pass first (offset by 1px), then the main text on top.
        // Keeps the text legible over any background it happens to sit on.
        bitmap.textColor = shadowColor;
        bitmap.drawText(text, 1, 1, width, this._lineHeight, align);

        bitmap.textColor = textColor;
        bitmap.drawText(text, 0, 0, width, this._lineHeight, align);
    };

    Sprite_CoordDisplay.prototype.update = function() {
        Sprite.prototype.update.call(this);

        // Re-anchor if the game resolution changed at runtime.
        if (Graphics.boxWidth !== this._lastBoxWidth ||
            Graphics.boxHeight !== this._lastBoxHeight) {
            this._lastBoxWidth = Graphics.boxWidth;
            this._lastBoxHeight = Graphics.boxHeight;
            this.reposition();
        }

        const text = this.buildText();
        if (text !== this._lastText) {
            this.refresh();
        }
    };

    const _Scene_Map_createAllWindows = Scene_Map.prototype.createAllWindows;
    Scene_Map.prototype.createAllWindows = function () {
        _Scene_Map_createAllWindows.call(this);
        this._coordDisplaySprite = new Sprite_CoordDisplay();
        // Scene-level child added after the window layer: a sprite renders
        // with plain alpha and never triggers WindowLayer's per-window
        // erase/stencil marking, so it sits on top of the textbox without
        // cropping it.
        this.addChild(this._coordDisplaySprite);
    };
})();
