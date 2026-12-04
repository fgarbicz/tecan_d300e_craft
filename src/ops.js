// Design operations (pure-ish: they mutate the protocol passed in; the UI snapshots for undo).
// Semantics from the user guide; see docs/spec_from_user_guide.md (§ numbers below).

import { wellKey, splitKey } from './tdd.js';
import { validRange } from './dispense.js';

// Plate-type strings confirmed in protocol files: Default48, Default96, Default384, Default1536.
export const PLATE_TYPES = {
  Default48: { rows: 6, cols: 8, label: '48-well' },
  Default96: { rows: 8, cols: 12, label: '96-well' },
  Default384: { rows: 16, cols: 24, label: '384-well' },
  Default1536: { rows: 32, cols: 48, label: '1536-well' },
};

export function newPlate(template = {}) {
  const type = template.plateType || 'Default384';
  const dims = PLATE_TYPES[type] || { rows: template.rows, cols: template.cols };
  return {
    plateType: type, rows: dims.rows, cols: dims.cols, name: template.name || '',
    assayVolume: template.assayVolume ?? 50000, dmsoLimit: template.dmsoLimit ?? 0.01,
    dontShake: template.dontShake ?? true, deionize: template.deionize ?? true, // new plates: DontShake=True, Deionize=True (T01)
    promptPlateLoad: template.promptPlateLoad ?? true, wells: new Map(), randomization: [],
  };
}

export function addFluid(protocol, fields) {
  const id = protocol.fluids.reduce((m, f) => Math.max(m, f.id), -1) + 1;
  const f = { id, name: fields.name || `Fluid ${id + 1}`, byVol: !!fields.byVol, concentration: fields.concentration ?? 10000,
    concentrationUnit: fields.concentrationUnit || 'mM', maxVolume: fields.maxVolume ?? 1000, maxVolumeUnit: fields.maxVolumeUnit || 'nL',
    classId: fields.classId ?? 0 };
  if (fields.color != null) f.color = fields.color;
  protocol.fluids.push(f);
  return f;
}

/** Diluted stocks made from a fluid ("Drug - 1:N": rootFluidId points at it). */
export function dilutedStocksOf(protocol, id) {
  return protocol.fluids.filter((f) => f.id !== id && f.rootFluidId === id);
}

/** Remove a fluid, its diluted stocks, and every well value that uses them.
 *  (was: the diluted stocks stayed behind with a RootFluidID pointing at a deleted fluid.) */
export function removeFluid(protocol, id) {
  const gone = new Set([id, ...dilutedStocksOf(protocol, id).map((f) => f.id)]);
  protocol.fluids = protocol.fluids.filter((f) => !gone.has(f.id));
  for (const p of protocol.plates) for (const [k, m] of p.wells) { for (const g of gone) m.delete(g); if (!m.size) p.wells.delete(k); }
}

/**
 * Change a fluid's fields. Its diluted stocks follow: concentration = root / dilution factor, same unit and
 * fluid class, and a name that still starts with the root's name.
 * (was: only the edited fluid changed, so "Drug - 1:30" kept the old concentration and every low dose dispensed
 * from it was off by the ratio of the old and new stock, with no warning.)
 */
export function updateFluid(protocol, fluid, fields) {
  const kids = dilutedStocksOf(protocol, fluid.id);
  if (kids.length && fields.byVol) throw new Error(`${fluid.name} has diluted stocks, so it cannot be dispensed by volume`);
  const oldName = fluid.name, oldConc = fluid.concentration, oldUnit = fluid.concentrationUnit, oldClass = fluid.classId;
  // the diluted stocks' new names must stay unique (the editor checks only the drug's own name)
  if (fields.name != null && fields.name !== oldName) {
    for (const k of kids) {
      if (!k.name.startsWith(`${oldName} - 1:`)) continue;
      const next = fields.name + k.name.slice(oldName.length);
      if (protocol.fluids.some((x) => x !== k && x !== fluid && x.name === next)) throw new Error(`A fluid named "${next}" already exists`);
    }
  }
  Object.assign(fluid, fields);
  // "Changed" with a relative tolerance: the editor shows 12 significant digits and sends that value back, so a
  // stock like 3333.3333333333335 would otherwise count as changed on every rename.
  const concChanged = fields.concentration != null
    && Math.abs(fields.concentration - oldConc) > 1e-9 * Math.max(Math.abs(fields.concentration), Math.abs(oldConc));
  if (concChanged) delete fluid._concText; // keep the file's own text for an unchanged concentration
  else if (fields.concentration != null) fluid.concentration = oldConc; // and the exact value
  // A diluted stock ("Drug - 1:N" with its drug still in the protocol) is defined by its drug and its factor: its
  // concentration, unit and class are not edited on their own. Change the drug's stock, or delete this stock and
  // let the wizard make another dilution. (An edited concentration would leave the name, the DilutionFactor
  // written to the .tdd and the bench plan's recipe disagreeing with the volumes; a factor recomputed from it
  // could be below 1 or not an integer, which D300e Control is not known to accept.)
  if (fluid.rootFluidId != null && fluid.rootFluidId !== fluid.id && protocol.fluids.some((x) => x.id === fluid.rootFluidId)
      && (concChanged || (fields.concentrationUnit != null && fields.concentrationUnit !== oldUnit) || (fields.classId != null && fields.classId !== oldClass) || fields.byVol)) {
    Object.assign(fluid, { concentration: oldConc, concentrationUnit: oldUnit, classId: oldClass, byVol: false, name: oldName });
    throw new Error(`${oldName} is a diluted stock: its concentration, unit and solvent follow its drug. Change the drug's stock, or delete this stock.`);
  }
  for (const k of kids) {
    // Only what really changed (the editor always sends every field, also for a rename).
    // Without a DilutionFactor the ratio is unknown: leave that stock as it is.
    if (concChanged && k.dilutionFactor > 0) { k.concentration = fluid.concentration / k.dilutionFactor; delete k._concText; }
    if (fields.concentrationUnit != null && fields.concentrationUnit !== oldUnit) k.concentrationUnit = fluid.concentrationUnit;
    if (fields.classId != null && fields.classId !== oldClass) k.classId = fluid.classId;
    if (fields.name != null && fields.name !== oldName && k.name.startsWith(`${oldName} - 1:`)) k.name = fluid.name + k.name.slice(oldName.length);
  }
  return fluid;
}

// ---------- well values ----------
export function setWell(plate, r, c, fluidId, value) {
  const k = wellKey(r, c);
  let m = plate.wells.get(k);
  if (!value) { if (m) { m.delete(fluidId); if (!m.size) plate.wells.delete(k); } return; }
  if (!m) { m = new Map(); plate.wells.set(k, m); }
  m.set(fluidId, value);
}

/** Wells in `cells` that already hold `fluidId` (guide §3.1: ask Replace/Cancel). */
export function conflicts(plate, cells, fluidId) {
  return cells.filter(([r, c]) => plate.wells.get(wellKey(r, c))?.has(fluidId));
}

export function setValue(plate, cells, fluidId, value) {
  for (const [r, c] of cells) setWell(plate, r, c, fluidId, value);
}

export function clearWells(plate, cells, fluidId = null) {
  for (const [r, c] of cells) {
    const k = wellKey(r, c);
    if (fluidId == null) plate.wells.delete(k);
    else setWell(plate, r, c, fluidId, 0);
  }
}

// ---------- titration levels (§3.4) ----------
/**
 * @param {object} o
 *  mode: 'highLow' | 'high' | 'low'
 *  high, low, levels
 *  distribution: 'log' | 'linear' | 'halfLog' | 'thirdLog' | 'quarterLog' | 'dilution'
 *  factor (for 'dilution', e.g. 2 for 1:2), increment (for 'linear' in high/low modes)
 * Returns levels ordered high -> low.
 */
export function titrationLevels(o) {
  const n = o.levels;
  if (!(n >= 1)) throw new Error('Number of levels must be at least 1');
  if (o.mode === 'highLow') {
    if (!(o.high > o.low)) throw new Error('Highest must be greater than lowest');
    if (n === 1) return [o.high];
    if (o.distribution === 'linear') return range(n).map((i) => o.high - ((o.high - o.low) * i) / (n - 1));
    if (!(o.low > 0)) throw new Error('Logarithmic titration needs a lowest value above 0');
    const ratio = Math.pow(o.high / o.low, 1 / (n - 1));
    return range(n).map((i) => (i === n - 1 ? o.low : o.high / Math.pow(ratio, i)));
  }
  const ratio = stepRatio(o);
  const start = o.mode === 'high' ? o.high : o.low;
  if (!(start > 0)) throw new Error('Start value must be above 0');
  let vals;
  if (o.distribution === 'linear') {
    const inc = o.increment;
    if (!(inc > 0)) throw new Error('Linear titration needs an increment above 0');
    vals = range(n).map((i) => (o.mode === 'high' ? start - inc * i : start + inc * i));
    if (vals.some((v) => v <= 0)) throw new Error('Linear titration reaches 0 or below; reduce the increment or the number of levels');
  } else {
    vals = range(n).map((i) => (o.mode === 'high' ? start / Math.pow(ratio, i) : start * Math.pow(ratio, i)));
  }
  return o.mode === 'high' ? vals : vals.reverse();
}

function stepRatio(o) {
  switch (o.distribution) {
    case 'halfLog': return Math.sqrt(10); // UNVERIFIED: 1/2 Log = 10^(1/2) per step
    case 'thirdLog': return Math.cbrt(10);
    case 'quarterLog': return Math.pow(10, 0.25);
    case 'log': return 10;
    case 'dilution': if (!(o.factor > 1)) throw new Error('Dilution factor must be greater than 1'); return o.factor;
    case 'linear': return null;
    default: throw new Error(`Unknown distribution ${o.distribution}`);
  }
}
const range = (n) => Array.from({ length: n }, (_, i) => i);

// ---------- targeted titration (§3.5) ----------
/**
 * Levels (high→low) for a Targeted Titration, logarithmic distribution. Confirmed with
 * fixtures/reference/t11-targeted.tdd (16 levels, 10 → 0.003 µM, target 0.5 µM, region 8, ±0.25 log):
 *  - target region: `region` levels geometric from target·10^range down to target·10^-range (both included);
 *  - remaining levels split between the tails in proportion to their log spans (rounded);
 *  - high tail: geometric from `high` towards the region top (exclusive); low tail: from below the region
 *    bottom down to `low` (inclusive).
 */
export function targetedLevels({ high, low, levels, target, region, range }) {
  const top = target * Math.pow(10, range), bottom = target * Math.pow(10, -range);
  if (!(high > top && bottom > low)) throw new Error('The target range must lie inside the highest and lowest concentrations');
  if (!(region >= 2 && region <= levels - 2)) throw new Error('Target region must leave at least one level for each end');
  const rest = levels - region;
  const spanHi = Math.log10(high / top), spanLo = Math.log10(bottom / low);
  let nHi = Math.round((rest * spanHi) / (spanHi + spanLo)); // UNVERIFIED: tie rounding
  nHi = Math.min(Math.max(nHi, 1), rest - 1);
  const nLo = rest - nHi;
  const out = [];
  const rh = Math.pow(high / top, 1 / nHi);
  for (let k = 0; k < nHi; k++) out.push(k === 0 ? high : high / Math.pow(rh, k));
  const rr = Math.pow(top / bottom, 1 / (region - 1));
  for (let k = 0; k < region; k++) out.push(k === region - 1 ? bottom : top / Math.pow(rr, k));
  const rl = Math.pow(bottom / low, 1 / nLo);
  for (let k = 1; k <= nLo; k++) out.push(k === nLo ? low : bottom / Math.pow(rl, k));
  return out;
}

// ---------- titration placement (§3.4 titration pattern) ----------
/**
 * The 8 "Titration pattern" choices of D300e Control: levels flow along rows or down columns, starting at a
 * corner that holds the HIGHEST level. Every row (or column) runs in the same direction (pattern icons show
 * parallel bars, no serpentine; multi-line selections are UNVERIFIED because ranges cannot be selected over
 * Remote Desktop). Replicates of a level occupy consecutive wells along the flow.
 * Confirmed with fixtures/reference/t04-titration.tdd: row-wise from top-left (row B, 3 replicates),
 * column-wise from top-left (column 4) and from bottom (column 6), 2 replicates.
 */
export const TITRATION_PATTERNS = {
  colsTL: { direction: 'cols', corner: 'TL', label: 'Down columns, highest top-left' },
  colsTR: { direction: 'cols', corner: 'TR', label: 'Down columns, highest top-right' },
  colsBL: { direction: 'cols', corner: 'BL', label: 'Up columns, highest bottom-left' },
  colsBR: { direction: 'cols', corner: 'BR', label: 'Up columns, highest bottom-right' },
  rowsTL: { direction: 'rows', corner: 'TL', label: 'Along rows, highest top-left' },
  rowsTR: { direction: 'rows', corner: 'TR', label: 'Along rows, highest top-right' },
  rowsBL: { direction: 'rows', corner: 'BL', label: 'Along rows, highest bottom-left' },
  rowsBR: { direction: 'rows', corner: 'BR', label: 'Along rows, highest bottom-right' },
};

export function orderCells(cells, direction = 'rows', corner = 'TL') {
  const rs = corner[0] === 'B' ? -1 : 1, cs = corner[1] === 'R' ? -1 : 1;
  const s = [...cells];
  return direction === 'rows'
    ? s.sort((a, b) => rs * (a[0] - b[0]) || cs * (a[1] - b[1]))
    : s.sort((a, b) => cs * (a[1] - b[1]) || rs * (a[0] - b[0]));
}

export function applyTitration(plate, cells, fluidId, levels, { replicates = 1, pattern = 'colsTL', direction, highFirst = true } = {}) {
  if (cells.length % replicates) throw new Error(`The number of selected wells (${cells.length}) must be a multiple of replicates (${replicates})`);
  const nLevels = cells.length / replicates;
  if (levels.length !== nLevels) throw new Error(`Selection gives ${nLevels} levels but ${levels.length} values were supplied`);
  const pat = TITRATION_PATTERNS[pattern] || { direction: direction || 'rows', corner: 'TL' };
  const ordered = orderCells(cells, direction || pat.direction, pat.corner);
  const lv = highFirst ? levels : [...levels].reverse();
  ordered.forEach(([r, c], i) => setWell(plate, r, c, fluidId, lv[Math.floor(i / replicates)]));
}

// ---------- fluid shift / extend (§3.6) ----------
const DILUTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 200, 300, 400, 500, 600, 700, 800, 900,
  1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000];

/**
 * Suggest a shift (one diluted fluid covers the range) or extension (stock + diluted), as D300e Control's
 * titration dialog does. CONFIRMED in D300e Control 4.0.1 (probe-29, 2026-11-16; 10 mM DMSO stock, 384-well):
 *   1 → 0.001 µM: "Use Shifted Fluid, 1:3 (33%)" · 10 → 0.0001: "Use Extended Fluid, 1:30" · 50 → 0.0005: extend
 *   1:6 (17%) · 40 → 0.001 and 49.6…55.5 → 0.001: extend 1:3 · 50 → 0.00001: extend 1:300 · 0.5 % limit, 30 →
 *   0.001: extend 1:3 · 100 µL, 60 → 0.0005: extend 1:3. All equal this rule: the smallest candidate
 *   ≥ stock minimum / lowest level; shift if the highest level is within the diluted fluid's maximum.
 *   (Candidates 4, 20, 40 and "impossible" come from the guide only; not offered in these runs.)
 * `existing`: dilution factors of this fluid already in the protocol. D300e reuses one that covers the whole
 * series instead of proposing a new factor (probe-29 row C: 1 → 0.001 with "Fluid 1 - 1:30" present → shift 1:30).
 * Whether it also reuses one for an extension is UNTESTED (not done here).
 */
export function suggestShift(fluid, plate, high, low, existing = []) {
  const { min, max } = validRange(fluid, plate);
  if (low >= min * (1 - 1e-9)) return null;
  const need = min / low;
  const reuse = [...existing].sort((a, b) => a - b).find((x) => x >= need * (1 - 1e-9) && high <= (max / x) * (1 + 1e-9));
  if (reuse) return { kind: 'shift', factor: reuse, existing: true };
  const d = DILUTIONS.find((x) => x >= need * (1 - 1e-9));
  if (!d) return { kind: 'impossible' };
  const dilutedMax = max / d;
  return high <= dilutedMax * (1 + 1e-9) ? { kind: 'shift', factor: d } : { kind: 'extend', factor: d };
}

/**
 * Fluid extension: which levels D300e Control dispenses from the extended (diluted) fluid. A level goes to the
 * extended fluid when it needs at most EXTEND_MAX_VOLUME nL of it (volume = level × assay volume / diluted stock);
 * higher levels stay on the original stock — NOT "the stock keeps every level it can reach".
 * probe-29 / 29b (saved by D300e Control after accepting the extension; 24 log levels each): the boundary lies
 * between 179.36 nL (on the extended fluid: 0.1196 µM of a 1:300) and 181.51 nL (still on the stock: 12.10 µM, 1:3)
 * at 50 µL / 1 %; it does not scale with the DMSO limit (0.5 %: 117 nL extended, 184 nL stock) nor with the well
 * volume (100 µL: 142 nL extended, 235 nL stock). 180 nL is the round value inside the bracket; whether exactly
 * 180.0 goes to the extended fluid is not known.
 * Returns the highest concentration (base units) that goes to the extended fluid.
 */
export const EXTEND_MAX_VOLUME = 180; // nL of the extended fluid; bracket 179.36–181.51
export function extendThreshold(dilutedStockConcentration, plate) {
  return (EXTEND_MAX_VOLUME * dilutedStockConcentration) / plate.assayVolume;
}

// Saved by D300e Control as <RootFluidID> and <DilutionFactor> right after <Name> (T01, fluid "Fluid 1 - 1:300").
export function dilutedFluid(protocol, fluid, factor) {
  const f = addFluid(protocol, { ...fluid, name: `${fluid.name} - 1:${factor}`, concentration: fluid.concentration / factor, color: undefined });
  f.rootFluidId = fluid.rootFluidId ?? fluid.id;
  f.dilutionFactor = (fluid.dilutionFactor ?? 1) * factor;
  return f;
}

// ---------- synergy (§4.1) ----------
/**
 * Build synergy plates.
 * spec: {
 *   type: 'ABC' | 'AxEach',
 *   fluids: [{ fluidId, levels: [high->low values], includeZero, order: 'highFirst'|'lowFirst' }],
 *            // ABC: fluids[0] down rows, fluids[1] across columns, fluids[2..] combinations
 *            // AxEach: fluids[0] primary (rows), each of fluids[1..] crossed separately (columns)
 *   plate: template plate fields (plateType, assayVolume, dmsoLimit),
 *   excludedRows: Set, excludedCols: Set,
 *   layout: 'single' | 'multiple' | 'multipleBreaks' | 'noEmpty', gridOrder: 'rows'|'cols'
 * }
 * Returns new plates (not yet added to the protocol).
 */
export function buildSynergy(spec) {
  const tmpl = newPlate(spec.plate);
  const rowsAvail = range(tmpl.rows).filter((r) => !spec.excludedRows?.has(r));
  const colsAvail = range(tmpl.cols).filter((c) => !spec.excludedCols?.has(c));
  const axis = (f) => {
    let v = [...f.levels];
    // Include "0": 0 is the LAST (lowest) of the requested levels, i.e. N levels = N-1 nonzero + 0.
    // Confirmed with fixtures/reference/t06-synergy.tdd: 6 levels 50→0.05 log = 50, 8.89, 1.58, 0.281, 0.05, 0.
    // Callers pass the nonzero levels (see synergyLevels()).
    if (f.includeZero) v.push(0);
    return f.order === 'lowFirst' ? v.reverse() : v;
  };
  const [A, ...rest] = spec.fluids;
  const grids = []; // each grid: {rowFluid, rowVals, colFluid, colVals, extras: [[id,val],...]}
  if (spec.type === 'AxEach') {
    for (const B of rest) grids.push({ rowFluid: A.fluidId, rowVals: axis(A), colFluid: B.fluidId, colVals: axis(B), extras: [] });
  } else {
    const B = rest[0];
    if (!B) throw new Error('Synergy needs at least two fluids');
    const others = rest.slice(1);
    // Combinations of fluids 3+, odometer order with the 3rd fluid varying fastest (INFERRED,
    // consistent with "plate breaks keep titration sequences together").
    const vals = others.map(axis);
    const total = vals.reduce((p, v) => p * v.length, 1);
    const idx = new Array(others.length).fill(0);
    const combos = [];
    for (let n = 0; n < total; n++) {
      combos.push(others.map((f, i) => [f.fluidId, vals[i][idx[i]]]));
      for (let i = 0; i < idx.length; i++) { idx[i]++; if (idx[i] < vals[i].length) break; idx[i] = 0; }
    }
    for (const extras of combos) grids.push({ rowFluid: A.fluidId, rowVals: axis(A), colFluid: B.fluidId, colVals: axis(B), extras });
  }
  // Slot size = the largest grid; every grid is placed with its OWN number of levels. In A x Each the partners
  // can have different numbers of levels. (was: the first pair's size for every grid, which dropped the extra
  // levels of a longer partner and left A-only wells for a shorter one, and still reported success.)
  // (without these an empty axis made the slot loop run until memory ran out, and A x Each with one fluid
  // returned no plates and no error)
  if (!grids.length) throw new Error('Synergy needs at least two fluids, each with at least one level');
  if (grids.some((g) => !g.rowVals.length || !g.colVals.length)) throw new Error('Synergy axis has no levels');
  const gh = Math.max(...grids.map((g) => g.rowVals.length)), gw = Math.max(...grids.map((g) => g.colVals.length));
  if (gh > rowsAvail.length || gw > colsAvail.length) throw new Error(`Synergy grid ${gh}×${gw} does not fit the ${rowsAvail.length}×${colsAvail.length} available wells`);

  const plates = [];
  // plates.cells[i] = every grid position of plate i, including the 0/0 wells that hold no value (setWell does not
  // store them). Normalization has to cover those: they are the vehicle controls.
  plates.cells = [];
  const fresh = () => { const p = newPlate({ name: 'Synergy', ...spec.plate }); plates.push(p); plates.cells.push([]); return p; }; // plate named "Synergy" (T06)
  const mark = (plate, r, c) => plates.cells[plates.indexOf(plate)].push([r, c]);
  const putGrid = (plate, g, cellAt) => {
    for (let i = 0; i < g.rowVals.length; i++) for (let j = 0; j < g.colVals.length; j++) {
      const [r, c] = cellAt(i, j);
      mark(plate, r, c);
      setWell(plate, r, c, g.rowFluid, g.rowVals[i]);
      setWell(plate, r, c, g.colFluid, g.colVals[j]);
      for (const [id, v] of g.extras) setWell(plate, r, c, id, v);
    }
  };

  if (spec.layout === 'noEmpty') {
    // Fill all available wells along columns from A1 (or rows), no gaps (§4.1 option 1).
    const slots = spec.gridOrder === 'rows'
      ? rowsAvail.flatMap((r) => colsAvail.map((c) => [r, c]))
      : colsAvail.flatMap((c) => rowsAvail.map((r) => [r, c]));
    let plate = fresh(), s = 0;
    for (const g of grids) for (let i = 0; i < g.rowVals.length; i++) for (let j = 0; j < g.colVals.length; j++) {
      if (s === slots.length) { plate = fresh(); s = 0; }
      const [r, c] = slots[s++];
      mark(plate, r, c);
      setWell(plate, r, c, g.rowFluid, g.rowVals[i]);
      setWell(plate, r, c, g.colFluid, g.colVals[j]);
      for (const [id, v] of g.extras) setWell(plate, r, c, id, v);
    }
    return plates;
  }

  // grid slots on a plate (packed in available rows/cols)
  const perCol = Math.floor(rowsAvail.length / gh), perRow = Math.floor(colsAvail.length / gw);
  const capacity = spec.layout === 'single' ? 1 : perCol * perRow;
  const slotOrigins = [];
  if (spec.gridOrder === 'cols') { for (let x = 0; x < perRow; x++) for (let y = 0; y < perCol; y++) slotOrigins.push([y, x]); }
  else { for (let y = 0; y < perCol; y++) for (let x = 0; x < perRow; x++) slotOrigins.push([y, x]); }

  let perPlate = capacity;
  if (spec.layout === 'multipleBreaks' && spec.type !== 'AxEach') {
    // INFERRED: largest prefix product of the levels of fluids 3, 4, ... that fits (§4.1, fits both guide examples)
    const counts = spec.fluids.slice(2).map((f) => axis(f).length);
    let prod = 1; perPlate = 1;
    for (const n of counts) { prod *= n; if (prod <= capacity) perPlate = prod; else break; }
  }
  let plate = null;
  grids.forEach((g, gi) => {
    const slot = gi % perPlate;
    if (slot === 0) plate = fresh();
    const [gy, gx] = slotOrigins[slot];
    putGrid(plate, g, (i, j) => [rowsAvail[gy * gh + i], colsAvail[gx * gw + j]]);
  });
  return plates;
}

/** Levels for one synergy axis as D300e Control computes them: with Include "0", the N requested
 *  levels are N-1 titrated values (high→low) plus 0. Returns the nonzero levels. */
export function synergyLevels({ levels, includeZero, ...titration }) {
  const n = includeZero ? levels - 1 : levels;
  if (n < 1) throw new Error('Synergy needs at least 2 levels when "0" is included');
  return titrationLevels({ ...titration, levels: n });
}

// ---------- Quick Plate (§4.2) ----------
/**
 * Build Quick Plate plates: the same titration for several fluids.
 * spec: { fluids: [id...], levels: [high→low], replicates, order: 'highFirst'|'lowFirst',
 *         layout: 'rows'|'cols', keepReplicatesTogether: bool,
 *         interleave: 'none' | 'level' (keep together) | 'singlicate' (not together) | 'well',
 *         start: 'continuous' | 'newLine',   // example-layout options 1 and 3 (confirmed, T08)
 *         plate: {...}, excludedRows: Set, excludedCols: Set }
 * Confirmed with fixtures/reference/t08-quickplate.tdd (1 fluid, by rows, replicates not together:
 * option 1 = series end to end along the row, option 3 = each series on a new row; plates named
 * "Quick Plate"). Interleave modes follow the guide text and its three worked examples (tests).
 */
export function buildQuickPlate(spec) {
  const F = spec.fluids, R = spec.replicates || 1;
  const L = spec.order === 'lowFirst' ? [...spec.levels].reverse() : spec.levels;
  const n = L.length;
  const items = []; // {f, l, unit} in placement order; a new unit may start a new line
  const push = (f, l, unit) => items.push({ f, l, unit });
  const inter = spec.interleave || 'none';
  if (!spec.keepReplicatesTogether) {
    if (inter === 'singlicate') { for (let r = 0; r < R; r++) for (const f of F) for (let l = 0; l < n; l++) push(f, l, `${r}:${f}`); }
    else if (inter === 'well') { for (let r = 0; r < R; r++) for (let l = 0; l < n; l++) for (const f of F) push(f, l, `${r}:${l}`); }
    else { for (const f of F) for (let r = 0; r < R; r++) for (let l = 0; l < n; l++) push(f, l, `${f}:${r}`); }
  } else {
    if (inter === 'level') { for (let l = 0; l < n; l++) for (const f of F) for (let r = 0; r < R; r++) push(f, l, `${l}`); }
    else if (inter === 'well') { for (let l = 0; l < n; l++) for (let r = 0; r < R; r++) for (const f of F) push(f, l, `${l}:${r}`); }
    else { for (const f of F) for (let l = 0; l < n; l++) for (let r = 0; r < R; r++) push(f, l, `${f}`); }
  }
  const tmpl = newPlate(spec.plate);
  const rows = range(tmpl.rows).filter((r) => !spec.excludedRows?.has(r));
  const cols = range(tmpl.cols).filter((c) => !spec.excludedCols?.has(c));
  const byRows = spec.layout !== 'cols';
  const lineLen = byRows ? cols.length : rows.length, nLines = byRows ? rows.length : cols.length;
  if (!lineLen || !nLines) throw new Error('No wells available on the plate');
  const plates = [];
  let plate = null, line = 0, pos = 0, lastUnit = null;
  const fresh = () => { plate = newPlate({ name: 'Quick Plate', ...spec.plate }); plates.push(plate); line = 0; pos = 0; };
  fresh();
  for (const it of items) {
    if (spec.start === 'newLine' && lastUnit !== null && it.unit !== lastUnit && pos > 0) { line++; pos = 0; }
    if (pos === lineLen) { line++; pos = 0; }
    if (line === nLines) fresh();
    const [r, c] = byRows ? [rows[line], cols[pos]] : [rows[pos], cols[line]];
    setWell(plate, r, c, it.f, L[it.l]);
    pos++; lastUnit = it.unit;
  }
  return plates;
}

// ---------- randomization (§3.8; storage confirmed with T09) ----------
/** Randomize wells on a plate. "Randomization is a per plate feature"; adding wells re-randomizes them
 *  together with the plate's existing randomized wells as one group. rng() returns [0,1). */
export function randomizeWells(plate, cells, rng = Math.random) {
  const keys = new Map((plate.randomization || []).map((m) => [`${m.r},${m.c}`, [m.r, m.c]]));
  for (const [r, c] of cells) keys.set(`${r},${c}`, [r, c]);
  const from = [...keys.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const to = from.map((x) => x.slice());
  for (let i = to.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [to[i], to[j]] = [to[j], to[i]]; } // Fisher-Yates
  plate.randomization = from.map(([r, c], i) => ({ r, c, toR: to[i][0], toC: to[i][1] }));
  return plate.randomization;
}
export function removeRandomization(plate) { plate.randomization = []; }
/** Dispensed (randomized) position of a design well. */
export function dispensedWell(plate, r, c) {
  const m = (plate.randomization || []).find((x) => x.r === r && x.c === c);
  return m ? [m.toR, m.toC] : [r, c];
}

// ---------- normalization (§3.7 / §5) ----------
// XML type names confirmed with fixtures/reference/t05-normalize.tdd.
export const NORMALIZE_TYPES = {
  ToMaxVolume: 'Fluid class: to highest class volume',
  ToVolume: 'Fluid class: to specified volume (nL)',
  ToAssayVolumePct: 'Fluid class: to % of total volume',
  ToMaxTotalVolume: 'Total volume: to highest total volume',
  ToTotalVolume: 'Total volume: to specified total volume (nL)',
};
export const NORMALIZE_PARAM = { ToVolume: 'nL', ToAssayVolumePct: '%', ToTotalVolume: 'nL' };

/** Add a normalization group. "only one group for each fluid class" per well: the well is removed from other groups of that class. */
export function addNormalization(protocol, classId, type, param, wells) {
  const keys = new Set(wells.map((w) => `${w.p},${w.r},${w.c}`));
  for (const b of protocol.backfills) if (b.classId === classId) b.wells = b.wells.filter((w) => !keys.has(`${w.p},${w.r},${w.c}`));
  protocol.backfills = protocol.backfills.filter((b) => b.wells.length);
  const b = { classId, type, wells: [...wells] };
  if (param != null) b.param = param;
  protocol.backfills.push(b);
  return b;
}

export function removeNormalization(protocol, wells) {
  const keys = new Set(wells.map((w) => `${w.p},${w.r},${w.c}`));
  for (const b of protocol.backfills) b.wells = b.wells.filter((w) => !keys.has(`${w.p},${w.r},${w.c}`));
  protocol.backfills = protocol.backfills.filter((b) => b.wells.length);
}

// ---------- plates ----------
export function removePlate(protocol, index) {
  protocol.plates.splice(index, 1);
  for (const b of protocol.backfills) b.wells = b.wells.filter((w) => w.p !== index).map((w) => (w.p > index ? { ...w, p: w.p - 1 } : w));
  protocol.backfills = protocol.backfills.filter((b) => b.wells.length);
}

export function replicatePlate(protocol, index) {
  const src = protocol.plates[index];
  const copy = { ...src, wells: new Map([...src.wells].map(([k, m]) => [k, new Map(m)])), _order: src._order && [...src._order], randomization: (src.randomization || []).map((m) => ({ ...m })) }; // guide: includes randomization
  protocol.plates.push(copy);
  const ni = protocol.plates.length - 1;
  for (const b of protocol.backfills) {
    const add = b.wells.filter((w) => w.p === index).map((w) => ({ ...w, p: ni }));
    b.wells.push(...add);
  }
  return ni;
}

export function clearPlate(protocol, index) {
  protocol.plates[index].wells.clear();
  removeNormalization(protocol, protocol.backfills.flatMap((b) => b.wells.filter((w) => w.p === index)));
}

// ---------- copy / paste (§3.9) ----------
export function copyWells(plate, cells) {
  const r0 = Math.min(...cells.map((x) => x[0])), c0 = Math.min(...cells.map((x) => x[1]));
  return cells.map(([r, c]) => ({ dr: r - r0, dc: c - c0, fluids: new Map(plate.wells.get(wellKey(r, c)) || []) }));
}

export function pasteWells(plate, clip, r0, c0) {
  let truncated = 0;
  for (const { dr, dc, fluids } of clip) {
    const r = r0 + dr, c = c0 + dc;
    if (r >= plate.rows || c >= plate.cols) { truncated++; continue; }
    const k = wellKey(r, c);
    if (fluids.size) plate.wells.set(k, new Map(fluids)); else plate.wells.delete(k); // overwrite without warning
  }
  return { truncated };
}

/** Normalization groups of copied wells (guide §3.9: copy/paste carries normalization; randomization is not
 *  copied). Returns, per cell in `cells` order, a description of each group the well belongs to:
 *  { classId, type, param, src: the copied well }.
 *  (was: positions in protocol.backfills, which shift whenever a group is added or removed between copy and
 *  paste, so pasted wells could join a different group.) */
export function copyNormalization(protocol, plateIndex, cells) {
  // token: the same for every well copied from one group (its position at copy time, used only to tell the
  // copied groups apart), so that paste keeps them together
  return cells.map(([r, c]) => protocol.backfills
    .map((b, i) => [b, i])
    .filter(([b]) => b.wells.some((w) => w.p === plateIndex && w.r === r && w.c === c))
    .map(([b, i]) => ({ classId: b.classId, type: b.type, param: b.param, src: { p: plateIndex, r, c }, token: i })));
}

const sameGroupKind = (b, d) => b.classId === d.classId && b.type === d.type && (b.param ?? null) === (d.param ?? null);

/** Paste: the target wells join the copied wells' normalization groups (one group per class per well, so
 *  each target well leaves any other group of that class); target wells whose source was not normalized
 *  leave their groups. `clip` items are {dr, dc, groups}. */
export function pasteNormalization(protocol, plateIndex, clip, r0, c0, rows, cols) {
  // The group a copied well was in, as it is NOW: the group of that kind still holding the copied well; else a new
  // group with the copied settings (its source group is gone, and another group of the same kind is a different
  // set of wells with its own target). The caller drops the clipboard when plates are removed, because the
  // source well's plate number would then point at another plate.
  // Decided once per copied group (token), from ALL its copied wells, also those that fall outside the plate:
  // wells copied together from one group are pasted into one group. (was: per well, so a copied well that had
  // left the group since sent its paste into a second, new group)
  const all = clip.flatMap((x) => x.groups || []);
  const tokenOf = (d) => (d.token != null ? `${d.token}|${d.classId}|${d.type}|${d.param ?? ''}` : d);
  const target = new Map(), madeSet = new Set(), firstWell = new Map();
  const resolve = (d) => {
    const t = tokenOf(d);
    if (target.has(t)) return target.get(t);
    const mates = all.filter((x) => tokenOf(x) === t);
    const kind = protocol.backfills.filter((b) => sameGroupKind(b, d));
    // anchors: the copied wells first, then wells of earlier pastes of this clipboard (d.more). The first anchor
    // that still sits in a group of this kind decides.
    const anchors = [...mates.map((m) => m.src).filter(Boolean), ...mates.flatMap((m) => m.more || [])];
    const holds = (b, a) => b.wells.some((w) => w.p === a.p && w.r === a.r && w.c === a.c);
    let g = null;
    for (const a of anchors) { g = kind.find((b) => holds(b, a)); if (g) break; }
    if (!g) { g = { classId: d.classId, type: d.type, wells: [] }; if (d.param != null) g.param = d.param; protocol.backfills.push(g); madeSet.add(g); }
    target.set(t, g);
    return g;
  };
  const joins = new Map(); // group -> wells to add
  const leave = [], wanted = [];
  for (const { dr, dc, groups: gi } of clip) {
    const r = r0 + dr, c = c0 + dc; if (r >= rows || c >= cols) continue;
    const w = { p: plateIndex, r, c };
    if (!gi || !gi.length) { leave.push(w); continue; }
    for (const d of gi) wanted.push([d, w]);
  }
  for (const [d, w] of wanted) { // before any group is emptied
    const g = resolve(d);
    if (!joins.has(g)) joins.set(g, []);
    joins.get(g).push(w);
    if (!firstWell.has(g)) firstWell.set(g, w);
  }
  // Remember one well of this paste as a further anchor of its copied group (the copied wells stay the first
  // anchors), so the next paste of the same clipboard finds the group again when the source wells have left it
  // or the group was made here. (the descriptors live on the clipboard; was: the source was replaced by the pasted
  // well, so a still valid source group was forgotten once that one pasted well left it)
  for (const d of all) {
    const g = target.get(tokenOf(d));
    if (!g || !firstWell.has(g)) continue;
    const w = firstWell.get(g);
    d.more = [...(d.more || []), { p: w.p, r: w.r, c: w.c }].slice(-20);
  }
  if (leave.length) { const keys = new Set(leave.map((w) => `${w.p},${w.r},${w.c}`)); for (const b of protocol.backfills) b.wells = b.wells.filter((w) => !keys.has(`${w.p},${w.r},${w.c}`)); }
  for (const [g, ws] of joins) {
    const keys = new Set(ws.map((w) => `${w.p},${w.r},${w.c}`));
    for (const b of protocol.backfills) if (b !== g && b.classId === g.classId) b.wells = b.wells.filter((w) => !keys.has(`${w.p},${w.r},${w.c}`));
    g.wells = g.wells.filter((w) => !keys.has(`${w.p},${w.r},${w.c}`)).concat(ws);
  }
  protocol.backfills = protocol.backfills.filter((b) => b.wells.length);
}

/** Tab-separated grid for Excel (one block per fluid), guide Appendix B style (UNVERIFIED exact format). */
export function plateToTsv(plate, fluid) {
  const lines = [];
  lines.push(['', ...range(plate.cols).map((c) => c + 1)].join('\t'));
  for (let r = 0; r < plate.rows; r++) {
    const row = [String.fromCharCode(65 + (r % 26))];
    for (let c = 0; c < plate.cols; c++) { const v = plate.wells.get(wellKey(r, c))?.get(fluid.id); row.push(v ? String(v) : ''); }
    lines.push(row.join('\t'));
  }
  return lines.join('\n');
}

export { wellKey, splitKey };

/**
 * Read a dilution step as people write it and return the factor each step divides by (> 1):
 *   "3", "1:3", "÷3", "/3"  → 3          "1.5", "1:1.5"  → 1.5
 *   "×0.667", "*0.667", "x2/3" → 1/0.667 (multiply each step by the value)
 *   "2/3"                   → 1.5 (each step is 2/3 of the previous)
 *   "-33%", "33% less"      → 1/(1−0.33)  (remove a fraction each step)
 *   "1:0.33" or "0.33"      → 1/(1−0.33)  (a value below 1 after "1:" means "remove this fraction":
 *                              10 µM → 6.7 µM, as asked for by the user; the preview shows the levels)
 * Returns { factor, label } or throws with a readable message.
 */
export function parseDilution(text) {
  const t = String(text ?? '').trim().toLowerCase().replace(/,/g, '.').replace(/\s+/g, '');
  if (!t) throw new Error('Enter a dilution step, e.g. 1:3 or 1.5');
  const num = (s) => { if (/^\d+(\.\d+)?\/\d+(\.\d+)?$/.test(s)) { const [a, b] = s.split('/').map(Number); return a / b; } const v = Number(s); return Number.isFinite(v) ? v : NaN; };
  let f, m;
  if ((m = t.match(/^-?(\d+(?:\.\d+)?)%(less|lower|down|decrease)?$/))) { const p = +m[1] / 100; if (!(p > 0 && p < 1)) throw new Error('The decrease must be between 0 and 100 %'); f = 1 / (1 - p); }
  else if ((m = t.match(/^[x×*](.+)$/))) { const v = num(m[1]); if (!(v > 0 && v < 1)) throw new Error('Multiply by a value between 0 and 1, e.g. ×0.5'); f = 1 / v; }
  else if ((m = t.match(/^[÷/](.+)$/))) { f = num(m[1]); }
  else if ((m = t.match(/^1:(.+)$/))) { const v = num(m[1]); f = v > 1 ? v : v > 0 && v < 1 ? 1 / (1 - v) : NaN; }
  else if (/^\d+(\.\d+)?\/\d+(\.\d+)?$/.test(t)) { const v = num(t); f = v > 0 && v < 1 ? 1 / v : v; }
  else { const v = num(t); f = v > 1 ? v : v > 0 && v < 1 ? 1 / (1 - v) : NaN; }
  if (!(f > 1) || !Number.isFinite(f)) throw new Error(`Could not read "${text}" as a dilution step (e.g. 1:3, 1.5, ×0.5, −33 %)`);
  const pct = (1 - 1 / f) * 100;
  return { factor: f, label: `÷${+f.toPrecision(4)} per step (−${+pct.toPrecision(3)} %)` };
}
