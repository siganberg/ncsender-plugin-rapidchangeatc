// Two tools that are both outside the magazine: one swap prompt, not an unload
// prompt then a load prompt. Run: node manual-swap.test.js
const fs = require('fs'); const vm = require('vm'); const path = require('path');
function run(command, tool, host, extra = {}) {
  const code = fs.readFileSync(path.join(__dirname, 'commands.js'), 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
  const ctx = { console, pluginContext: { armTlsWriteback() {}, getFirmwareSetting() { return null; } } };
  vm.createContext(ctx);
  vm.runInContext(code + '\n;this.__api = { onBeforeCommand, buildInitialConfig };', ctx);
  const settings = ctx.__api.buildInitialConfig({ toolSetter: { x: 10, y: 20, z: -80 }, pocket1: { x: 100, y: 50, z: -60 }, ...extra });
  const ms = { tool, toolLengthSet: true, zeroSetWithoutTlr: false, zeroTool: 0, mpos: { x: 250, y: 300, z: -20 } };
  const cmds = [{ command, isOriginal: true, displayCommand: null }];
  const out = ctx.__api.onBeforeCommand(cmds, { machineState: ms, tools: [], safeZHeight: -5, host }, settings).map(c => c.command);
  return { lines: out, pockets: settings.pockets };
}
const assert = require('assert');
const msgs = (l) => l.filter(x => /PLUGIN_RAPIDCHANGEATC:/.test(x)).map(x => x.replace(/.*PLUGIN_RAPIDCHANGEATC:([A-Z0-9_]+).*/, '$1'));
const count = (l, re) => l.filter(x => re.test(x)).length;
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok -', name); };
const HOST = { manualSwapPrompt: true };
const P = run('M6 T1', 0, HOST).pockets; const A = P + 5, B = P + 9;

t('two hand tools: one swap prompt naming both', () => {
  const { lines } = run(`M6 T${B}`, A, HOST);
  assert.deepEqual(msgs(lines), [`MANUAL_SWAP_TOOL_${A}_TO_${B}`]);
  assert.equal(count(lines, /^M0$/), 1);
  assert.equal(count(lines, /^M61 Q0$/), 0, 'the tool number stays until the prompt is answered');
  const m0 = lines.indexOf('M0');
  assert(lines.indexOf(`M61 Q${B}`) > m0, 'the new tool is set after the prompt');
});
t('a host that does not say it can show it keeps the two prompts', () => {
  for (const host of [undefined, {}, { manualSwapPrompt: false }]) {
    const { lines } = run(`M6 T${B}`, A, host);
    assert.deepEqual(msgs(lines), [`MANUAL_UNLOAD_TOOL_${A}`, `MANUAL_LOAD_TOOL_${B}`]);
    assert.equal(count(lines, /^M0$/), 2);
  }
});
t('magazine tool to hand tool: load prompt only', () => {
  const { lines } = run(`M6 T${B}`, 1, HOST);
  assert.deepEqual(msgs(lines).filter(m => /^MANUAL_/.test(m)), [`MANUAL_LOAD_TOOL_${B}`]);
});
t('hand tool to magazine tool: unload prompt only', () => {
  const { lines } = run('M6 T1', A, HOST);
  assert.deepEqual(msgs(lines).filter(m => /^MANUAL_/.test(m)), [`MANUAL_UNLOAD_TOOL_${A}`]);
});
t('hand tool to no tool, and no tool to hand tool, are unchanged', () => {
  assert.deepEqual(msgs(run('M6 T0', A, HOST).lines), [`MANUAL_UNLOAD_TOOL_${A}`]);
  assert.deepEqual(msgs(run(`M6 T${B}`, 0, HOST).lines), [`MANUAL_LOAD_TOOL_${B}`]);
});
t('probe to hand tool: one prompt, the probe stays the tool until it is answered', () => {
  const { lines } = run(`M6 T${B}`, 99, HOST);
  assert.deepEqual(msgs(lines), [`MANUAL_SWAP_FROM_PROBE_99_TO_${B}`]);
  assert.equal(count(lines, /^M0$/), 1);
  assert.equal(count(lines, /^M61 Q0$/), 0);
  assert(lines.indexOf(`M61 Q${B}`) > lines.indexOf('M0'));
});
t('hand tool to probe: one prompt', () => {
  const { lines } = run('M6 T99', A, HOST);
  assert.deepEqual(msgs(lines), [`MANUAL_SWAP_TO_PROBE_${A}_TO_99`]);
  assert.equal(count(lines, /^M0$/), 1);
  assert(lines.indexOf('M61 Q99') > lines.indexOf('M0'));
});
t('a probe with its own unload routine is put away by it: only the load prompt', () => {
  const { lines } = run(`M6 T${B}`, 99, HOST, { probeUnloadGcode: 'G53 G0 X1 Y2' });
  assert.deepEqual(msgs(lines), [`MANUAL_LOAD_TOOL_${B}`]);
  assert(lines.includes('G53 G0 X1 Y2') && lines.includes('M61 Q0'));
});
t('a probe with its own load routine is fetched by it: only the unload prompt', () => {
  const { lines } = run('M6 T99', A, HOST, { probeLoadGcode: 'G53 G0 X3 Y4' });
  assert.deepEqual(msgs(lines), [`MANUAL_UNLOAD_TOOL_${A}`]);
  assert(lines.includes('G53 G0 X3 Y4'));
});
t('probe swaps on a host without the swap prompt keep the two prompts', () => {
  assert.deepEqual(msgs(run(`M6 T${B}`, 99, {}).lines), ['MANUAL_UNLOAD_PROBE_99', `MANUAL_LOAD_TOOL_${B}`]);
  assert.deepEqual(msgs(run('M6 T99', A, {}).lines), [`MANUAL_UNLOAD_TOOL_${A}`, 'MANUAL_LOAD_PROBE_99']);
});
t('magazine tool to probe, and probe to magazine tool: one probe prompt as before', () => {
  assert.deepEqual(msgs(run('M6 T99', 1, HOST).lines).filter(m => /^MANUAL_/.test(m)), ['MANUAL_LOAD_PROBE_99']);
  assert.deepEqual(msgs(run('M6 T1', 99, HOST).lines).filter(m => /^MANUAL_/.test(m)), ['MANUAL_UNLOAD_PROBE_99']);
});
console.log(n + ' passed');
