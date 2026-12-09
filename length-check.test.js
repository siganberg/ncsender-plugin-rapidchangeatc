// Check Tool Length Before Unload: re-measure the outgoing tool and stop if it
// moved. Run: node length-check.test.js
const fs = require('fs'); const vm = require('vm'); const path = require('path');
const assert = require('assert');
function run(command, ms, settingsRaw = {}, extra = {}) {
  const code = fs.readFileSync(path.join(__dirname, 'commands.js'), 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
  const ctx = { console, pluginContext: { getFirmwareSetting() { return null; } } };
  vm.createContext(ctx);
  vm.runInContext(code + '\n;this.__api = { onBeforeCommand, buildInitialConfig };', ctx);
  const settings = ctx.__api.buildInitialConfig(settingsRaw);
  const cmds = [{ command, isOriginal: true, displayCommand: null }];
  return ctx.__api.onBeforeCommand(cmds, { machineState: ms, tools: [], safeZHeight: -5, ...extra }, settings)
    .map(c => c.command);
}
const cfg = { toolSetter: { x: 10, y: 20 }, pocket1: { x: 100, y: 50 }, checkLengthBeforeUnload: true };
const base = { tool: 1, toolLengthSet: true, zeroSetWithoutTlr: false, zeroTool: 0, mpos: { x: 250, y: 300, z: -20 } };
const at = (l, re) => l.findIndex(x => re.test(x));
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('off by default', () => {
  const lines = run('M6 T2', base, { ...cfg, checkLengthBeforeUnload: undefined });
  assert.equal(at(lines, /_nc_lc_/), -1);
});
t('on: measures before the unload and compares with the offset in use', () => {
  const lines = run('M6 T2', base, cfg);
  const ref = at(lines, /#<_nc_lc_ref> = #5403/);
  const guard = at(lines, /o320 IF \[#<_nc_lc_ref> NE 0\]/);
  const probe = lines.findIndex((x, i) => i > guard && /G38\.2/.test(x));
  const got = at(lines, /#<_nc_lc_got> = \[#5063 \+ #<_cur_wcs_z_ofs>\]/);
  const drift = at(lines, /#<_nc_lc_dif> = \[#<_nc_lc_got> - #<_nc_lc_ref>\]/);
  assert(got > probe && drift > got);
  const restore = at(lines, /G43\.1 Z\[#<_nc_lc_ref>\]/);
  const unload = at(lines, /M4 S/);
  assert(ref >= 0 && guard > ref && probe > guard && drift > probe && restore > drift);
  assert(unload > restore, 'check runs before the unload spin');
  assert.equal(at(lines, /\$#=_tool_offset/) > unload, true, 'no offset notify from the check');
});
t('stops with the dialog only past the tolerance', () => {
  const lines = run('M6 T2', base, { ...cfg, lengthCheckTolerance: 0.25 });
  const cond = at(lines, /o321 IF \[ABS\[#<_nc_lc_dif>\] GT 0\.25\]/);
  const msg = at(lines, /\(MSG, PLUGIN_RAPIDCHANGEATC:LENGTH_CHANGED_1\)/);
  assert(cond >= 0 && at(lines, /\(PRINT, T1 length check: over tolerance\)/) > cond);
  assert(msg > cond && lines[msg + 1].trim() === 'M0');
  assert(at(lines, /o321 ENDIF/) > msg + 1);
});
t('every check prints expected, measured and difference before the test', () => {
  const lines = run('M6 T2', base, { ...cfg, lengthCheckTolerance: 0.25 });
  const vals = at(lines, /\(PRINT, T1 expected #<_nc_lc_ref> measured #<_nc_lc_got>\)/);
  const diff = at(lines, /\(PRINT, T1 difference #<_nc_lc_dif> mm, tolerance 0\.25\)/);
  const cond = at(lines, /o321 IF/);
  assert(vals >= 0 && diff === vals + 1 && cond > diff, 'printed outside the tolerance test');
});
t('no offset in use: says it skipped', () => {
  const lines = run('M6 T2', base, cfg);
  const els = at(lines, /^\s*o320 ELSE/);
  assert(els > at(lines, /o321 ENDIF/));
  assert(/\(PRINT, T1 length check skipped: no tool offset in use\)/.test(lines[els + 1]));
  assert(/o320 ENDIF/.test(lines[els + 2]));
});
t('tolerance is clamped', () => {
  assert(at(run('M6 T2', base, { ...cfg, lengthCheckTolerance: 0 }), /GT 0\.01\]/) >= 0);
  assert(at(run('M6 T2', base, { ...cfg, lengthCheckTolerance: 99 }), /GT 5\]/) >= 0);
});
t('nothing to check with no tool or the probe', () => {
  assert.equal(at(run('M6 T2', { ...base, tool: 0 }, cfg), /_nc_lc_/), -1);
  assert.equal(at(run('M6 T2', { ...base, tool: 99 }, cfg), /_nc_lc_/), -1);
});
t('skipped when Z0 is being kept (that step just measured the tool)', () => {
  const lines = run('M6 T2', { ...base, toolLengthSet: false, zeroSetWithoutTlr: true, zeroTool: 1 }, cfg);
  assert.equal(at(lines, /_nc_lc_/), -1);
});
t('runs on FluidNC too (no override control)', () => {
  const lines = run('M6 T2', base, cfg, { controller: { overrideControl: false } });
  assert(at(lines, /#<_nc_lc_ref> = #5403/) >= 0);
  assert.equal(at(lines, /M51/), -1);
});
t('hand-loaded tools are checked too', () => {
  const lines = run('M6 T2', { ...base, tool: 12 }, cfg);
  assert(at(lines, /LENGTH_CHANGED_12/) >= 0);
});
t('o-blocks balance and lines fit the controller', () => {
  const lines = run('M6 T2', base, cfg);
  const opens = lines.filter(l => /^\s*(\$keepout_off )?o\d+ IF/.test(l)).length;
  const closes = lines.filter(l => /^\s*o\d+ ENDIF/.test(l)).length;
  assert.equal(opens, closes);
  lines.forEach(l => assert(l.length <= 79, 'too long: ' + l));
});
t('$TLS is unchanged', () => {
  const lines = run('$TLS', base, cfg);
  assert.equal(at(lines, /_nc_lc_/), -1);
  assert(at(lines, /#<_nc_last_tlo> = \[#5063 \+ #<_cur_wcs_z_ofs>\]/) >= 0);
});
console.log(`${n} passed`);
