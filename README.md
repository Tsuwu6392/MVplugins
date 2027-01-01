# Plugin Configurator

A local-only dev tool for RPG Maker MV and MZ projects. It:

1. Syncs plugin files into the game's `js/plugins` folder from two sources — a **global** folder (plugins shared across every game you work on) and a **game-specific** folder (plugins meant only for this one game) — copying any that are missing and overwriting any that are outdated (compared by content hash, not by date). A file present in both is taken from the game-specific folder, so it can override a global plugin for just that game.
2. Remembers, per game root, which global/game-specific folder pair you used last time as a **profile** — so switching back to a game you've already set up doesn't mean re-picking folders or re-disabling plugins that actually belong to some other game.
3. Parses each plugin's `@param` header block into a parameter schema.
4. Serves a small local web GUI to view/edit those parameters and each plugin's enabled/disabled status, reading and writing `js/plugins.js` directly — no RPG Maker editor required. Only plugins supplied by the configured repo folders are listed or editable; plugins that ship with the game stay untouched in `js/plugins.js`.

Not intended to be shipped to players — dev/testing tool only.

## MV / MZ compatibility

Works unmodified with both engines — no separate build needed. MV and MZ share
the same `js/plugins.js` array format (`{name, status, description,
parameters}`) and the same `/*: ... */` header-comment convention for
`@param`/`@desc`/`@type`/`@default`/`@min`/`@max`/`@parent`/`@option`/`@value`.
Plugins that skip newer tags (like MZ's `@text`) or use engine-specific
`@type` values still work — unrecognized types just fall back to a plain text
field in the GUI.

## Bundled mod-loader games

Some MV games ship no `js/plugins.js`: rpg_core and every plugin are
concatenated into a single `js/game.js`, loaded through a mod loader
(`mods/_loader/core.js`, e.g. *Fallen Sword Princess Celicia*). Pointing the
configurator at such a game root is detected automatically. Instead of
`js/plugins.js`, the tool manages a dedicated mod folder,
`mods/local-plugins/`:

- `mods/local-plugins/js/plugins/<Name>.js` — synced plugin files (same as
  `js/plugins/` in a stock game).
- `mods/local-plugins/mod.json` — the loader's native plugin list. Saving a
  plugin writes `{ file, enabled, parameters }` there (plus the `.bak` and
  loader-only fields like `before`/`after` are preserved). Only plugins saved
  in the GUI are active; synced files alone stay off. `autoReplacePlugins` is
  written as `false` so a disabled entry for a same-named bundled plugin is
  never auto-replaced.
- The game's own mods (`en-translation`, `mods/mods.json`) are left untouched;
  the loader picks `mods/local-plugins/` up without a `mods.json` entry.

Stale cleanup, orphan removal, and profile handling work the same as in the
stock layout.

## Usage

Double-click `run_plugin_configurator.bat` (Windows) or `run_plugin_configurator.sh` (macOS/Linux) — both live next to the script and launch it with the defaults below, no terminal needed. On macOS/Linux you may need to right-click → Open, or run `chmod +x run_plugin_configurator.sh` once first, if it won't run by double-click alone.

To pass custom arguments, run from a terminal instead:

```
node plugin_configurator.js [gameRoot] [globPluginsDir] [specificPluginsDir] [port]
```

| Argument | Description | Default |
|---|---|---|
| `gameRoot` | Path to the game's root folder (contains `js/plugins.js`, or `js/game.js` + `mods/_loader/core.js` for bundled mod-loader games) | Your Downloads folder |
| `globPluginsDir` | Folder of plugins shared across every game | A saved profile's value for this `gameRoot`, else a `global-plugins` folder next to this script |
| `specificPluginsDir` | Folder of plugins meant only for this game | A saved profile's value for this `gameRoot`, else `game-plugins/<game folder name>` next to this script (created automatically if missing) |
| `port` | Local server port | `8420`, or an auto-picked free port if `8420` is busy |

If `globPluginsDir` is missing or invalid at startup, the tool logs a warning and starts anyway — use the **Browse...** buttons in the GUI to pick a valid folder. `specificPluginsDir` is created automatically if it doesn't exist yet, since that's the normal case for a game you haven't configured before.

## Profiles

Every time you successfully switch to a set of folders — at startup, or via **Switch to these folders** in the GUI — the tool saves `{ gameRoot → globPluginsDir, specificPluginsDir }` to `profiles.json` next to the script. Point the tool at that same game root again later (by CLI arg, by Browse-ing to it, or by picking it from the **Known games** list in the GUI) and its folders come back automatically — no manual re-entry, and no plugins from some other game cluttering the list.

There's no manual "name your profile" step — a profile is just keyed by the game's resolved root path, so it's created and kept up to date transparently as you use the tool. `profiles.json` is plain JSON if you ever want to inspect or hand-edit it.

One edge case worth knowing: the default `specificPluginsDir` for a new, never-before-seen game is `game-plugins/<basename of gameRoot>`. If you have two different games that happen to share the same folder name (e.g. two `MyGame` folders on different drives), their default game-specific folders would collide — just pick a distinct one via **Browse...** the first time and it'll be remembered correctly from then on.

### Migrating from the single-folder version

If you were using an older version of this tool with one shared `local-plugins` folder: rename that folder to `global-plugins` (or pass its path as `globPluginsDir`), and create a `game-plugins/<game name>` folder — or point `specificPluginsDir` anywhere you like — for anything that should only apply to one game.

## Changelog

- **Bundled mod-loader games (2027-01-01)**: a game root without `js/plugins.js` is now accepted when it carries `js/game.js` + `mods/_loader/core.js` (Celicia-style single-file bundle). The configurator manages a dedicated `mods/local-plugins/` mod (`mod.json` with explicit `{ file, enabled, parameters }` entries and `autoReplacePlugins: false`; files under its `js/plugins/`) using the loader's native plugin mechanism, leaving `mods/mods.json` and other mods untouched. Tests: `tests/configurator_mod_layout.test.js`.
- **Debug menus tolerate event-dependent values (2026-12-30)**: `VarDebugMenu.js` and `SwiDebugMenu.js` no longer crash when a plugin like `SelfVariable.js` makes a variable or switch readable only while its owning event runs (self/common variables, ex-self/common switches — reading or writing one outside an event throws). Both menus route every read through a guarded helper: unreadable entries display "–" (a real `0`/`OFF` still shows the value), search ignores unreadable values, and enforcement skips them without writing. `Any+Input` variable locks and switch locks still apply the moment the value is readable; plain variables and switches behave exactly as before. Also removes a latent crash: rules on event-dependent values fired from `Scene_Map`/`Scene_Battle.start`. Tests: `tests/var_debug_menu.test.js`, `tests/swi_debug_menu.test.js` (`node --test tests/`), using a VM harness that reproduces the out-of-context throw.
- **Stale plugin cleanup (2026-12-30)**: the sync now records which files it copied into a game (a per-game manifest in `profiles.json`). On a later sync, a previously-synced plugin that is no longer in the source folders — renamed or removed upstream — is removed automatically: file and `js/plugins.js` entry together, so the game never boots with a dangling entry. `renamed-plugins.json` maps old plugin names to their current ones, so a leftover under an old name (e.g. `CoordDisplay_MV` after the MV+MZ merge) is provably this repo's stale copy and is cleaned up automatically as soon as the replacement is among the source folders. For everything else that can't be proven stale, the new **"Not supplied by this repo"** section lists every `js/plugins` file that no source folder provides (bundled plugins and unknown leftovers) with an explicit "Remove file + entry" button; that list is never cleaned automatically.
- **Repo renamed (2026-12-30)**: this repo moved from the old `MVplugins` name to `local-plugins` (the GitHub repo was renamed too — old URLs redirect), and the sibling MZ plugin repo was merged in and retired. `profiles.json` entries were rewritten to the new location.
- **Repository merge (2026-12-30)**: `localpluginsMZ` was merged into this repo. `global-plugins/` is now one unified, dual-engine plugin set — every plugin in it works in both RPG Maker MV and MZ (`@target MV MZ` or engine-agnostic code):
  - `CoordDisplay.js` — union of `CoordDisplay_MV.js` and the MZ `CoordDisplay.js`: sprite-based display, resolution re-anchoring, and the label is always `#MapID MapName - X;Y` (id first, name only when the map has one). Renamed from `CoordDisplay_MV.js` on the MV side.
  - `TakeABreather.js` — union of the MV `TakeABreather.js` (which had the newest logic: pending-action discard before `BattleManager.processTurn`) and the MZ `TakeABreather_MZ.js` header. Reads both parameter-key generations (`HealPercent` and `Heal Percent`), so existing installs keep their saved values. Renamed from `TakeABreather_MZ.js` on the MZ side.
  - `NWJS_LagReduction.js` — now the MZ repo's full version: FPS cap (Method 1, both engines) plus lazy animation preload with bounded concurrency and LRU eviction (Method 2; stands down automatically in games without `Sprite_SimpleAnimation`/`AnimationController` or where `LazyAnimationPreload` is active).
  - `QOL_Cyan_Border_Highlighter.js` — union: MZ logic (player-subject passability force, HalfMove layer, looping-map seam wrap) plus MV adaptations (no `.destroy()` on old MV cores — guarded destroy helpers; `QolBorderRefresh` MV plugin command alongside MZ `@command refresh`; `Scene_Map.terminate` teardown on engines without `Spriteset_Map.destroy`).
  - `QOL_Pink_Arrow_Event_Marker.js` — renamed from `QOL_Pink_Arrow_Event_Marker_MV.js`; logic was already identical across both repos.
  - `LockState.js`, `SwiDebugMenu.js` — copied from the MZ repo. Both were already dual-engine (`LockState` had MV plugin-command/window fallbacks built in; only its `@target` tag was stale).
  - `OpenSesame.js` — unchanged (already dual in code); `@target` corrected to `MV MZ`.
  - `OpenConsole.js` — restored (same day, after a first deletion): with
    mvmz-launcher running games on the NW.js SDK runtime (its only flavor),
    DevTools exist in shipped games again; the plugin warns cleanly on
    non-SDK runtimes.
  - `InvertedShopping.js`, `VarDebugMenu.js`, `ZeroCooldownAndCost.js` — unchanged (already dual; the MV copies were the newest).
  - Also moved in: `hiroka/` and `sequel-thirst/` (game-specific plugin sources, MZ), `tests/` (`node --test tests/`).
  - **Per-game migration needed**: games whose `js/plugins.js` still lists `CoordDisplay_MV`, `QOL_Pink_Arrow_Event_Marker_MV`, or `TakeABreather_MZ` must be re-pointed at `CoordDisplay`, `QOL_Pink_Arrow_Event_Marker`, and `TakeABreather` (and stale plugin files deleted from `js/plugins/`). `TakeABreather` keeps working with either parameter-key generation; the other two keep the same parameter keys as their MZ-named files.
- **`CoordDisplay_MV` sprite overlay**: the display is now a plain sprite instead of a window. Any MV window drawn above the textbox crops it — the window layer erases lower windows inside a higher window's rectangle, even a fully transparent one — so no window placement stays visible over the message window. A sprite draws with plain alpha, never triggers that erase, and keeps the coords visible at all times.
- **Configurator hardening and scoped plugin management**: server binds to `127.0.0.1` with Host/Origin checks, request bodies cap at 2 MB, JSON parse errors return `400`, and `plugins.js` writes are atomic with a `.bak` backup. Unknown plugin fields and parameter keys are preserved, only repo-supplied plugins are listed or editable, and sync runs at startup, after path switches, or via the **Re-sync files** button instead of on every page load. Windows-style paths are translated automatically under WSL.
- **Plugin fixes**: `CoordDisplay_MV` uses the MV map display name and matches its documented defaults; `QOL_Cyan_Border_Highlighter` reacts to `Game_Map.refresh`; `TakeABreather` limits the HP floor to normal battles, parses zero values correctly, exposes its parameters in a standard plugin header, and consumes the actor command instead of leaving an empty action; `ZeroCooldownAndCost` patches skills before calling earlier plugins' `onLoad` handlers.
- **Global vs. game-specific plugin folders + profiles**: the single `localPluginsDir` is now split into `globPluginsDir` (synced into every game) and `specificPluginsDir` (synced into one game only, and overrides a same-named global plugin). Each `gameRoot` you switch to has its folder pair remembered automatically as a profile, surfaced in the GUI as a "Known games" list. **CLI signature changed** — see the Usage table.
- **Auto port fallback**: if the default port (`8420`) is already in use, the server now automatically picks a free port instead of crashing with `EADDRINUSE`.
- **Fixed Save bug**: `writePluginsJs` had a parameter named `state` that shadowed the outer app state, so saving a plugin's settings always crashed with `The "path" argument must be of type string...`. Renamed the parameter so saves write to the correct `js/plugins.js` path.
- **`gameRoot` default**: now defaults to your Downloads folder instead of the current working directory.
