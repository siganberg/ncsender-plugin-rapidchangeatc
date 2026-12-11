// Every prompt code the plugin can send must have a message in the manifest.
// Without one ncSender opens no prompt and the M0 holds with nothing on screen.
// Run: node messages.test.js
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, 'commands.js'), 'utf8');
const messages = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8')).messages || {};
// The code up to its tool numbers: MANUAL_LOAD_TOOL_${n} and
// MANUAL_SWAP_TOOL_${a}_TO_${b} are looked up as MANUAL_LOAD_TOOL / MANUAL_SWAP_TOOL.
const codes = [...new Set([...src.matchAll(/PLUGIN_[A-Z0-9]+:((?:[A-Z0-9_]|\$\d)+?)(?=_\$\{|[^A-Z0-9_$]|\$[^\d])/g)].map(m => m[1]))];
assert(codes.length >= 6, 'found the codes: ' + codes.join(' '));
// swapCode() builds these three from a variable.
for (const c of [...src.matchAll(/'(MANUAL_SWAP_[A-Z_]+)'/g)].map(m => m[1])) codes.push(c);
assert(codes.filter(c => /^MANUAL_SWAP_/.test(c)).length === 3, 'the three swap codes');
const missing = codes.filter(c => !messages[c]);
assert.deepEqual(missing, [], 'no manifest message for: ' + missing.join(', '));
for (const [code, m] of Object.entries(messages)) assert(m.title && m.message, code + ' needs a title and a message');
console.log('ok - ' + codes.length + ' prompt codes, all in the manifest');
