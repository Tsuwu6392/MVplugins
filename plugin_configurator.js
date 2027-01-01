#!/usr/bin/env node
/**
 * Plugin Configurator
 * ---------------------------------------------------------------------------
 * A local-only dev tool for RPG Maker MV and MZ projects that:
 *   1. Syncs plugin files into the game's js/plugins folder from two sources -
 *      a "global" folder (plugins shared across every game you work on) and a
 *      "game-specific" folder (plugins meant only for this one game) -
 *      copying any that are missing and overwriting any that are outdated
 *      (compared by content hash, not by date). A file present in both
 *      folders is taken from the game-specific one (it overrides the global
 *      version for this game only).
 *   2. Remembers, per game root, which global/game-specific folder pair you
 *      used last time as a "profile" - so switching back to a game you've
 *      already configured doesn't mean re-picking folders or re-disabling
 *      plugins that actually belong to some other game.
 *   3. Parses each plugin's @param header block to build a parameter schema.
 *   4. Serves a small local web GUI to view/edit those parameters and each
 *      plugin's enabled/disabled status, reading and writing js/plugins.js
 *      directly (no RPG Maker editor required).
 *
 * Bundled mod-loader games (no js/plugins.js; everything concatenated into
 * js/game.js and loaded through mods/_loader/core.js, e.g. Fallen Sword
 * Princess Celicia) are supported too: the tool manages a dedicated
 * mods/local-plugins/ mod folder and its mod.json (the loader's native plugin
 * list) instead of js/plugins.js.
 *
 * Usage:
 *   node plugin_configurator.js [gameRoot] [globPluginsDir] [specificPluginsDir] [port]
 *
 *   gameRoot            Path to the game's root folder (contains js/plugins.js,
 *                        or js/game.js + mods/_loader/core.js for bundled games).
 *                        Defaults to the user's Downloads folder.
 *   globPluginsDir       Folder of plugins shared across every game.
 *                        Defaults to a saved profile's value if gameRoot
 *                        matches one, else a "global-plugins" folder next to
 *                        this script.
 *   specificPluginsDir   Folder of plugins meant only for this one game.
 *                        Defaults to a saved profile's value if gameRoot
 *                        matches one, else a "game-plugins/<game folder
 *                        name>" folder next to this script (created
 *                        automatically if it doesn't exist yet).
 *   port                 Local server port. Defaults to 8420.
 *
 * Profiles: every time you successfully switch to a set of folders (at
 * startup or via the GUI), the (gameRoot -> globPluginsDir,
 * specificPluginsDir) pairing is saved to profiles.json next to this script.
 * Point the tool at that same game root again later and its folders come
 * back automatically - see the GUI's "Known games" list to switch between
 * games you've already set up.
 *
 * Not intended to be shipped to players - dev/testing tool only.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const { exec } = require('child_process');

// ---------------------------------------------------------------------------
// WSL support: let Windows-style paths (C:\Games\Foo) work when this script is
// running inside WSL, where the same folder lives at /mnt/c/Games/Foo.
// ---------------------------------------------------------------------------

const isWsl = process.platform === 'linux' && /microsoft/i.test(os.release());

// Converts "C:\foo\bar" or "C:/foo/bar" to "/mnt/c/foo/bar" under WSL.
// Leaves anything else (including non-WSL platforms) untouched.
function toWslPath(p) {
  if (!isWsl || typeof p !== 'string') return p;
  const m = p.trim().match(/^([a-zA-Z]):(?:[\\/](.*))?$/);
  if (!m) return p;
  return `/mnt/${m[1].toLowerCase()}/${(m[2] || '').replace(/\\/g, '/')}`;
}

// ---------------------------------------------------------------------------
// Profiles (remembers glob/specific folders per game root)
// ---------------------------------------------------------------------------

const profilesFile = path.join(__dirname, 'profiles.json');

function loadProfiles() {
  try {
    return JSON.parse(fs.readFileSync(profilesFile, 'utf8'));
  } catch (e) {
    return {};
  }
}

function saveProfile(gameRoot, globPluginsDir, specificPluginsDir) {
  const profiles = loadProfiles();
  // Spread the existing entry so extra keys (the syncedFiles manifest that
  // powers stale-plugin cleanup) survive a folder switch.
  profiles[gameRoot] = {
    ...(profiles[gameRoot] || {}),
    globPluginsDir,
    specificPluginsDir,
    lastUsed: new Date().toISOString(),
  };
  try {
    fs.writeFileSync(profilesFile, JSON.stringify(profiles, null, 2), 'utf8');
  } catch (e) {
    console.warn(`Warning: could not save profile: ${e.message}`);
  }
}

// Remembers which files the tool synced into this game's js/plugins folder.
// On a later sync, a manifest entry that no longer exists in the source
// folders means the plugin was renamed or removed upstream, so the stale
// copy (file + js/plugins.js entry) is cleaned up automatically. Without
// this record the tool could not tell a leftover of ours apart from a
// plugin the game ships with.
function recordSyncedFiles(gameRoot, files) {
  const profiles = loadProfiles();
  profiles[gameRoot] = {
    ...(profiles[gameRoot] || {
      globPluginsDir: state.globPluginsDir,
      specificPluginsDir: state.specificPluginsDir,
    }),
    syncedFiles: files,
  };
  try {
    fs.writeFileSync(profilesFile, JSON.stringify(profiles, null, 2), 'utf8');
  } catch (e) {
    console.warn(`Warning: could not save sync manifest: ${e.message}`);
  }
}

// Old plugin names this repo used to ship, mapped to their current names
// (renamed-plugins.json). Lets the sync prove a leftover file is a stale
// copy of ours instead of a plugin the game ships with.
function loadRenameMap() {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'renamed-plugins.json'), 'utf8')
    );
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
}

// Shapes the saved profiles into the array the GUI's "Known games" list
// renders from, most recently used first.
function listProfilesForGui() {
  const profiles = loadProfiles();
  return Object.keys(profiles)
    .map((gameRootKey) => ({
      gameRoot: gameRootKey,
      label: path.basename(gameRootKey),
      globPluginsDir: profiles[gameRootKey].globPluginsDir,
      specificPluginsDir: profiles[gameRootKey].specificPluginsDir,
      lastUsed: profiles[gameRootKey].lastUsed || '',
    }))
    .sort((a, b) => b.lastUsed.localeCompare(a.lastUsed));
}

// ---------------------------------------------------------------------------
// CLI args / paths
// ---------------------------------------------------------------------------

// A blank or whitespace-only CLI arg counts as "not given", so a wrapper script
// passing "" can't silently fall through to the saved profile by accident.
function cliArg(i) {
  const v = process.argv[i];
  return v && v.trim() ? v.trim() : null;
}

let port = parseInt(process.argv[5], 10) || 8420;

const initialGameRoot = path.resolve(toWslPath(cliArg(2)) || path.join(os.homedir(), 'Downloads'));
const existingProfile = loadProfiles()[initialGameRoot];

// `state` holds the active paths. Unlike the old top-level consts, these can
// change after the server has started (see /set-paths), so every function
// below reads state.gameRoot / state.globPluginsDir / state.specificPluginsDir
// rather than a closed-over const.
const state = {
  gameRoot: initialGameRoot,
  globPluginsDir: path.resolve(
    toWslPath(cliArg(3)) ||
      (existingProfile && existingProfile.globPluginsDir) ||
      path.join(__dirname, 'global-plugins')
  ),
  specificPluginsDir: path.resolve(
    toWslPath(cliArg(4)) ||
      (existingProfile && existingProfile.specificPluginsDir) ||
      path.join(__dirname, 'game-plugins', path.basename(initialGameRoot))
  ),
};

// ---------------------------------------------------------------------------
// Game layout: stock js/plugins.js vs bundled mod-loader games
// ---------------------------------------------------------------------------

const MOD_ID = 'local-plugins';

// Stock MV/MZ deploys have js/plugins.js + js/plugins/. Bundled games (all of
// rpg_core + plugins concatenated into js/game.js) have no js/plugins.js; when
// they carry the Celicia-style mod loader (mods/_loader/core.js), plugins are
// installed as a mod instead: mods/<id>/mod.json lists { file, enabled,
// parameters } entries and the plugin files live in mods/<id>/js/plugins/.
// The loader is the game's own native plugin carrier, so the configurator
// writes there rather than editing the bundle.
function detectGameLayout(gameRoot) {
  if (fs.existsSync(path.join(gameRoot, 'js', 'plugins.js'))) return { mode: 'standard' };
  const loader = path.join(gameRoot, 'mods', '_loader', 'core.js');
  const bundle = path.join(gameRoot, 'js', 'game.js');
  if (fs.existsSync(loader) && fs.existsSync(bundle)) {
    return { mode: 'mod', modDir: path.join(gameRoot, 'mods', MOD_ID) };
  }
  return null;
}

function recomputeDerivedPaths() {
  const layout = detectGameLayout(state.gameRoot);
  if (layout && layout.mode === 'mod') {
    state.layoutMode = 'mod';
    state.modDir = layout.modDir;
    state.pluginsDir = path.join(layout.modDir, 'js', 'plugins');
    state.pluginsJsFile = path.join(layout.modDir, 'mod.json');
  } else {
    state.layoutMode = 'standard';
    state.modDir = null;
    state.pluginsDir = path.join(state.gameRoot, 'js', 'plugins');
    state.pluginsJsFile = path.join(state.gameRoot, 'js', 'plugins.js');
  }
  state.pluginsRel = path.relative(state.gameRoot, state.pluginsDir).split(path.sep).join('/');
  state.manifestRel = path.relative(state.gameRoot, state.pluginsJsFile).split(path.sep).join('/');
}

recomputeDerivedPaths();

function fail(msg) {
  // Throws so the HTTP handler can return an error instead of killing the server.
  const err = new Error(msg);
  err.statusCode = 400;
  throw err;
}

// Checks that a candidate (gameRoot, globPluginsDir, specificPluginsDir)
// triple is usable. Never exits the process: startup logs-and-continues (so
// the GUI can still open and let you browse to fix it), and /set-paths
// reports the error and keeps serving the previous, still-valid paths.
//
// specificPluginsDir is created automatically if it doesn't exist yet - a
// brand-new game not having one is the normal case. globPluginsDir is not
// auto-created, since a missing shared folder is more likely a typo than a
// fresh setup.
function validatePaths(candidateGameRoot, candidateGlobPluginsDir, candidateSpecificPluginsDir) {
  let globStat;
  try {
    globStat = fs.statSync(candidateGlobPluginsDir);
  } catch (e) {
    return { ok: false, error: `global plugins folder not found: ${candidateGlobPluginsDir}` };
  }
  if (!globStat.isDirectory()) {
    return { ok: false, error: `global plugins path is not a folder: ${candidateGlobPluginsDir}` };
  }
  const candidateLayout = detectGameLayout(candidateGameRoot);
  if (!candidateLayout) {
    return {
      ok: false,
      error: `could not find js/plugins.js under game root: ${path.join(candidateGameRoot, 'js', 'plugins.js')} (Is "${candidateGameRoot}" the correct game root? Bundled single-file games are accepted only when they carry mods/_loader/core.js.)`,
    };
  }
  try {
    const specificStat = fs.statSync(candidateSpecificPluginsDir);
    if (!specificStat.isDirectory()) {
      return { ok: false, error: `game-specific plugins path is not a folder: ${candidateSpecificPluginsDir}` };
    }
  } catch (e) {
    try {
      fs.mkdirSync(candidateSpecificPluginsDir, { recursive: true });
    } catch (mkdirError) {
      return {
        ok: false,
        error: `could not create game-specific plugins folder: ${candidateSpecificPluginsDir} (${mkdirError.message})`,
      };
    }
  }
  return { ok: true };
}

let lastSyncReport = [];
const startupCheck = validatePaths(state.gameRoot, state.globPluginsDir, state.specificPluginsDir);
if (!startupCheck.ok) {
  console.warn(`Warning: ${startupCheck.error}`);
  console.warn('Starting anyway - use the "Browse..." buttons in the GUI to pick valid folders.');
} else {
  saveProfile(state.gameRoot, state.globPluginsDir, state.specificPluginsDir);
  try {
    ({ report: lastSyncReport } = syncPlugins());
  } catch (e) {
    console.warn(`Warning: could not sync plugins at startup: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Sync: copy missing / outdated plugin files into js/plugins
// ---------------------------------------------------------------------------

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listJsFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.js'));
  } catch (e) {
    return [];
  }
}

// Merges the global and game-specific source folders into one list of
// { file, dir, source }. A file present in both is taken from the
// game-specific folder (it overrides the global one for this game) and
// reported as such.
function collectSourceFiles() {
  const merged = new Map();
  for (const f of listJsFiles(state.globPluginsDir)) {
    merged.set(f, { file: f, dir: state.globPluginsDir, source: 'global' });
  }
  for (const f of listJsFiles(state.specificPluginsDir)) {
    merged.set(f, {
      file: f,
      dir: state.specificPluginsDir,
      source: merged.has(f) ? 'specific (overrides global)' : 'specific',
    });
  }
  return Array.from(merged.values());
}

// Deletes a plugin file from the game's js/plugins folder and removes its
// entry from js/plugins.js, if either exists. Used for stale synced plugins
// (no longer in the source folders) and for orphan cleanup requested from
// the GUI. writePluginsJs keeps a .bak of plugins.js; the deleted plugin
// file itself is gone for good, so callers must be sure.
function removePluginArtifacts(name) {
  const removed = { file: false, entry: false };
  const fileName = name.toLowerCase().endsWith('.js') ? name : `${name}.js`;
  const filePath = path.join(state.pluginsDir, path.basename(fileName));
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    removed.file = true;
  }
  const pluginsFileState = readPluginsJs();
  const filtered = pluginsFileState.plugins.filter((p) => !(p && p.name === name));
  if (filtered.length !== pluginsFileState.plugins.length) {
    pluginsFileState.plugins = filtered;
    writePluginsJs(pluginsFileState);
    removed.entry = true;
  }
  return removed;
}

// Files sitting in the game's js/plugins folder that no source folder
// provides. Usually plugins bundled with the game (never touched), but also
// where leftovers from old renames show up (e.g. CoordDisplay_MV after the
// MV+MZ merge). The GUI lists these with an explicit Remove button; nothing
// in this list is ever removed automatically, because before the sync
// manifest existed there is no record telling the tool's leftovers apart
// from the game's own plugins.
function listOrphanFiles(sourceSet) {
  return listJsFiles(state.pluginsDir)
    .filter((f) => !sourceSet.has(f))
    .map((f) => pluginNameFromFile(f));
}

function modManifestSkeleton() {
  return {
    id: MOD_ID,
    name: 'Local Plugins',
    version: '1.0.0',
    description: 'Plugins managed by local-plugins/plugin_configurator.js',
    // The loader auto-replaces same-named bundled plugins for files dropped in
    // js/plugins/ when this is true. Keep it false so only the explicit
    // `plugins` list decides what loads (and a disabled entry really stays off).
    autoReplacePlugins: false,
    plugins: [],
  };
}

// The loader treats an explicit `plugins` array as the complete list of
// plugins this mod adds/replaces, so synced-but-not-yet-saved files stay
// inactive until saved (same semantics as stock js/plugins.js).
function ensureModManifest() {
  if (fs.existsSync(state.pluginsJsFile)) return;
  writeAtomicWithBackup(state.pluginsJsFile, JSON.stringify(modManifestSkeleton(), null, 2) + '\n');
}

function syncPlugins() {
  if (state.layoutMode === 'mod') ensureModManifest();
  if (!fs.existsSync(state.pluginsDir)) fs.mkdirSync(state.pluginsDir, { recursive: true });
  const sourceFiles = collectSourceFiles();
  const sourceSet = new Set(sourceFiles.map((e) => e.file));
  const report = [];
  for (const entry of sourceFiles) {
    const srcPath = path.join(entry.dir, entry.file);
    const destPath = path.join(state.pluginsDir, entry.file);
    const srcBuf = fs.readFileSync(srcPath);
    if (!fs.existsSync(destPath)) {
      fs.writeFileSync(destPath, srcBuf);
      report.push({ file: entry.file, source: entry.source, action: 'copied (new)' });
    } else {
      const destBuf = fs.readFileSync(destPath);
      if (sha256(srcBuf) !== sha256(destBuf)) {
        fs.writeFileSync(destPath, srcBuf);
        report.push({ file: entry.file, source: entry.source, action: 'overwritten (outdated)' });
      } else {
        report.push({ file: entry.file, source: entry.source, action: 'up to date' });
      }
    }
  }

  // Renames recorded by this repo (renamed-plugins.json: old name -> new
  // name). A file left in the game under a plugin's old name is provably
  // our own stale copy once the new name is provided by the source folders,
  // so it is removed automatically - file and js/plugins.js entry together.
  const renameMap = loadRenameMap();
  for (const [oldName, newName] of Object.entries(renameMap)) {
    const toFile = (name) => (name.toLowerCase().endsWith('.js') ? name : `${name}.js`);
    if (!sourceSet.has(toFile(newName))) continue; // replacement not provided -> not provable
    const oldFile = toFile(oldName);
    if (sourceSet.has(oldFile)) continue; // both names provided -> not a rename
    if (!fs.existsSync(path.join(state.pluginsDir, oldFile))) continue;
    const removed = removePluginArtifacts(oldName);
    if (removed.file || removed.entry) {
      report.push({ file: oldFile, source: '', action: `removed (renamed to ${newName})` });
    }
  }

  // Stale cleanup: a plugin this tool previously synced into this game but
  // that is no longer provided by the source folders (renamed or removed
  // upstream) is deleted here — file and js/plugins.js entry together, so
  // the game never boots with a dangling entry. The first sync after this
  // feature exists only seeds the manifest: with no record of past syncs,
  // nothing can be proven stale, so old leftovers surface in the GUI's
  // orphan list instead of being auto-removed.
  const profile = loadProfiles()[state.gameRoot];
  const manifest = profile && Array.isArray(profile.syncedFiles) ? profile.syncedFiles : null;
  if (manifest) {
    for (const staleFile of manifest) {
      if (sourceSet.has(staleFile)) continue;
      const staleName = pluginNameFromFile(staleFile);
      const removed = removePluginArtifacts(staleName);
      if (removed.file || removed.entry) {
        report.push({
          file: staleFile,
          source: '',
          action: `removed (stale - no longer in source folders)`,
        });
      }
    }
  }

  // Refresh the manifest: every source plugin that now exists in the game.
  recordSyncedFiles(
    state.gameRoot,
    sourceFiles.filter((e) => fs.existsSync(path.join(state.pluginsDir, e.file))).map((e) => e.file)
  );

  return {
    files: sourceFiles.map((e) => e.file),
    report,
    orphans: listOrphanFiles(sourceSet),
  };
}

// ---------------------------------------------------------------------------
// plugins.js reading / writing (preserves surrounding comments/formatting)
// ---------------------------------------------------------------------------

function findMatchingBracket(str, openIndex) {
  const openChar = str[openIndex];
  const closeChar = openChar === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let quoteChar = '';
  let escape = false;
  for (let i = openIndex; i < str.length; i++) {
    const c = str[i];
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === quoteChar) inString = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      quoteChar = c;
      continue;
    }
    if (c === openChar) depth++;
    else if (c === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function modEntryToPlugin(entry) {
  const file = typeof entry.file === 'string' ? entry.file : '';
  return {
    name: path.basename(file).replace(/\.js$/i, ''),
    status: entry.enabled !== false,
    description: '',
    parameters:
      entry.parameters && typeof entry.parameters === 'object' && !Array.isArray(entry.parameters)
        ? entry.parameters
        : {},
  };
}

function readModManifest() {
  if (!fs.existsSync(state.pluginsJsFile)) return modManifestSkeleton();
  let json;
  try {
    json = JSON.parse(fs.readFileSync(state.pluginsJsFile, 'utf8'));
  } catch (e) {
    fail(`${state.manifestRel} did not parse as JSON: ${e.message}`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    fail(`${state.manifestRel} must contain a JSON object - unexpected format.`);
  }
  if (!Array.isArray(json.plugins)) json.plugins = [];
  return json;
}

function writeModManifest(plugins) {
  const manifest = readModManifest();
  const skeleton = modManifestSkeleton();
  for (const key of Object.keys(skeleton)) {
    if (key !== 'plugins' && manifest[key] === undefined) manifest[key] = skeleton[key];
  }
  const previousByName = new Map();
  for (const entry of manifest.plugins) {
    if (!entry || typeof entry.file !== 'string') continue;
    previousByName.set(path.basename(entry.file).replace(/\.js$/i, ''), entry);
  }
  const nextEntries = [];
  for (const plugin of plugins) {
    const previous = previousByName.get(plugin.name) || {};
    const entry = {};
    entry.file =
      typeof previous.file === 'string' ? previous.file : `js/plugins/${plugin.name}.js`;
    entry.enabled = !!plugin.status;
    const parameters = {};
    for (const [key, value] of Object.entries(plugin.parameters || {})) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      parameters[key] = value;
    }
    entry.parameters = parameters;
    // Preserve loader fields we do not edit (before, after, ...).
    for (const key of Object.keys(previous)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (key === 'file' || key === 'enabled' || key === 'parameters') continue;
      entry[key] = previous[key];
    }
    nextEntries.push(entry);
  }
  manifest.plugins = nextEntries;
  writeAtomicWithBackup(state.pluginsJsFile, JSON.stringify(manifest, null, 2) + '\n');
}

function readPluginsJs() {
  if (state.layoutMode === 'mod') {
    const manifest = readModManifest();
    return {
      plugins: manifest.plugins
        .filter((entry) => entry && typeof entry === 'object' && typeof entry.file === 'string')
        .map(modEntryToPlugin),
    };
  }
  const raw = fs.readFileSync(state.pluginsJsFile, 'utf8');
  const varIdx = raw.indexOf('$plugins');
  if (varIdx === -1) fail(`js/plugins.js does not contain a "$plugins" declaration - unexpected format.`);
  const bracketStart = raw.indexOf('[', varIdx);
  const bracketEnd = findMatchingBracket(raw, bracketStart);
  if (bracketStart === -1 || bracketEnd === -1) {
    fail(`could not parse the plugin array in js/plugins.js - unexpected format.`);
  }
  const arrayText = raw.slice(bracketStart, bracketEnd + 1);
  const prefix = raw.slice(0, bracketStart);
  const suffix = raw.slice(bracketEnd + 1);
  let plugins;
  try {
    plugins = JSON.parse(arrayText);
  } catch (e) {
    fail(`js/plugins.js array did not parse as JSON: ${e.message}`);
  }
  return { plugins, prefix, suffix };
}

function writeAtomicWithBackup(targetPath, content) {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const backupPath = `${targetPath}.bak`;
  let mode = 0o644;
  try {
    mode = fs.statSync(targetPath).mode & 0o777;
  } catch (e) {
    // File may not exist yet; keep the default mode.
  }
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (fs.existsSync(targetPath)) {
      fs.copyFileSync(targetPath, backupPath);
    }
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    fs.renameSync(tmpPath, targetPath);
  } catch (e) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (cleanupError) {
      // ignore cleanup failure
    }
    throw e;
  }
}

function writePluginsJs(pluginsFileState) {
  if (state.layoutMode === 'mod') {
    writeModManifest(pluginsFileState.plugins);
    return;
  }
  const body = pluginsFileState.plugins.map((p) => JSON.stringify(p)).join(',\n');
  const content = pluginsFileState.prefix + '[\n' + body + '\n]' + pluginsFileState.suffix;
  writeAtomicWithBackup(state.pluginsJsFile, content);
}

// ---------------------------------------------------------------------------
// Plugin header parsing (@param blocks)
// ---------------------------------------------------------------------------

function extractHeaderBlock(source) {
  // Matches a default-locale header: "/*:" NOT followed immediately by a
  // locale code like "ja"/"zh" (those look like "/*:ja"). We want "/*:"
  // followed by whitespace/newline.
  const regex = /\/\*:(?!\S)([\s\S]*?)\*\//;
  const match = regex.exec(source);
  return match ? match[1] : null;
}

function parsePluginFile(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const header = extractHeaderBlock(source);
  const result = { plugindesc: '', params: [] };
  if (!header) return result;

  const lines = header.split(/\r?\n/).map((l) => l.replace(/^[ \t]*\*[ \t]?/, ''));
  let currentParam = null;
  let currentTag = null;

  for (const line of lines) {
    const tagMatch = line.match(/^@(\w+)[ \t]?(.*)$/);
    if (tagMatch) {
      const tag = tagMatch[1];
      const rest = tagMatch[2];
      currentTag = tag;

      if (tag === 'plugindesc') {
        result.plugindesc = rest.trim();
      } else if (tag === 'param') {
        if (currentParam) result.params.push(currentParam);
        currentParam = {
          key: rest.trim(),
          text: '',
          desc: '',
          type: 'string',
          default: '',
          min: null,
          max: null,
          options: [],
          parent: null,
        };
      } else if (tag === 'help' || tag === 'command') {
        // Header params are done once help/command sections start.
        if (currentParam) {
          result.params.push(currentParam);
          currentParam = null;
        }
      } else if (currentParam) {
        switch (tag) {
          case 'text':
            currentParam.text = rest.trim();
            break;
          case 'desc':
            currentParam.desc = currentParam.desc ? currentParam.desc + ' ' + rest.trim() : rest.trim();
            break;
          case 'type':
            currentParam.type = rest.trim();
            break;
          case 'default':
            currentParam.default = rest;
            break;
          case 'min':
            currentParam.min = rest.trim();
            break;
          case 'max':
            currentParam.max = rest.trim();
            break;
          case 'parent':
            currentParam.parent = rest.trim();
            break;
          case 'option':
            currentParam.options.push({ label: rest.trim(), value: undefined });
            break;
          case 'value':
            if (currentParam.options.length) {
              const last = currentParam.options[currentParam.options.length - 1];
              if (last.value === undefined) last.value = rest;
            }
            break;
          default:
            break;
        }
      }
    } else if (currentTag === 'desc' && currentParam && line.trim() !== '') {
      currentParam.desc += ' ' + line.trim();
    } else if (currentTag === 'plugindesc' && !currentParam && line.trim() !== '') {
      result.plugindesc += ' ' + line.trim();
    }
  }
  if (currentParam) result.params.push(currentParam);

  // Fill in @value with the label when no explicit @value was given.
  for (const p of result.params) {
    for (const opt of p.options) {
      if (opt.value === undefined) opt.value = opt.label;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Build the data payload the GUI renders from
// ---------------------------------------------------------------------------

function pluginNameFromFile(file) {
  return file.replace(/\.js$/i, '');
}

function buildPluginData() {
  const { plugins } = readPluginsJs();
  const sourceFiles = collectSourceFiles();

  return sourceFiles.map((entry) => {
    const name = pluginNameFromFile(entry.file);
    const parsed = parsePluginFile(path.join(entry.dir, entry.file));
    const existing = plugins.find((p) => p && p.name === name);
    const existingParams = existing ? existing.parameters || {} : {};

    const params = parsed.params.map((p) => ({
      key: p.key,
      text: p.text || p.key,
      desc: p.desc,
      type: p.type,
      min: p.min,
      max: p.max,
      options: p.options,
      parent: p.parent,
      currentValue: Object.prototype.hasOwnProperty.call(existingParams, p.key)
        ? existingParams[p.key]
        : p.default,
    }));

    return {
      name,
      source: entry.source,
      description: existing ? existing.description : parsed.plugindesc,
      status: existing ? !!existing.status : true,
      installed: !!existing,
      params,
    };
  });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        const err = new Error('request body too large');
        err.statusCode = 413;
        reject(err);
        req.pause();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!tooLarge) resolve(data);
    });
    req.on('error', reject);
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

// Lists the subdirectories of `dirPath` for the in-GUI folder browser. If
// dirPath itself doesn't exist (e.g. a stale default), climbs to the nearest
// existing ancestor instead of failing outright, so Browse still opens
// somewhere useful.
function listSubdirs(dirPath) {
  let resolved = path.resolve(dirPath);
  while (!fs.existsSync(resolved)) {
    const parent = path.dirname(resolved);
    if (parent === resolved) break; // hit a filesystem root with nothing existing
    resolved = parent;
  }
  if (!fs.statSync(resolved).isDirectory()) resolved = path.dirname(resolved);

  let entries = [];
  try {
    entries = fs
      .readdirSync(resolved)
      .filter((name) => !name.startsWith('.'))
      .filter((name) => {
        // Don't trust Dirent type flags here - on Android/Termux's FUSE-
        // backed shared storage, entries (including symlinks like
        // ~/storage/shared) often report an unknown d_type, so
        // isDirectory()/isSymbolicLink() both come back false even for
        // real directories. statSync (which follows symlinks) is the
        // only reliable check.
        try {
          return fs.statSync(path.join(resolved, name)).isDirectory();
        } catch (err) {
          return false; // broken symlink / permission denied
        }
      })
      .sort((a, b) => a.localeCompare(b));
  } catch (e) {
    // Permission-denied subfolders etc. - just show none rather than failing.
  }

  const parent = path.dirname(resolved);
  return {
    path: resolved,
    parent: parent === resolved ? null : parent, // null once we're at a filesystem root
    dirs: entries,
  };
}

function renderPage(pluginData, syncReport, configError, orphans) {
  const dataJson = JSON.stringify(pluginData).replace(/</g, '\\u003c');
  const syncJson = JSON.stringify(syncReport).replace(/</g, '\\u003c');
  const profilesJson = JSON.stringify(listProfilesForGui()).replace(/</g, '\\u003c');
  const orphansJson = JSON.stringify(orphans || []).replace(/</g, '\\u003c');
  const gameRoot = state.gameRoot;
  const globPluginsDir = state.globPluginsDir;
  const specificPluginsDir = state.specificPluginsDir;
  const pluginsRel = state.pluginsRel;
  const manifestRel = state.manifestRel;
  const configErrorHtml = configError
    ? `<div class="config-warning">${escapeHtml(configError)} &mdash; use "Browse&hellip;" below to fix it.</div>`
    : '';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Plugin Configurator</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: -apple-system, Segoe UI, Arial, sans-serif; background: #1b1d22; color: #e6e6e6; margin: 0; padding: 24px; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  .sub { color: #9aa0a6; font-size: 13px; margin-bottom: 18px; }
  .toolbar { margin-bottom: 18px; display: flex; gap: 10px; align-items: center; }
  button { background: #3a7afe; color: white; border: none; border-radius: 6px; padding: 8px 14px; cursor: pointer; font-size: 13px; }
  button.secondary { background: #33363d; }
  button:hover { filter: brightness(1.1); }
  .plugin { background: #24262c; border: 1px solid #33363d; border-radius: 8px; padding: 16px; margin-bottom: 14px; }
  .plugin-head { display: flex; justify-content: space-between; align-items: center; }
  .plugin-name { font-size: 15px; font-weight: 600; }
  .badge { font-size: 11px; padding: 2px 7px; border-radius: 10px; margin-left: 8px; }
  .badge.installed { background: #2f5a34; color: #baf0c0; }
  .badge.new { background: #5a3d2f; color: #f0c8ba; }
  .badge.global { background: #2f4a5a; color: #baddf0; }
  .badge.specific { background: #4a2f5a; color: #ddbaf0; }
  .badge.override { background: #5a4a2f; color: #f0ddba; }
  .desc { color: #9aa0a6; font-size: 12px; margin: 6px 0 12px; }
  .param-row { display: grid; grid-template-columns: 180px 1fr; gap: 12px; align-items: start; margin-bottom: 10px; }
  .param-label { font-size: 13px; padding-top: 6px; }
  .param-label small { display: block; color: #9aa0a6; font-weight: normal; margin-top: 2px; }
  input[type=text], input[type=number], select, textarea {
    width: 100%; box-sizing: border-box; background: #1b1d22; border: 1px solid #3d4048;
    color: #e6e6e6; border-radius: 5px; padding: 6px 8px; font-size: 13px; font-family: inherit;
  }
  textarea { min-height: 60px; font-family: monospace; }
  .status-line { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
  .save-row { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
  .save-msg { font-size: 12px; color: #7fd489; }
  .toast { position: fixed; bottom: 16px; right: 16px; background: #2f5a34; color: #d7ffd9; padding: 10px 16px; border-radius: 6px; font-size: 13px; max-width: 360px; }
  .path-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .path-row label { width: 90px; flex-shrink: 0; font-size: 12px; color: #9aa0a6; }
  .path-row input { flex: 1; }
  #pathMsg.error { color: #ff9b9b; }
  #pathMsg.ok { color: #7fd489; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; z-index: 10; }
  .modal { background: #24262c; border: 1px solid #3d4048; border-radius: 8px; width: 480px; max-width: 90vw; max-height: 80vh; display: flex; flex-direction: column; }
  .modal-header { padding: 12px 14px; border-bottom: 1px solid #3d4048; }
  .modal-path { font-family: monospace; font-size: 12px; color: #cfd3d8; word-break: break-all; }
  .modal-list { overflow-y: auto; flex: 1; padding: 4px 0; }
  .modal-row { padding: 8px 14px; font-size: 13px; cursor: pointer; }
  .modal-row:hover { background: #33363d; }
  .modal-row.up { color: #9aa0a6; }
  .modal-footer { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-top: 1px solid #3d4048; }
  .browse-err { color: #ff9b9b; font-size: 12px; flex: 1; }
  .config-warning { background: #4a2f2f; border: 1px solid #6b3d3d; color: #ffb3b3; border-radius: 6px; padding: 10px 14px; font-size: 13px; margin-bottom: 14px; }
  .profiles { margin: 4px 0 18px; }
  .profiles-title { font-size: 12px; color: #9aa0a6; margin-bottom: 6px; }
  .profile-row { display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; border: 1px solid #33363d; border-radius: 6px; margin-bottom: 4px; font-size: 12px; cursor: pointer; }
  .profile-row:hover { background: #24262c; }
  .profile-row.current { border-color: #3a7afe; cursor: default; }
  .profile-name { font-weight: 600; }
  .profile-path { color: #9aa0a6; margin-left: 8px; }
</style>
</head>
<body>
<h1>Plugin Configurator</h1>
${configErrorHtml}
<div class="path-row">
  <label>Game root</label>
  <input id="gameRootInput" type="text" value="${escapeHtml(gameRoot)}">
  <button class="secondary" data-browse-target="gameRootInput">Browse&hellip;</button>
</div>
<div class="path-row">
  <label>Global plugins</label>
  <input id="globPluginsInput" type="text" value="${escapeHtml(globPluginsDir)}">
  <button class="secondary" data-browse-target="globPluginsInput">Browse&hellip;</button>
</div>
<div class="path-row">
  <label>Game-specific</label>
  <input id="specificPluginsInput" type="text" value="${escapeHtml(specificPluginsDir)}">
  <button class="secondary" data-browse-target="specificPluginsInput">Browse&hellip;</button>
</div>
<div class="toolbar">
  <button id="applyPathsBtn">Switch to these folders</button>
  <button id="syncBtn">Re-sync files</button>
  <span id="syncMsg" class="sub"></span>
</div>
<div id="pathMsg" class="sub"></div>

<div class="profiles">
  <div class="profiles-title">Known games (click to switch)</div>
  <div id="profilesList"></div>
</div>

<div id="browseModal" class="modal-backdrop" style="display:none;">
  <div class="modal">
    <div class="modal-header">
      <span id="browseCurrentPath" class="modal-path"></span>
    </div>
    <div id="browseList" class="modal-list"></div>
    <div class="modal-footer">
      <span id="browseErr" class="browse-err"></span>
      <button class="secondary" id="browseCancel">Cancel</button>
      <button id="browseSelect">Select this folder</button>
    </div>
  </div>
</div>
<div id="plugins"></div>
<div id="orphansSection" class="plugin" style="display:none;">
  <div class="plugin-head"><span class="plugin-name">Not supplied by this repo</span></div>
  <div class="desc">Files in ${escapeHtml(pluginsRel)} that no source folder provides. Usually plugins bundled with the game &mdash; leave those. A leftover from a rename (old file still listed in ${escapeHtml(manifestRel)}) should be removed; the button deletes the file and its ${escapeHtml(manifestRel)} entry together, after keeping a ${escapeHtml(manifestRel)}.bak.</div>
  <div id="orphansList"></div>
</div>
<script>
const DATA = ${dataJson};
const INITIAL_SYNC = ${syncJson};
const KNOWN_PROFILES = ${profilesJson};
const ORPHANS = ${orphansJson};
const CURRENT_GAME_ROOT = ${JSON.stringify(gameRoot).replace(/</g, '\\u003c')};
const PLUGINS_REL = ${JSON.stringify(pluginsRel).replace(/</g, '\\u003c')};
const MANIFEST_REL = ${JSON.stringify(manifestRel).replace(/</g, '\\u003c')};

function el(tag, attrs, children) {
  const e = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    if (k === 'class') e.className = attrs[k];
    else if (k === 'html') e.innerHTML = attrs[k];
    else e.setAttribute(k, attrs[k]);
  }
  (children || []).forEach((c) => e.appendChild(c));
  return e;
}

function renderParamInput(param) {
  const type = (param.type || 'string').toLowerCase();
  const currentValue = param.currentValue === undefined || param.currentValue === null
    ? ''
    : String(param.currentValue);
  let input;
  if (type === 'boolean') {
    input = el('select', {}, [
      el('option', { value: 'true' }, [document.createTextNode('true')]),
      el('option', { value: 'false' }, [document.createTextNode('false')]),
    ]);
    input.value = currentValue === 'false' ? 'false' : 'true';
  } else if (type === 'select' && param.options && param.options.length) {
    input = el('select', {});
    param.options.forEach((opt) => {
      const o = el('option', { value: opt.value }, [document.createTextNode(opt.label)]);
      input.appendChild(o);
    });
    if (currentValue !== '' && !param.options.some((opt) => String(opt.value) === currentValue)) {
      input.appendChild(
        el('option', { value: currentValue }, [
          document.createTextNode(currentValue + ' (not in plugin list)'),
        ])
      );
    }
    input.value = currentValue;
  } else if (type === 'number') {
    input = el('input', { type: 'number' });
    if (param.min !== null && param.min !== undefined) input.min = param.min;
    if (param.max !== null && param.max !== undefined) input.max = param.max;
    input.value = currentValue;
  } else if (type === 'note' || type.indexOf('[]') !== -1 || type.indexOf('struct') !== -1 || type === 'multiline_string') {
    input = el('textarea', {});
    input.value = currentValue;
  } else {
    input = el('input', { type: 'text' });
    input.value = currentValue;
  }
  input.dataset.key = param.key;
  input.dataset.type = type;
  return input;
}

function sourceBadgeInfo(source) {
  if (source === 'global') return { cls: 'global', text: 'global' };
  if (source.indexOf('override') !== -1) return { cls: 'override', text: 'game-specific (override)' };
  return { cls: 'specific', text: 'game-specific' };
}

function renderPlugin(plugin) {
  const wrap = el('div', { class: 'plugin' });
  const head = el('div', { class: 'plugin-head' });
  const sourceBadge = sourceBadgeInfo(plugin.source);
  const nameWrap = el('div', {}, [
    el('span', { class: 'plugin-name' }, [document.createTextNode(plugin.name)]),
    el('span', { class: 'badge ' + (plugin.installed ? 'installed' : 'new') }, [
      document.createTextNode(plugin.installed ? 'in ' + MANIFEST_REL : 'not yet added'),
    ]),
    el('span', { class: 'badge ' + sourceBadge.cls }, [document.createTextNode(sourceBadge.text)]),
  ]);
  head.appendChild(nameWrap);
  wrap.appendChild(head);
  wrap.appendChild(el('div', { class: 'desc' }, [document.createTextNode(plugin.description || '')]));

  const statusLine = el('div', { class: 'status-line' });
  const statusBox = el('input', { type: 'checkbox' });
  statusBox.checked = !!plugin.status;
  statusLine.appendChild(statusBox);
  statusLine.appendChild(el('span', {}, [document.createTextNode('Enabled')]));
  wrap.appendChild(statusLine);

  const inputs = [];
  plugin.params.forEach((param) => {
    const row = el('div', { class: 'param-row' });
    const label = el('div', { class: 'param-label' }, [
      document.createTextNode(param.text),
      el('small', {}, [document.createTextNode(param.desc || param.key)]),
    ]);
    const input = renderParamInput(param);
    inputs.push(input);
    row.appendChild(label);
    row.appendChild(input);
    wrap.appendChild(row);
  });

  const saveRow = el('div', { class: 'save-row' });
  const saveBtn = el('button', {}, [document.createTextNode('Save ' + plugin.name)]);
  const msg = el('span', { class: 'save-msg' });
  saveBtn.addEventListener('click', async () => {
    const parameters = {};
    inputs.forEach((input) => {
      parameters[input.dataset.key] = input.value;
    });
    const payload = {
      name: plugin.name,
      status: statusBox.checked,
      description: plugin.description,
      parameters,
    };
    msg.textContent = 'Saving...';
    try {
      const resp = await fetch('/save-plugin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await resp.json();
      msg.textContent = json.ok ? 'Saved.' : 'Error: ' + json.error;
    } catch (e) {
      msg.textContent = 'Error: ' + e.message;
    }
  });
  saveRow.appendChild(saveBtn);
  saveRow.appendChild(msg);
  wrap.appendChild(saveRow);

  return wrap;
}

function renderAll() {
  const container = document.getElementById('plugins');
  container.innerHTML = '';
  DATA.forEach((plugin) => container.appendChild(renderPlugin(plugin)));
}

function renderOrphans() {
  const section = document.getElementById('orphansSection');
  const list = document.getElementById('orphansList');
  list.innerHTML = '';
  if (!ORPHANS.length) {
    section.style.display = 'none';
    return;
  }
  section.style.display = 'block';
  ORPHANS.forEach((name) => {
    const row = el('div', { class: 'status-line' });
    const label = el('span', {}, [document.createTextNode(name + '.js')]);
    label.style.flex = '1';
    const btn = el('button', { class: 'secondary' }, [document.createTextNode('Remove file + entry')]);
    btn.addEventListener('click', async () => {
      if (!confirm('Remove ' + PLUGINS_REL + '/' + name + '.js and its ' + MANIFEST_REL + ' entry?')) return;
      const resp = await fetch('/remove-orphan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name }),
      });
      const json = await resp.json();
      if (!json.ok) {
        alert(json.error);
        return;
      }
      location.reload();
    });
    row.appendChild(label);
    row.appendChild(btn);
    list.appendChild(row);
  });
}

function showSyncReport(report) {
  const msg = document.getElementById('syncMsg');
  const changed = report.filter((r) => r.action !== 'up to date');
  msg.textContent = changed.length
    ? changed.map((r) => r.file + ' [' + r.source + ']: ' + r.action).join(' | ')
    : 'All source plugins already up to date.';
}

document.getElementById('syncBtn').addEventListener('click', async () => {
  const resp = await fetch('/sync', { method: 'POST' });
  const json = await resp.json();
  if (!json.ok) {
    document.getElementById('syncMsg').textContent = json.error;
    return;
  }
  showSyncReport(json.report);
  location.reload();
});

// ---------------------------------------------------------------------------
// Known games (profiles) list
// ---------------------------------------------------------------------------

function renderProfiles() {
  const list = document.getElementById('profilesList');
  list.innerHTML = '';
  if (!KNOWN_PROFILES.length) {
    list.appendChild(
      el('div', { class: 'sub' }, [document.createTextNode('No saved games yet - switch to a game below to save one.')])
    );
    return;
  }
  KNOWN_PROFILES.forEach((p) => {
    const isCurrent = p.gameRoot === CURRENT_GAME_ROOT;
    const row = el('div', { class: 'profile-row' + (isCurrent ? ' current' : '') }, [
      el('span', {}, [
        el('span', { class: 'profile-name' }, [document.createTextNode(p.label)]),
        el('span', { class: 'profile-path' }, [document.createTextNode(p.gameRoot)]),
      ]),
      el('span', { class: 'sub' }, [document.createTextNode(isCurrent ? 'current' : 'switch')]),
    ]);
    if (!isCurrent) {
      row.addEventListener('click', () => {
        applyPaths(p.gameRoot, p.globPluginsDir, p.specificPluginsDir);
      });
    }
    list.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// Folder browser modal
// ---------------------------------------------------------------------------

const browseModal = document.getElementById('browseModal');
const browseCurrentPath = document.getElementById('browseCurrentPath');
const browseList = document.getElementById('browseList');
const browseErr = document.getElementById('browseErr');
let browseTargetInputId = null;
let browsePath = null;

async function loadBrowseDir(dirPath) {
  browseErr.textContent = '';
  try {
    const resp = await fetch('/list-dir?path=' + encodeURIComponent(dirPath));
    const json = await resp.json();
    if (!json.ok) {
      browseErr.textContent = json.error;
      return;
    }
    browsePath = json.path;
    browseCurrentPath.textContent = browsePath;
    browseList.innerHTML = '';
    if (json.parent) {
      const up = el('div', { class: 'modal-row up' }, [document.createTextNode('.. (up one level)')]);
      up.addEventListener('click', () => loadBrowseDir(json.parent));
      browseList.appendChild(up);
    }
    json.dirs.forEach((name) => {
      const row = el('div', { class: 'modal-row' }, [document.createTextNode(name)]);
      row.addEventListener('dblclick', () => loadBrowseDir(browsePath + '/' + name));
      row.addEventListener('click', () => loadBrowseDir(browsePath + '/' + name));
      browseList.appendChild(row);
    });
  } catch (e) {
    browseErr.textContent = e.message;
  }
}

document.querySelectorAll('[data-browse-target]').forEach((btn) => {
  btn.addEventListener('click', () => {
    browseTargetInputId = btn.dataset.browseTarget;
    const startPath = document.getElementById(browseTargetInputId).value;
    browseModal.style.display = 'flex';
    loadBrowseDir(startPath);
  });
});

document.getElementById('browseCancel').addEventListener('click', () => {
  browseModal.style.display = 'none';
});

document.getElementById('browseSelect').addEventListener('click', () => {
  const targetId = browseTargetInputId;
  browseModal.style.display = 'none';
  if (!targetId || !browsePath) return;
  document.getElementById(targetId).value = browsePath;
  // Picking a different game root pulls in that game's saved folders (if any).
  if (targetId === 'gameRootInput') {
    const known = KNOWN_PROFILES.find((p) => p.gameRoot === browsePath);
    if (known) {
      document.getElementById('globPluginsInput').value = known.globPluginsDir;
      document.getElementById('specificPluginsInput').value = known.specificPluginsDir;
    }
  }
  // Apply right away: previously the pick only filled the text box, and a
  // reload before pressing Apply re-rendered the old saved paths.
  document.getElementById('applyPathsBtn').click();
});

// ---------------------------------------------------------------------------
// Switch game root / global / game-specific folders without relaunching
// ---------------------------------------------------------------------------

async function applyPaths(gameRootVal, globVal, specificVal) {
  const pathMsg = document.getElementById('pathMsg');
  pathMsg.className = '';
  pathMsg.textContent = 'Switching...';
  try {
    const resp = await fetch('/set-paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameRoot: gameRootVal, globPluginsDir: globVal, specificPluginsDir: specificVal }),
    });
    const json = await resp.json();
    if (json.ok) {
      location.reload();
    } else {
      pathMsg.className = 'error';
      pathMsg.textContent = json.error;
    }
  } catch (e) {
    pathMsg.className = 'error';
    pathMsg.textContent = e.message;
  }
}

document.getElementById('applyPathsBtn').addEventListener('click', () => {
  applyPaths(
    document.getElementById('gameRootInput').value,
    document.getElementById('globPluginsInput').value,
    document.getElementById('specificPluginsInput').value
  );
});

renderAll();
renderOrphans();
renderProfiles();
showSyncReport(INITIAL_SYNC);
</script>
</body>
</html>`;
}

// Blocks DNS-rebinding and cross-origin browser requests to this local tool.
function requestHostAndOriginAllowed(req) {
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) {
    return false;
  }
  const origin = req.headers.origin;
  if (origin) {
    const allowedOrigins = [
      `http://127.0.0.1:${actualPort}`,
      `http://localhost:${actualPort}`,
    ];
    if (!allowedOrigins.includes(String(origin).toLowerCase())) return false;
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    if (!requestHostAndOriginAllowed(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden host or origin' });
      return;
    }

    if (req.method === 'GET' && req.url === '/') {
      const check = validatePaths(state.gameRoot, state.globPluginsDir, state.specificPluginsDir);
      let data = [];
      let orphans = [];
      if (check.ok) {
        data = buildPluginData();
        orphans = listOrphanFiles(new Set(collectSourceFiles().map((e) => e.file)));
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderPage(data, check.ok ? lastSyncReport : [], check.ok ? null : check.error, orphans));
      return;
    }

    if (req.method === 'POST' && req.url === '/sync') {
      const check = validatePaths(state.gameRoot, state.globPluginsDir, state.specificPluginsDir);
      if (!check.ok) {
        sendJson(res, 400, { ok: false, error: check.error });
        return;
      }
      const { report, orphans } = syncPlugins();
      lastSyncReport = report;
      sendJson(res, 200, { ok: true, report, orphans });
      return;
    }

    if (req.method === 'POST' && req.url === '/remove-orphan') {
      const check = validatePaths(state.gameRoot, state.globPluginsDir, state.specificPluginsDir);
      if (!check.ok) {
        sendJson(res, 400, { ok: false, error: check.error });
        return;
      }
      const bodyText = await readBody(req);
      let body;
      try {
        body = JSON.parse(bodyText || '{}');
      } catch (e) {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }
      const name = body && typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || path.basename(name) !== name || name.startsWith('.')) {
        sendJson(res, 400, { ok: false, error: 'invalid plugin name' });
        return;
      }
      const sourceSet = new Set(collectSourceFiles().map((e) => e.file));
      const fileName = name.toLowerCase().endsWith('.js') ? name : `${name}.js`;
      if (sourceSet.has(fileName)) {
        sendJson(res, 400, {
          ok: false,
          error: `"${name}" is provided by the source folders; manage it from the plugin list instead`,
        });
        return;
      }
      if (!fs.existsSync(path.join(state.pluginsDir, fileName))) {
        sendJson(res, 404, { ok: false, error: `no such file: ${state.pluginsRel}/${fileName}` });
        return;
      }
      const removed = removePluginArtifacts(name);
      sendJson(res, 200, { ok: true, removed });
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/list-dir')) {
      const reqUrl = new URL(req.url, `http://localhost`);
      const target = toWslPath(reqUrl.searchParams.get('path')) || state.gameRoot;
      try {
        sendJson(res, 200, { ok: true, ...listSubdirs(target) });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: `can't open "${target}": ${e.message}` });
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/set-paths') {
      const bodyText = await readBody(req);
      const body = JSON.parse(bodyText || '{}');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'request body must be an object' });
        return;
      }
      // The values sent from the GUI are authoritative. A blank field is an
      // error, not a silent fallback to the previous (or saved-profile) value.
      for (const key of ['gameRoot', 'globPluginsDir', 'specificPluginsDir']) {
        if (typeof body[key] !== 'string' || !body[key].trim()) {
          sendJson(res, 400, { ok: false, error: `${key} is empty` });
          return;
        }
      }
      const newGameRoot = path.resolve(toWslPath(body.gameRoot.trim()));
      const newGlobPluginsDir = path.resolve(toWslPath(body.globPluginsDir.trim()));
      const newSpecificPluginsDir = path.resolve(toWslPath(body.specificPluginsDir.trim()));
      const check = validatePaths(newGameRoot, newGlobPluginsDir, newSpecificPluginsDir);
      if (!check.ok) {
        sendJson(res, 400, { ok: false, error: check.error });
        return;
      }
      state.gameRoot = newGameRoot;
      state.globPluginsDir = newGlobPluginsDir;
      state.specificPluginsDir = newSpecificPluginsDir;
      recomputeDerivedPaths();
      saveProfile(state.gameRoot, state.globPluginsDir, state.specificPluginsDir);
      try {
        ({ report: lastSyncReport } = syncPlugins());
      } catch (syncError) {
        lastSyncReport = [{ file: 'sync', source: '', action: `failed: ${syncError.message}` }];
      }
      sendJson(res, 200, {
        ok: true,
        gameRoot: state.gameRoot,
        globPluginsDir: state.globPluginsDir,
        specificPluginsDir: state.specificPluginsDir,
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/save-plugin') {
      const check = validatePaths(state.gameRoot, state.globPluginsDir, state.specificPluginsDir);
      if (!check.ok) {
        sendJson(res, 400, { ok: false, error: check.error });
        return;
      }
      const bodyText = await readBody(req);
      const entry = JSON.parse(bodyText);
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof entry.name !== 'string' ||
        !entry.name
      ) {
        sendJson(res, 400, { ok: false, error: 'missing plugin name' });
        return;
      }
      if (
        entry.parameters !== undefined &&
        (entry.parameters === null || typeof entry.parameters !== 'object' || Array.isArray(entry.parameters))
      ) {
        sendJson(res, 400, { ok: false, error: 'parameters must be an object' });
        return;
      }
      const sourceNames = new Set(
        collectSourceFiles().map((entry) => pluginNameFromFile(entry.file))
      );
      if (!sourceNames.has(entry.name)) {
        sendJson(res, 400, {
          ok: false,
          error: `plugin "${entry.name}" is not provided by this repo's plugin folders`,
        });
        return;
      }
      const pluginsFileState = readPluginsJs();
      const idx = pluginsFileState.plugins.findIndex((p) => p && p.name === entry.name);
      const existing = idx === -1 ? null : pluginsFileState.plugins[idx];

      const mergedParams = {};
      if (existing && existing.parameters && typeof existing.parameters === 'object') {
        for (const key of Object.keys(existing.parameters)) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
          mergedParams[key] = existing.parameters[key];
        }
      }
      for (const key of Object.keys(entry.parameters || {})) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        mergedParams[key] = entry.parameters[key];
      }

      const newEntry = {};
      if (existing) {
        for (const key of Object.keys(existing)) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
          newEntry[key] = existing[key];
        }
      }
      newEntry.name = entry.name;
      newEntry.status = !!entry.status;
      newEntry.description =
        typeof entry.description === 'string'
          ? entry.description
          : existing && typeof existing.description === 'string'
          ? existing.description
          : '';
      newEntry.parameters = mergedParams;
      if (idx === -1) pluginsFileState.plugins.push(newEntry);
      else pluginsFileState.plugins[idx] = newEntry;
      writePluginsJs(pluginsFileState);
      sendJson(res, 200, { ok: true });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    const status = e && e.statusCode ? e.statusCode : e instanceof SyntaxError ? 400 : 500;
    if (status === 413) res.setHeader('Connection', 'close');
    sendJson(res, status, { ok: false, error: e && e.message ? e.message : String(e) });
  }
});

function startServer(triedFallback) {
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log(`Plugin Configurator running at ${url}`);
    console.log(`Game root:          ${state.gameRoot}`);
    console.log(`Global plugins:     ${state.globPluginsDir}`);
    console.log(`Game-specific:      ${state.specificPluginsDir}`);
    console.log(`Layout:             ${state.layoutMode === 'mod' ? 'bundled (mods/_loader + ' + MOD_ID + ' mod)' : 'standard'}`);
    console.log(`plugin manifest:    ${state.pluginsJsFile}`);
    const openCmd =
      process.platform === 'win32'
        ? `start "" "${url}"`
        : process.platform === 'darwin'
        ? `open "${url}"`
        : isWsl
        ? `cmd.exe /c start "" "${url}"`
        : `xdg-open "${url}"`;
    exec(openCmd, () => {});
  });
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Port ${port} is already in use, picking a free port instead...`);
    port = 0; // 0 tells the OS to assign any free port
    startServer(true);
  } else {
    throw e;
  }
});

server.on('listening', () => {
  port = server.address().port; // capture the actual port, in case it was auto-assigned
});

startServer(false);
