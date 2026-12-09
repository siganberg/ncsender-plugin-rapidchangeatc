/**
 * Rapid Change ATC - Command Processor
 * Pure command processing logic for automatic tool changer support.
 * Runs on Node.js natively OR on .NET via Jint.
 * No import/require/fetch/ctx — pure input→output.
 *
 * Copyright (C) 2024 Francis Marasigan
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

const ALLOWED_COLLET_SIZES = ['ER11', 'ER16', 'ER20', 'ER25', 'ER32'];
const ALLOWED_MODELS = ['Basic', 'Pro', 'Premium'];
const ORIENTATIONS = ['X', 'Y'];
const DIRECTIONS = ['Positive', 'Negative'];
const PROBE_TOOL_NUMBER = 99;

// === M6 Pattern Matching (inlined from gcode-patterns.js) ===

const M6_PATTERN = /(?:^|[^A-Z])M0*6(?:\s*T0*(\d+)|(?=[^0-9T])|$)|(?:^|[^A-Z])T0*(\d+)\s*M0*6(?:[^0-9]|$)/i;
// `$slot1`, `$slot2`, ... `$SLOT03` — leading zeros tolerated so a macro
// generator that pads numbers still resolves to the same slot.
const SLOT_PATTERN = /^\$SLOT0*(\d+)$/i;

function isGcodeComment(command) {
  const trimmed = command.trim();
  const withoutLineNumber = trimmed.replace(/^N\d+\s*/i, '');
  if (withoutLineNumber.startsWith(';')) {
    return true;
  }
  if (withoutLineNumber.startsWith('(') && withoutLineNumber.endsWith(')')) {
    return true;
  }
  return false;
}

function parseM6Command(command) {
  if (!command || typeof command !== 'string') {
    return null;
  }
  if (isGcodeComment(command)) {
    return null;
  }
  const normalizedCommand = command.trim().toUpperCase();
  const match = normalizedCommand.match(M6_PATTERN);
  if (!match) {
    return null;
  }
  const toolNumberStr = match[1] || match[2];
  const toolNumber = toolNumberStr ? parseInt(toolNumberStr, 10) : null;
  return {
    toolNumber: Number.isFinite(toolNumber) ? toolNumber : null,
    matched: true
  };
}

function parseSlotCommand(command) {
  if (!command || typeof command !== 'string') {
    return null;
  }
  const match = command.trim().toUpperCase().match(SLOT_PATTERN);
  if (!match) {
    return null;
  }
  const slotNumber = parseInt(match[1], 10);
  return Number.isFinite(slotNumber) && slotNumber > 0 ? slotNumber : null;
}

// Re-indent a user-authored g-code block so it lines up with the macro it
// gets spliced into. Blank lines are dropped — an empty setting must
// contribute nothing at all, not a stray newline.
function indentBlock(text) {
  if (!text) return '';
  const lines = String(text).split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  return lines.join('\n    ');
}

function auxOnOff(auxOutput) {
  if (auxOutput === 'M7' || auxOutput === 'M8') return { on: auxOutput, off: 'M9' };
  if (typeof auxOutput === 'number' && auxOutput >= 0) {
    return { on: `M64 P${auxOutput}`, off: `M65 P${auxOutput}` };
  }
  return { on: '', off: '' };
}

// The old "Switch Aux during TLS" dropdown is gone — Pre/Post TLS events
// cover it and more. Configs saved with the dropdown are converted to the
// equivalent event g-code on first load, so an existing toolsetter that
// needed an aux pulse keeps working without the operator retyping it.
function migrateLegacyTlsAux(auxOutput, action) {
  if (auxOutput === undefined || auxOutput === null || auxOutput === -1) return '';
  const { on, off } = auxOnOff(auxOutput);
  const cmd = action === 'on' ? on : off;
  return cmd ? `G4 P0\n${cmd}\nG4 P0` : '';
}

// === Sanitization / Validation Helpers ===

const clampSlots = (value) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return 6;
  return Math.min(Math.max(parsed, 1), 8);
};

const clampAtcStartDelay = (value) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(Math.max(parsed, 0), 10);
};

const toFiniteNumber = (value, fallback = 0) => {
  const num = Number.parseFloat(value);
  return Number.isFinite(num) ? num : fallback;
};

const sanitizeColletSize = (value) => (ALLOWED_COLLET_SIZES.includes(value) ? value : 'ER20');
const sanitizeModel = (value) => (ALLOWED_MODELS.includes(value) ? value : 'Pro');
const sanitizeOrientation = (value) => (ORIENTATIONS.includes(value) ? value : 'Y');
const sanitizeDirection = (value) => (DIRECTIONS.includes(value) ? value : 'Negative');
const sanitizeCoords = (coords = {}) => ({
  x: toFiniteNumber(coords.x),
  y: toFiniteNumber(coords.y)
});

const clampRpm = (value) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(Math.max(parsed, 500), 2000);
};

const getDefaultLoadRpm = (colletSize) => {
  if (colletSize === 'ER16') return 1600;
  return 1200;
};

const getDefaultUnloadRpm = (colletSize) => {
  if (colletSize === 'ER16') return 2000;
  return 1500;
};

const getDefaultSpindleAtSpeed = (colletSize) => {
  return true;
};

const getDefaultZRetreat = (colletSize) => {
  if (colletSize === 'ER16') return 17;
  return 7;
};

// === Magazines ===
//
// A machine can carry more than one magazine — typically a second row bolted
// alongside the first. Each one is its own piece of hardware: its own first
// slot, spacing, axis, and its own engagement height and sensor zones, since
// no two are ever mounted at exactly the same height.
//
// Slot numbers run straight through them. Two magazines of 6 give slots 1-6
// and 7-12; the operator never has to think in terms of "magazine 2, slot 3".

const MAX_MAGAZINES = 3;

const buildMagazine = (raw = {}, fallback = {}) => {
  const colletSize = sanitizeColletSize(raw.colletSize ?? fallback.colletSize);
  const num = (key, fallbackValue) => (
    raw[key] !== undefined && raw[key] !== null
      ? toFiniteNumber(raw[key], fallbackValue)
      : fallbackValue
  );

  return {
    colletSize,
    model: sanitizeModel(raw.model ?? fallback.model),
    // Most second magazines are the same product bolted to the same
    // spoilboard, so the engagement height and both zones match the first one
    // and only X/Y differ. This says "take them from magazine 1"; turning it
    // off lets that magazine keep its own, from its own Auto Detect. It has no
    // meaning on magazine 1 itself.
    useFirstZ: raw.useFirstZ !== undefined && raw.useFirstZ !== null ? !!raw.useFirstZ : true,
    slots: clampSlots(raw.slots ?? fallback.slots),
    orientation: sanitizeOrientation(raw.orientation ?? fallback.orientation),
    direction: sanitizeDirection(raw.direction ?? fallback.direction),
    slotDistance: num('slotDistance', toFiniteNumber(fallback.slotDistance, 45)),
    slot1: sanitizeCoords(raw.slot1 ?? fallback.slot1),
    zEngagement: num('zEngagement', toFiniteNumber(fallback.zEngagement, -50)),
    zone1: num('zone1', toFiniteNumber(fallback.zone1, -27.0)),
    zone2: num('zone2', toFiniteNumber(fallback.zone2, -22.0))
  };
};

// Installs that predate multiple magazines have the one magazine spread across
// the top level as `pockets` / `pocket1` / `pocketDistance`. Fold that into the
// list rather than asking the operator to re-enter a working setup.
const buildMagazines = (raw = {}) => {
  const legacy = {
    colletSize: raw.colletSize ?? raw.model,
    model: raw.model ?? raw.trip ?? raw.modelName ?? raw.machineModel,
    slots: raw.pockets,
    orientation: raw.orientation,
    direction: raw.direction,
    slotDistance: raw.pocketDistance,
    slot1: raw.pocket1,
    zEngagement: raw.zEngagement,
    zone1: raw.zone1,
    zone2: raw.zone2
  };

  const list = Array.isArray(raw.magazines) && raw.magazines.length > 0
    ? raw.magazines.slice(0, MAX_MAGAZINES)
    : [legacy];

  const magazines = list.map((mag, index) => buildMagazine(mag, index === 0 ? legacy : {}));

  // Resolve "same as magazine 1" here, once, so every routine downstream just
  // reads the magazine it was handed.
  const first = magazines[0];
  first.useFirstZ = false;
  return magazines.map((mag, index) => (
    index > 0 && mag.useFirstZ
      ? { ...mag, zEngagement: first.zEngagement, zone1: first.zone1, zone2: first.zone2 }
      : mag
  ));
};

const totalSlots = (magazines) => magazines.reduce((sum, mag) => sum + mag.slots, 0);

// The magazine that owns a slot, and that slot's position within it.
function magazineForSlot(settings, slotNum) {
  const magazines = settings.magazines ?? [];
  let first = 1;
  for (let i = 0; i < magazines.length; i++) {
    const mag = magazines[i];
    if (slotNum >= first && slotNum < first + mag.slots) {
      return { magazine: mag, magazineIndex: i, slotInMagazine: slotNum - first + 1 };
    }
    first += mag.slots;
  }
  return null;
}

// The routines below all read the flat settings keys. Rather than thread a
// magazine through every one of them, swap that magazine's values in and hand
// the routine the settings object it already expects.
function settingsForSlot(settings, slotNum) {
  const found = magazineForSlot(settings, slotNum);
  if (!found) return settings;
  const mag = found.magazine;
  return {
    ...settings,
    colletSize: mag.colletSize,
    model: mag.model,
    orientation: mag.orientation,
    direction: mag.direction,
    pocket1: mag.slot1,
    pocketDistance: mag.slotDistance,
    zEngagement: mag.zEngagement,
    zone1: mag.zone1,
    zone2: mag.zone2
  };
}

const buildInitialConfig = (raw = {}) => {
  const magazines = buildMagazines(raw);
  const firstMagazine = magazines[0];
  const colletSize = firstMagazine.colletSize;

  const loadRpm = raw.loadRpm !== undefined && raw.loadRpm !== null
    ? toFiniteNumber(raw.loadRpm, getDefaultLoadRpm(colletSize))
    : getDefaultLoadRpm(colletSize);
  const unloadRpm = raw.unloadRpm !== undefined && raw.unloadRpm !== null
    ? toFiniteNumber(raw.unloadRpm, getDefaultUnloadRpm(colletSize))
    : getDefaultUnloadRpm(colletSize);
  const spindleAtSpeed = raw.spindleAtSpeed !== undefined && raw.spindleAtSpeed !== null
    ? !!raw.spindleAtSpeed
    : getDefaultSpindleAtSpeed(colletSize);
  const zRetreat = raw.zRetreat !== undefined && raw.zRetreat !== null
    ? toFiniteNumber(raw.zRetreat, getDefaultZRetreat(colletSize))
    : getDefaultZRetreat(colletSize);

  return {
    magazines,

    colletSize,
    // Storage keys stay `pockets` / `pocket1` / `pocketDistance` even though
    // the UI now says "slot" — the core's PluginManager reads `pockets` to
    // sync the app-level tool count when the plugin is enabled, and existing
    // installs already have these keys on disk. With more than one magazine
    // `pockets` is the total across all of them, which is exactly the tool
    // count the app should show. The rest mirror the first magazine so an
    // older build, or anything else reading this file, still finds a magazine
    // where it expects one.
    pockets: totalSlots(magazines),
    model: firstMagazine.model,
    orientation: firstMagazine.orientation,
    direction: firstMagazine.direction,
    showMacroCommand: raw.showMacroCommand ?? false,
    spindleAtSpeed,
    addProbe: raw.addProbe ?? false,
    atcStartDelay: clampAtcStartDelay(raw.atcStartDelay ?? raw.spindleDelay),

    pocket1: firstMagazine.slot1,
    toolSetter: sanitizeCoords(raw.toolSetter),
    manualTool: sanitizeCoords(raw.manualTool),
    pocketDistance: firstMagazine.slotDistance,

    zEngagement: firstMagazine.zEngagement,
    zSafe: toFiniteNumber(raw.zSafe, 0), // fallback; overridden by context.safeZHeight at runtime
    zSpinOff: toFiniteNumber(raw.zSpinOff, 23),
    zRetreat,
    zProbeStart: toFiniteNumber(raw.zProbeStart, -20),
    zone1: toFiniteNumber(raw.zone1, -27.0),
    zone2: toFiniteNumber(raw.zone2, -22.0),

    loadRpm,
    unloadRpm,
    loadPlunges: Math.min(Math.max(toFiniteNumber(raw.loadPlunges, 3), 1), 10),
    unloadPlunges: Math.min(Math.max(toFiniteNumber(raw.unloadPlunges, 1), 1), 10),
    engageFeedrate: toFiniteNumber(raw.engageFeedrate, 3500),
    // Pro: each magazine is published as an ATC Zone in Keepout Zones,
    // padded by this much on every side (see config.html).
    keepoutPadding: Math.max(0, toFiniteNumber(raw.keepoutPadding, 60)),

    seekDistance: toFiniteNumber(raw.seekDistance, 50),
    seekFeedrate: toFiniteNumber(raw.seekFeedrate, 500),
    checkLengthBeforeUnload: raw.checkLengthBeforeUnload === true,
    lengthCheckTolerance: Math.min(Math.max(toFiniteNumber(raw.lengthCheckTolerance, 0.1), 0.01), 5),
    toolSensor: raw.toolSensor ?? 'Probe/TLS',

    probeLoadGcode: raw.probeLoadGcode ?? '',
    probeUnloadGcode: raw.probeUnloadGcode ?? '',

    preToolChangeGcode: raw.preToolChangeGcode ?? '',
    postToolChangeGcode: raw.postToolChangeGcode ?? '',
    abortEventGcode: raw.abortEventGcode ?? '',
    preTlsGcode: raw.preTlsGcode ?? migrateLegacyTlsAux(raw.tlsAuxOutput, 'on'),
    postTlsGcode: raw.postTlsGcode ?? migrateLegacyTlsAux(raw.tlsAuxOutput, 'off')
  };
};

// === Tool Offset Lookup (pure, from pre-fetched array) ===

// A T number is the Tool ID, as the app's tool list numbers it (the slot
// with Slot numbering). Never the slot as a fallback: with Tool ID numbering
// that is another tool, and its offsets would be used. Offsets belong to the
// tool, never the slot.
function findTool(toolNumber, tools) {
  return tools.find((t) => t.toolId === toolNumber);
}

// The sequence builders think in physical positions: 1..pockets is a pocket,
// 99 the probe, anything above the magazine a hand-loaded tool. toPhysical()
// maps a Tool ID onto that: the pocket the library puts it in, else a
// hand-tool number (MANUAL_BASE + id, always past every pocket). idOf() maps
// back so M61 and the messages carry the Tool ID.
const MANUAL_BASE = 1000;
let _physToId = new Map();
function idOf(n) {
  return _physToId.has(n) ? _physToId.get(n) : n;
}
function toPhysical(id, settings, tools) {
  if (!id || id <= 0) return 0;
  if (id === PROBE_TOOL_NUMBER) return id;
  const list = Array.isArray(tools) ? tools : [];
  const tool = list.find((t) => t.toolId === id);
  let phys;
  if (tool) {
    const pocket = Number.isInteger(tool.toolNumber) ? tool.toolNumber : 0;
    phys = pocket >= 1 && pocket <= settings.pockets ? pocket : MANUAL_BASE + id;
  } else {
    // Not in the library. Keep the old meaning (T = pocket) only while that
    // pocket isn't holding some other identified tool; an empty library
    // therefore behaves exactly as before.
    const occupant = list.find((t) => t.toolNumber === id);
    phys = id <= settings.pockets && (!occupant || occupant.toolId == null) ? id : MANUAL_BASE + id;
  }
  _physToId.set(phys, id);
  return phys;
}

function getToolOffsets(toolNumber, tools) {
  if (!toolNumber || toolNumber <= 0 || !Array.isArray(tools)) {
    return { x: 0, y: 0, z: 0 };
  }
  const tool = findTool(toolNumber, tools);
  if (tool && tool.offsets) {
    return { x: tool.offsets.x || 0, y: tool.offsets.y || 0, z: tool.offsets.tlsZ || 0 };
  }
  return { x: 0, y: 0, z: 0 };
}

// === G-code Generation Helpers ===

function getSensorCheckCondition(toolSensor, checkValue, oNumber) {
  const auxMatch = toolSensor.match(/Aux P(\d+)/i);

  if (auxMatch) {
    const portNumber = auxMatch[1];
    if (checkValue === 0) {
      return `M66 P${portNumber} L3 Q0.2\n o${oNumber} IF [#5399 EQ -1]`;
    } else {
      return `M66 P${portNumber} L3 Q0.2\n o${oNumber} IF [#5399 NE -1]`;
    }
  } else if (toolSensor === 'Probe/TLS') {
    if (checkValue === 0) {
      return `o${oNumber} IF [#<_probe_state> EQ 0 AND #<_toolsetter_state> EQ 0]`;
    } else {
      return `o${oNumber} IF [#<_probe_state> EQ 1 OR #<_toolsetter_state> EQ 1]`;
    }
  } else {
    return `o${oNumber} IF [#<${toolSensor}> EQ ${checkValue}]`;
  }
}

function getSensorCheckClose(oNumber) {
  return `o${oNumber} ENDIF`;
}

// === Keepout ===
//
// Pro shows each magazine as an ATC Zone: jogs stop at its edge and other
// moves go around it. The tool change and $slotN have to go in, so their G53
// moves carry the `$keepout_off` prefix, one line at a time, so an aborted
// change can't leave the check off. It only lifts ATC zones; the user's own
// zones are still enforced. Community has no keepout, so no prefix there.
let _coreEdition = 'unknown';

// The move back to where the change started is the operator's position,
// not one this plugin can vouch for: it keeps its keepout check.
const CORE_CHECKED_MARKER = '(ncs-checked)';
const G53_PATTERN = /(^|[^A-Z])G0*53(?:[^0-9]|$)/i;

function formatGCode(gcode) {
  const lines = gcode.split('\n')
    .map(line => line.trim())
    .filter(line => line !== '');

  const formatted = [];
  let indentLevel = 0;

  for (const line of lines) {
    const upperLine = line.toUpperCase();
    const isOCode = upperLine.startsWith('O');

    if (isOCode && (
      upperLine.includes('ENDIF') ||
      upperLine.includes('ENDWHILE') ||
      upperLine.includes('ENDREPEAT') ||
      upperLine.includes('ENDSUB') ||
      upperLine.includes('ELSE')
    )) {
      indentLevel = Math.max(0, indentLevel - 1);
    }

    const indent = '  '.repeat(indentLevel);
    const checked = line.includes(CORE_CHECKED_MARKER);
    const emitted = checked ? line.replace(CORE_CHECKED_MARKER, '').trimEnd() : line;
    const bypass = _coreEdition === 'pro' && !checked && G53_PATTERN.test(emitted);
    formatted.push(indent + (bypass ? `$keepout_off ${emitted}` : emitted));

    if (isOCode && (
      upperLine.includes(' IF ') ||
      upperLine.includes(' WHILE ') ||
      upperLine.includes(' DO ') ||
      upperLine.includes('REPEAT') ||
      upperLine.includes(' SUB')
    )) {
      indentLevel++;
    }

    if (isOCode && upperLine.includes('ELSE') && !upperLine.includes('ELSEIF')) {
      indentLevel++;
    }
  }

  return formatted;
}

// === Routine Generators ===

// === Keeping a Z0 that was set before any Tool Length Reference ===
//
// The offset applied here is absolute: G43.1 Z<machine Z where the tool
// touched the setter>, so work Z = machine Z - G5x Z - TLO. A Z0 set AFTER a
// reference exists is right for every tool. A Z0 set BEFORE one (TLO still 0)
// goes wrong the moment the first TLS applies an offset: everything shifts by
// the whole touch height and the next cut plunges — the "zero first, TLS
// later" habit gSender users bring with them.
//
// The host reports it (machineState.zeroSetWithoutTlr / zeroTool). While the
// tool that set that Z0 is still in the spindle we keep it by paying the first
// applied offset back into the work offset, so G5x Z + TLO does not change:
//   'keepSelf'  measure this tool, apply its offset, shift G5x Z by it.
//   'reference' measure the tool that set Z0, only remember its touch height.
//   'keepRef'   measure the new tool, apply its offset, shift G5x Z by the
//               remembered height of the tool that set Z0.
// The work offset is written after the offset is active and announced, so the
// host never mistakes it for a fresh unreferenced Z0.
function zeroKeepPlan(context, currentTool) {
  const ms = (context && context.machineState) || {};
  const pending = ms.zeroSetWithoutTlr === true && ms.toolLengthSet !== true;
  const zeroTool = typeof ms.zeroTool === 'number' ? ms.zeroTool : 0;
  return { keep: pending && zeroTool === currentTool, swapped: pending && zeroTool !== currentTool };
}

function createToolLengthSetRoutine(settings, toolOffsets = { x: 0, y: 0, z: 0 }, options = {}) {
  const mode = options.mode || 'normal';
  const applyOffset = mode === 'reference'
    ? `(Remember the touch height of the tool that set Z0)
    #<_nc_ref_tlo> = #<_nc_last_tlo>`
    : `G43.1 Z[#<_nc_last_tlo>]
    (Notify ncSender that toolLengthSet is now set)
    $#=_tool_offset${mode === 'keepSelf' ? `
    (Keep the Z0 that was set before this reference)
    G10 L2 P[#5220] Z[#<_cur_wcs_z_ofs> - #<_nc_last_tlo>]` : ''}${mode === 'keepRef' ? `
    (Keep the Z0 that was set with the previous tool)
    G10 L2 P[#5220] Z[#<_cur_wcs_z_ofs> - #<_nc_ref_tlo>]` : ''}`;

  const gcode = `
    ${tlsProbe(settings, toolOffsets)}
    #<_nc_last_tlo> = [#5063 + #<_cur_wcs_z_ofs>]
    ${applyOffset}
  `.trim();
  return gcode.split('\n');
}

// The probe moves of a TLS, up to the point where the touch height is known:
// machine Z of the touch = #5063 + #<_cur_wcs_z_ofs>, measured with no offset.
function tlsProbe(settings, toolOffsets = { x: 0, y: 0, z: 0 }) {
  const tlsX = settings.toolSetter.x + (toolOffsets.x || 0);
  const tlsY = settings.toolSetter.y + (toolOffsets.y || 0);
  const tlsZ = toolOffsets.z || 0;

  // User-authored g-code fired around the probe cycle — Pre TLS runs once
  // the spindle is parked over the toolsetter at the probe-start height,
  // Post TLS right after the probe retracts and before the TLO is applied.
  // Replaces the old single-aux dropdown: anything that dropdown could do
  // (M64/M65, M7/M8/M9) is just a line in these blocks now.
  const preTls = indentBlock(settings.preTlsGcode);
  const postTls = indentBlock(settings.postTlsGcode);

  // Safety descent from safe Z down to the probe-start altitude
  // (zProbeStart + the tool library's per-tool Z bias). Instead of
  // rapiding blind with G0, use G38.3 as a "probe toward" — same fast
  // motion (grblHAL clamps F99999 to the machine Z max rate $112) but
  // if the tool contacts the toolsetter early (mis-configured
  // zProbeStart, tool longer than expected, etc.) the machine HALTS
  // at contact instead of crashing. The follow-up G38.2 seek will
  // then error with "probe already triggered", surfacing the problem
  // to the operator. When the target is above safe Z (positive tlsZ),
  // just do a normal G0 raise — nothing to crash into going up.
  const approachDelta = (settings.zProbeStart + tlsZ) - settings.zSafe;
  const approach = approachDelta < 0
    ? `G38.3 G91 Z${approachDelta.toFixed(3)} F99999\n    G90`
    : approachDelta > 0
      ? `G91 G0 Z${approachDelta.toFixed(3)}\n    G90`
      : '';
  return `G53 G0 Z${settings.zSafe}
    G53 G0 X${tlsX} Y${tlsY}
    ${approach}
    ${preTls}
    G43.1 Z0
    G38.2 G91 Z-${settings.seekDistance} F${settings.seekFeedrate}
    G4 P0.2
    G38.4 G91 Z5 F75
    G91 G0 Z5
    G90
    ${postTls}
    #<_ofs_idx> = [#5220 * 20 + 5203]
    #<_cur_wcs_z_ofs> = #[#<_ofs_idx>]`;
}

// === Checking the tool's length before it goes back ===
//
// The outgoing tool is measured again and compared with the offset in use
// (#5403, the active G43.1 Z, set by the TLS when the tool was loaded). A
// different touch height means the bit slipped in the collet, or Z lost steps
// on an open loop machine, and what that tool cut is likely off. The change
// stops at an M0 with the tool still in the spindle and the part untouched;
// the terminal shows by how much. Continue unloads and carries on, Abort stops.
//
// No offset in use (#5403 is 0) means nothing to compare with, so it is
// skipped. The offset is put back after the probe, so an Abort leaves the
// machine as it was.
function createLengthCheckRoutine(settings, toolOffsets, toolId) {
  const tol = settings.lengthCheckTolerance;
  // Every check prints one line, so the terminal's scrollback keeps the
  // expected and measured touch heights (machine Z, mm) and the difference.
  return `
    (Check the length of T${toolId} before it goes back)
    #<_nc_lc_ref> = #5403
    o320 IF [#<_nc_lc_ref> NE 0]
      ${tlsProbe(settings, toolOffsets)}
      #<_nc_lc_got> = [#5063 + #<_cur_wcs_z_ofs>]
      #<_nc_lc_dif> = [#<_nc_lc_got> - #<_nc_lc_ref>]
      G43.1 Z[#<_nc_lc_ref>]
      G53 G0 Z${settings.zSafe}
      (PRINT, T${toolId} expected #<_nc_lc_ref> measured #<_nc_lc_got>)
      (PRINT, T${toolId} difference #<_nc_lc_dif> mm, tolerance ${tol})
      o321 IF [ABS[#<_nc_lc_dif>] GT ${tol}]
        (PRINT, T${toolId} length check: over tolerance)
        G4 P0
        (MSG, PLUGIN_RAPIDCHANGEATC:LENGTH_CHANGED_${toolId})
        M0
      o321 ENDIF
    o320 ELSE
      (PRINT, T${toolId} length check skipped: no tool offset in use)
    o320 ENDIF
  `.trim();
}

// A user's Pre/Post Tool Change g-code deliberately runs in the PROGRAM's
// units, not the plugin's: it is spliced outside the G21 wrapper that makes
// the plugin's own (millimetre) config correct. That stays -- someone running
// an inch post is thinking in inches, and the snippet reads as part of their
// program.
//
// What must not survive is a modal word set inside the snippet. Write G21 in
// Post Tool Change "to be safe" on an inch program and every remaining line
// of the job silently becomes millimetres; write G91 and the rest goes
// incremental. Either corrupts the whole run with no error and no clue at the
// machine -- the same shape as the dropped-line bug that cost a customer a
// job, arriving by a different door.
//
// So the snippet is bracketed: capture units and distance mode before it, put
// them back after. grblHAL exposes both read-only (_metric, _absolute).
// Feed is deliberately NOT restored: #<_feed> is 0 until the program sets
// one, and emitting F0 is worse than the leak it would prevent. Most posts
// re-state F on the next cutting move.
function modalSafe(snippet, tag) {
  const body = String(snippet || '').trim();
  if (!body) return '';
  return `#<${tag}_units> = [20 + #<_metric>]
    #<${tag}_dist> = [91 - #<_absolute>]
    ${body}
    G[#<${tag}_units>]
    G[#<${tag}_dist>]`;
}

function createToolLengthSetProgram(settings, toolOffsets = { x: 0, y: 0, z: 0 }, options = {}) {
  const tlsRoutine = createToolLengthSetRoutine(settings, toolOffsets, options).join('\n');

  const preToolChangeCmd = settings.preToolChangeGcode?.trim() || '';
  const postToolChangeCmd = settings.postToolChangeGcode?.trim() || '';

  const gcode = `
    (Start of Tool Length Setter)
    ${modalSafe(preToolChangeCmd, 'pre')}
    #<return_units> = [20 + #<_metric>]
    G21
    ${tlsRoutine}
    G53 G0 Z${settings.zSafe}
    G4 P0
    G[#<return_units>]
    ${modalSafe(postToolChangeCmd, 'post')}
    (End of Tool Length Setter)
  `.trim();

  return formatGCode(gcode);
}

// === Slot Position Calculation ===

function calculateSlotPosition(settings, slotNum) {
  const found = magazineForSlot(settings, slotNum);
  if (!found) {
    // Slot 0 (no tool) and anything past the last magazine: the first
    // magazine's origin, as before. Callers that can act on an out-of-range
    // slot check the range themselves first.
    return { x: settings.pocket1.x, y: settings.pocket1.y };
  }

  const mag = found.magazine;
  const direction = mag.direction === 'Negative' ? -1 : 1;
  const offset = (found.slotInMagazine - 1) * mag.slotDistance * direction;
  if (mag.orientation === 'Y') {
    return { x: mag.slot1.x, y: mag.slot1.y + offset };
  } else {
    return { x: mag.slot1.x + offset, y: mag.slot1.y };
  }
}

// === Tool Change Sub-Routines ===

function createManualToolFallback(settings, messageCode) {
  // G4 P0 forces a planner sync, so the operator dialog only appears once the
  // retract and park moves have actually finished — not while the machine is
  // still travelling. Keeping the message adjacent to M0 means it cannot be
  // dismissed before the controller has reached the hold.
  return `
    G53 G0 Z${settings.zSafe}
    G53 G0 X${settings.manualTool.x} Y${settings.manualTool.y}
    G4 P0
    (MSG, ${messageCode})
    M0
  `.trim();
}

function createToolUnload(settings) {
  const zone1 = settings.zone1;
  const g65p6Before = settings.spindleAtSpeed ? '' : 'G65P6';
  const g65p6After = settings.spindleAtSpeed ? '' : 'G65P6';
  return `
    G53 G0 Z${settings.zEngagement + settings.zSpinOff}
    ${g65p6Before}
    M4 S${settings.unloadRpm}
    ${Array.from({ length: settings.unloadPlunges }, () =>
      `G53 G1 Z${settings.zEngagement} F${settings.engageFeedrate}\n    G53 G1 Z${settings.zEngagement + settings.zRetreat} F${settings.engageFeedrate}`
    ).join('\n    ')}
    ${g65p6After}
    M5
    G53 G0 Z${zone1}
    G4 P0.2
  `.trim();
}

function createToolLoad(settings, tool) {
  const g65p6Before = settings.spindleAtSpeed ? '' : 'G65P6';
  const g65p6After = settings.spindleAtSpeed ? '' : 'G65P6';

  const loadSequence = `
    G53 G0 Z${settings.zEngagement + settings.zSpinOff}
    ${g65p6Before}
    M3 S${settings.loadRpm}
    ${Array.from({ length: settings.loadPlunges }, () =>
      `G53 G1 Z${settings.zEngagement} F${settings.engageFeedrate}\n    G53 G1 Z${settings.zEngagement + settings.zRetreat} F${settings.engageFeedrate}`
    ).join('\n    ')}
    ${g65p6After}
    M5
    G53 G0 Z${settings.zone1}
    G4 P0.2
  `.trim();

  if (settings.model === 'Basic') {
    return `
      ${loadSequence}
      M61 Q${idOf(tool)}
    `.trim();
  }

  const manualFallback = createManualToolFallback(settings, `PLUGIN_RAPIDCHANGEATC:FAILED_LOAD_TOOL_${idOf(tool)}`);
  const sensorCheckNotTriggered = getSensorCheckCondition(settings.toolSensor, 0, 300);
  const sensorCheckTriggered = getSensorCheckCondition(settings.toolSensor, 1, 301);
  const sensorCheckClose300 = getSensorCheckClose(300);
  const sensorCheckClose301 = getSensorCheckClose(301);

  return `
    ${loadSequence}
    ${sensorCheckNotTriggered}
      ${manualFallback}
    o300 ELSE
      G53 G0 Z${settings.zone2}
      G4 P0.2
      ${sensorCheckTriggered}
        ${manualFallback}
      ${sensorCheckClose301}
    ${sensorCheckClose300}
    M61 Q${idOf(tool)}
  `.trim();
}

function buildUnloadTool(settings, currentTool, sourcePos) {
  if (currentTool === 0) {
    return '';
  }

  if (currentTool === PROBE_TOOL_NUMBER) {
    const probeUnloadGcode = settings.probeUnloadGcode?.trim() || '';
    if (probeUnloadGcode) {
      return `
        (Unload Probe Tool T${PROBE_TOOL_NUMBER})
        G53 G0 Z${settings.zSafe}
        ${probeUnloadGcode}
        M61 Q0
      `.trim();
    } else {
      return `
        G53 G0 Z${settings.zSafe}
        ${createManualToolFallback(settings, `PLUGIN_RAPIDCHANGEATC:MANUAL_UNLOAD_PROBE_${PROBE_TOOL_NUMBER}`)}
        M61 Q0
      `.trim();
    }
  }

  if (currentTool > settings.pockets) {
    return `
      G53 G0 Z${settings.zSafe}
      ${createManualToolFallback(settings, `PLUGIN_RAPIDCHANGEATC:MANUAL_UNLOAD_TOOL_${idOf(currentTool)}`)}
      M61 Q0
    `.trim();
  } else if (settings.model === 'Basic') {
    return `
      G53 G0 Z${settings.zSafe}
      G53 G0 X${sourcePos.x} Y${sourcePos.y}
      ${createToolUnload(settings)}
      M61 Q0
    `.trim();
  } else {
    const sensorCheckTriggered100 = getSensorCheckCondition(settings.toolSensor, 1, 100);
    const sensorCheckTriggered101 = getSensorCheckCondition(settings.toolSensor, 1, 101);
    const sensorCheckClose100 = getSensorCheckClose(100);
    const sensorCheckClose101 = getSensorCheckClose(101);

    return `
      G53 G0 Z${settings.zSafe}
      G53 G0 X${sourcePos.x} Y${sourcePos.y}
      ${createToolUnload(settings)}
      ${sensorCheckTriggered100}
        ${createToolUnload(settings)}
        ${sensorCheckTriggered101}
          ${createManualToolFallback(settings, `PLUGIN_RAPIDCHANGEATC:FAILED_UNLOAD_TOOL_${idOf(currentTool)}`)}
        ${sensorCheckClose101}
      ${sensorCheckClose100}
      M61 Q0
    `.trim();
  }
}

function buildLoadTool(settings, toolNumber, targetPos, tlsRoutine) {
  if (toolNumber === 0) {
    return '';
  }

  if (toolNumber === PROBE_TOOL_NUMBER) {
    const probeLoadGcode = settings.probeLoadGcode?.trim() || '';
    if (probeLoadGcode) {
      return `
        (Load Probe Tool T${PROBE_TOOL_NUMBER})
        G53 G0 Z${settings.zSafe}
        M61 Q${PROBE_TOOL_NUMBER}
        ${probeLoadGcode}
        ${tlsRoutine}
      `.trim();
    } else {
      return `
        G53 G0 Z${settings.zSafe}
        ${createManualToolFallback(settings, `PLUGIN_RAPIDCHANGEATC:MANUAL_LOAD_PROBE_${PROBE_TOOL_NUMBER}`)}
        M61 Q${PROBE_TOOL_NUMBER}
        ${tlsRoutine}
      `.trim();
    }
  }

  if (toolNumber <= settings.pockets) {
    return `
      G53 G0 Z${settings.zSafe}
      G53 G0 X${targetPos.x} Y${targetPos.y}
      ${createToolLoad(settings, toolNumber)}
      ${tlsRoutine}
    `.trim();
  } else {
    return `
      G53 G0 Z${settings.zSafe}
      ${createManualToolFallback(settings, `PLUGIN_RAPIDCHANGEATC:MANUAL_LOAD_TOOL_${idOf(toolNumber)}`)}
      M61 Q${idOf(toolNumber)}
      ${tlsRoutine}
    `.trim();
  }
}

// The operator's spindle override (Ov: in the status report) must not scale
// the load/unload RPM: those speeds were tuned at 100% and a 50% override
// would leave the collet nut under-torqued. M51 P0 makes grblHAL apply
// programmed RPM regardless of the override, without touching the stored
// percentage -- so the job resumes at exactly the override the operator set.
// #<_speed_override> is the pre-existing enable state (a program may have
// disabled overrides itself), so restore what was there, not a hard-coded on.
// options.keepZero / currentOffsets — see zeroKeepPlan.
// options.returnTo — machine XY to go back to at safe Z once the change is
// done, so the job's spindle start happens where it left off rather than
// above the tool setter.
function buildToolChangeProgram(settings, currentTool, toolNumber, toolOffsets = { x: 0, y: 0 }, options = {}) {
  // Override control (M51) is grblHAL-only: FluidNC rejects the line, and a
  // rejected line stops the tool change. The app reports what the controller
  // supports; an older app doesn't, so assume grblHAL.
  const ovr = options.overrideControl !== false;
  const sourcePos = calculateSlotPosition(settings, currentTool);
  const targetPos = calculateSlotPosition(settings, toolNumber);
  const keepZero = !!options.keepZero;
  const keepViaReference = keepZero && toolNumber !== 0;
  const tlsRoutine = createToolLengthSetRoutine(settings, toolOffsets,
    { mode: keepViaReference ? 'keepRef' : 'normal' }).join('\n');
  const zeroKeepSection = keepZero
    ? `(Measure T${idOf(currentTool)} first: it set Z0 before a tool length reference existed)
    (MSG, ZERO_KEEP_START T${idOf(currentTool)})
    ${createToolLengthSetRoutine(settings, options.currentOffsets || { x: 0, y: 0, z: 0 },
      { mode: keepViaReference ? 'reference' : 'keepSelf' }).join('\n')}
    G53 G0 Z${settings.zSafe}
    (MSG, ZERO_KEEP_END)`
    : '';
  const returnTo = options.returnTo;
  const returnSection = returnTo && isFinite(returnTo.x) && isFinite(returnTo.y)
    ? `G53 G0 X${returnTo.x} Y${returnTo.y} ${CORE_CHECKED_MARKER}`
    : '';

  const atcStartDelaySection = settings.atcStartDelay > 0 ? `G4 P${settings.atcStartDelay}` : '';

  // Off with a pending Z0: that step has just measured the tool and applied
  // the offset, so there is nothing older to compare with. The probe is not
  // a cutting tool. grblHAL and FluidNC both read the active offset as
  // #5403 and run PRINT.
  const lengthCheckSection = settings.checkLengthBeforeUnload
    && !keepZero
    && currentTool !== 0 && currentTool !== PROBE_TOOL_NUMBER
    ? createLengthCheckRoutine(settings, options.currentOffsets || { x: 0, y: 0, z: 0 }, idOf(currentTool))
    : '';

  // The outgoing and incoming tools can live in different magazines, each with
  // its own engagement height, zones and model — so each half of the change is
  // built against the magazine that owns its slot.
  const unloadSection = buildUnloadTool(settingsForSlot(settings, currentTool), currentTool, sourcePos);
  const loadSection = buildLoadTool(settingsForSlot(settings, toolNumber), toolNumber, targetPos, tlsRoutine);

  const preToolChangeCmd = settings.preToolChangeGcode?.trim() || '';
  const postToolChangeCmd = settings.postToolChangeGcode?.trim() || '';

  // Post Tool Change runs once the new tool is in, at safe Z, BEFORE the move
  // back to where the change started. It used to run after that move: a
  // routine that picks up a dust shoe drove back to the work first, went off
  // to the dust shoe, and the job then moved back again. The event runs in the
  // program's units (modalSafe), then millimetres and safe Z again for the
  // return. With no return move (older host) it stays at the very end.
  const postBeforeReturn = postToolChangeCmd && returnSection
    ? `G4 P0
    G[#<return_units>]
    ${modalSafe(postToolChangeCmd, 'post')}
    G21
    G53 G0 Z${settings.zSafe}`
    : '';

  const gcode = `
    (Start of RapidChangeATC Plugin Sequence)
    ${modalSafe(preToolChangeCmd, 'pre')}
    #<return_units> = [20 + #<_metric>]
    ${ovr ? '#<return_spov> = #<_speed_override>' : ''}
    G21
    ${ovr ? 'M51 P0' : ''}
    M5
    ${atcStartDelaySection}
    ${zeroKeepSection}
    ${lengthCheckSection}
    ${unloadSection}
    ${loadSection}
    G53 G0 Z${settings.zSafe}
    ${postBeforeReturn}
    ${returnSection}
    G4 P0
    ${ovr ? 'M51 P[#<return_spov>]' : ''}
    G[#<return_units>]
    ${postBeforeReturn ? '' : modalSafe(postToolChangeCmd, 'post')}
    (End of RapidChangeATC Plugin Sequence)
  `.trim();

  return formatGCode(gcode);
}

// === Command Handlers (synchronous, no host dependency) ===

function handleTLSCommand(commands, context, settings) {
  const tlsIndex = commands.findIndex(cmd =>
    cmd.isOriginal && cmd.command.trim().toUpperCase() === '$TLS'
  );

  if (tlsIndex === -1) {
    return;
  }

  const currentTool = context.machineState?.tool ?? 0;
  const toolOffsets = getToolOffsets(currentTool, context.tools);

  const tlsCommand = commands[tlsIndex];
  const toolLengthSetProgram = createToolLengthSetProgram(settings, toolOffsets,
    { mode: zeroKeepPlan(context, currentTool).keep ? 'keepSelf' : 'normal' });
  const showMacroCommand = settings.showMacroCommand ?? false;

  const expandedCommands = toolLengthSetProgram.map((line, index) => {
    if (index === 0) {
      return {
        command: line,
        displayCommand: showMacroCommand ? null : tlsCommand.command.trim(),
        isOriginal: false
      };
    } else {
      return {
        command: line,
        displayCommand: null,
        isOriginal: false,
        meta: showMacroCommand ? {} : { silent: true }
      };
    }
  });

  commands.splice(tlsIndex, 1, ...expandedCommands);
}


// Manual `$slotN` navigation — parks the spindle over any configured slot,
// not just the first. The XY comes from the same linear-array math the tool
// change uses, so a slot the operator jogs to here is the exact spot M6
// would drive to.
function handleSlotCommand(commands, settings) {
  const slotIndex = commands.findIndex(cmd =>
    cmd.isOriginal && parseSlotCommand(cmd.command) !== null
  );

  if (slotIndex === -1) {
    return;
  }

  const slotCommand = commands[slotIndex];
  const slotNum = parseSlotCommand(slotCommand.command);

  // Silently leave out-of-range references alone so a typo can't send the
  // spindle to a slot that doesn't exist — the command falls through to the
  // controller, which reports it as an unknown command.
  if (slotNum === null || slotNum < 1 || slotNum > settings.pockets) {
    return;
  }

  const target = calculateSlotPosition(settings, slotNum);
  const gcode = `
    G53 G21 G90 G0 Z${settings.zSafe}
    G53 G21 G90 G0 X${target.x} Y${target.y}
  `.trim();

  const slotProgram = formatGCode(gcode);
  const showMacroCommand = settings.showMacroCommand ?? false;

  const expandedCommands = slotProgram.map((line, index) => {
    if (index === 0) {
      return {
        command: line,
        displayCommand: showMacroCommand ? null : slotCommand.command.trim(),
        isOriginal: false
      };
    } else {
      return {
        command: line,
        displayCommand: null,
        isOriginal: false,
        meta: showMacroCommand ? {} : { silent: true }
      };
    }
  });

  commands.splice(slotIndex, 1, ...expandedCommands);
}

// Returns:
//   'proceed' — safe to run the ATC macro (either $31 is below the
//               load/unload RPMs or the operator explicitly accepted).
//   'stopped' — operator cancelled AND the host dispatched a hard
//               stop (feed hold + soft reset + job stop). The caller
//               should splice the M6 out silently — inserting an M0
//               here would land AFTER the reset and leave the machine
//               in Hold instead of Idle.
//   'pause'   — operator cancelled on an older host that can't hard
//               stop. Caller falls back to (MSG)+M0 so the job at
//               least halts on the M6 instead of running the macro.
function confirmSpindleRpmSafety(settings) {
  if (typeof pluginContext === 'undefined'
      || !pluginContext
      || typeof pluginContext.getFirmwareSetting !== 'function') {
    return 'proceed';
  }
  const minRpm = pluginContext.getFirmwareSetting('31');
  if (minRpm === null || minRpm === undefined || !isFinite(minRpm)) return 'proceed';
  const atcRpmFloor = Math.min(settings.loadRpm, settings.unloadRpm);
  if (minRpm <= atcRpmFloor) return 'proceed';

  if (typeof pluginContext.askGate !== 'function') return 'proceed';
  const choice = pluginContext.askGate({
    title: 'Spindle RPM clamp above ATC RPM',
    message:
      'Firmware $31 (minimum spindle RPM) is ' + minRpm + '. ' +
      'The RapidChange ATC engages the collet at ' + settings.loadRpm +
      ' RPM (load) and ' + settings.unloadRpm + ' RPM (unload).\n\n' +
      'grblHAL will silently bump those macro RPMs up to ' + minRpm +
      ', which can destroy the collet or the magazine.\n\n' +
      'Lower $31 to at most ' + atcRpmFloor + ' before running a tool change.',
    variant: 'error',
    buttons: [
      { value: 'proceed', label: 'Proceed at My Risk',   style: 'danger' },
      { value: 'cancel',  label: 'Cancel Tool Change',   style: 'secondary', isDefault: true }
    ]
  });
  if (choice === 'proceed') return 'proceed';
  if (typeof pluginContext.stopJob === 'function') {
    try { pluginContext.stopJob(); return 'stopped'; } catch (_) { /* fall through */ }
  }
  return 'pause';
}

function handleM6Command(commands, context, settings) {
  const m6Index = commands.findIndex(cmd => {
    if (!cmd.isOriginal) return false;
    const parsed = parseM6Command(cmd.command);
    return parsed?.matched && parsed.toolNumber !== null;
  });

  if (m6Index === -1) {
    return;
  }

  const m6Command = commands[m6Index];
  const parsed = parseM6Command(m6Command.command);

  if (!parsed?.matched || parsed.toolNumber === null) {
    return;
  }

  // Safety: $31 (minimum spindle RPM clamp) higher than either the load
  // or unload RPM means grblHAL will silently bump the ATC's low-RPM
  // engage moves up to $31 — that can destroy the collet or magazine.
  const safety = confirmSpindleRpmSafety(settings);
  if (safety === 'stopped') {
    // Host dispatched feed hold + soft reset — silently drop the M6;
    // any replacement (like an M0 pause) would arrive after the reset
    // and leave the machine in Hold instead of Idle.
    commands.splice(m6Index, 1);
    return;
  }
  if (safety === 'pause') {
    const abortBlock = [
      { command: '(MSG, PLUGIN_RAPIDCHANGEATC:ABORTED_$31_ABOVE_LOAD_RPM)', isOriginal: false, displayCommand: m6Command.command.trim() },
      { command: 'M0', isOriginal: false, displayCommand: null, meta: { silent: true } }
    ];
    commands.splice(m6Index, 1, ...abortBlock);
    return;
  }

  const toolNumber = parsed.toolNumber;
  const currentTool = context.machineState?.tool ?? 0;
  const toolOffsets = getToolOffsets(toolNumber, context.tools);
  _physToId = new Map();
  const physTarget = toPhysical(toolNumber, settings, context.tools);
  const physCurrent = toPhysical(currentTool, settings, context.tools);

  const mpos = context.machineState?.mpos;
  const toolChangeProgram = buildToolChangeProgram(settings, physCurrent, physTarget, toolOffsets, {
    keepZero: zeroKeepPlan(context, currentTool).keep,
    currentOffsets: getToolOffsets(currentTool, context.tools),
    overrideControl: context.controller?.overrideControl,
    returnTo: mpos && typeof mpos.x === 'number' && typeof mpos.y === 'number' ? { x: mpos.x, y: mpos.y } : null,
  });
  const showMacroCommand = settings.showMacroCommand ?? false;

  const expandedCommands = toolChangeProgram.map((line, index) => {
    if (index === 0) {
      return {
        command: line,
        displayCommand: showMacroCommand ? null : m6Command.command.trim(),
        isOriginal: false
      };
    } else {
      return {
        command: line,
        displayCommand: null,
        isOriginal: false,
        meta: showMacroCommand ? {} : { silent: true }
      };
    }
  });

  commands.splice(m6Index, 1, ...expandedCommands);
}

// === Main Entry Point ===

// === What follows from the settings ===
//
// ncSender calls onSettingsApplied whenever these settings come into effect:
// at startup, after an install or update, on enable, after Save, and when the
// controller connects. What is published from the settings is published here,
// so an update takes effect without anyone opening the settings page and
// pressing Save. (The page still does the same on Save, for an ncSender from
// before this hook.) Safe to repeat.

// One magazine's slots, padded by the Safety Margin (the same box the
// settings page publishes).
function magazineZone(mag, pad) {
  const dir = mag.direction === 'Positive' ? 1 : -1;
  const alongY = mag.orientation === 'Y';
  const par1 = alongY ? mag.slot1.y : mag.slot1.x;
  const perp = alongY ? mag.slot1.x : mag.slot1.y;
  const parN = par1 + (mag.slots - 1) * mag.slotDistance * dir;
  const parMin = Math.min(par1, parN) - pad;
  const parMax = Math.max(par1, parN) + pad;
  return alongY
    ? { minX: perp - pad, maxX: perp + pad, minY: parMin, maxY: parMax }
    : { minX: parMin, maxX: parMax, minY: perp - pad, maxY: perp + pad };
}

// Every magazine as an ATC Zone, cut off at the machine's travel. Null while
// the travel isn't known: the page has always clipped the zones, so unclipped
// ones would flip the saved zones at every start until the controller connects.
function keepoutZonesToPublish(settings, limits) {
  if (!limits) return null;
  const magazines = settings.magazines || [];
  const zones = [];
  magazines.forEach((mag, i) => {
    const box = magazineZone(mag, settings.keepoutPadding);
    const zone = {
      name: magazines.length > 1 ? `ATC Zone ${i + 1}` : 'ATC Zone',
      minX: Math.max(box.minX, limits.minX),
      minY: Math.max(box.minY, limits.minY),
      maxX: Math.min(box.maxX, limits.maxX),
      maxY: Math.min(box.maxY, limits.maxY),
    };
    const real = [zone.minX, zone.minY, zone.maxX, zone.maxY].every(Number.isFinite)
      && zone.maxX > zone.minX && zone.maxY > zone.minY;
    if (real) zones.push(zone);
  });
  return zones;
}

function onSettingsApplied(settings) {
  const host = typeof pluginContext !== 'undefined' ? pluginContext : null;
  // Pro only: Community has no keepout, so no setKeepoutZones.
  if (!host || !settings || typeof host.setKeepoutZones !== 'function') return;
  let limits = null;
  try { limits = typeof host.getMachineLimits === 'function' ? host.getMachineLimits() : null; } catch (_) { limits = null; }
  const zones = keepoutZonesToPublish(settings, limits);
  if (zones) host.setKeepoutZones(zones);
}

function onBeforeCommand(commands, context, settings) {
  _coreEdition = (context && typeof context.edition === 'string') ? context.edition : 'unknown';
  // Use core app's safe Z height setting, fallback to 0 (machine Z0)
  if (context && context.safeZHeight !== undefined) {
    settings.zSafe = context.safeZHeight;
  }

  handleTLSCommand(commands, context, settings);
  handleSlotCommand(commands, settings);
  handleM6Command(commands, context, settings);
  return commands;
}

export { onBeforeCommand, buildInitialConfig };
