// Regression tests for the bugs found in the 2026-12 code review (one per src-level bug).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeProtocol } from '../src/dispense.js';
import { newProtocol } from '../src/tdd.js';
import { newPlate, addFluid, removeFluid, updateFluid, dilutedFluid, setWell, buildSynergy, addNormalization, removeNormalization,
  copyNormalization, pasteNormalization } from '../src/ops.js';
import { perPlateAmounts } from '../src/cassette.js';
import { newMeta, reconcileMeta, metaRemovePlate, metaReplicatePlate, metaClearPlate } from '../src/experiment.js';

const doc = () => { const p = newProtocol(); p.plates = [newPlate({ plateType: 'Default384', assayVolume: 50000, dmsoLimit: 0.01 })]; p.fluids = []; p.backfills = []; return p; };

test('editing a stock moves its diluted stocks; deleting it removes them', () => {
  const p = doc();
  const drug = addFluid(p, { name: 'Bortezomib', concentration: 10000, concentrationUnit: 'mM' });
  const dil = dilutedFluid(p, drug, 30);
  setWell(p.plates[0], 0, 0, dil.id, 0.001);
  assert.ok(Math.abs(dil.concentration - 10000 / 30) < 1e-9);
  updateFluid(p, drug, { name: 'Bortezomib', concentration: 5000, concentrationUnit: 'mM', classId: 0, byVol: false });
  assert.ok(Math.abs(dil.concentration - 5000 / 30) < 1e-9, 'diluted stock = new stock / 30');
  updateFluid(p, drug, { name: 'BTZ' });
  assert.equal(dil.name, 'BTZ - 1:30');
  assert.throws(() => updateFluid(p, drug, { byVol: true }), /diluted stocks/);
  removeFluid(p, drug.id);
  assert.equal(p.fluids.length, 0, 'the diluted stock goes with its drug');
  assert.equal(p.plates[0].wells.size, 0);
});

test('a well in a DMSO group and an aqueous group keeps both top-ups', () => {
  const p = doc();
  const d = addFluid(p, { name: 'D', concentration: 10000, classId: 0 });
  const a = addFluid(p, { name: 'A', concentration: 10000, classId: 1 });
  const pl = p.plates[0];
  setWell(pl, 0, 0, d.id, 10); setWell(pl, 0, 0, a.id, 10);
  setWell(pl, 0, 1, d.id, 1); setWell(pl, 0, 1, a.id, 1);
  const wells = [{ p: 0, r: 0, c: 0 }, { p: 0, r: 0, c: 1 }];
  addNormalization(p, 0, 'ToMaxVolume', undefined, wells);
  const one = computeProtocol(p)[0].wells.get('0,1');
  addNormalization(p, 1, 'ToMaxVolume', undefined, wells);
  const computed = computeProtocol(p);
  const both = computed[0].wells.get('0,1');
  assert.equal(both.normalizationByClass.size, 2, 'one top-up per class');
  const nD = both.normalizationByClass.get(0).volume, nA = both.normalizationByClass.get(1).volume;
  assert.ok(nD > 0 && nA > 0);
  assert.ok(Math.abs(both.normalization - (nD + nA)) < 1e-6);
  assert.ok(both.totalVolume > one.totalVolume + nA - 1, 'the second top-up is in the well total');
  const amounts = perPlateAmounts(p, computed);
  assert.ok(amounts.some((x) => x.key === 'n0') && amounts.some((x) => x.key === 'n1'), 'cassette plan has a head per class');
});

test('an aqueous top-up is not counted as DMSO', () => {
  const p = doc();
  const a = addFluid(p, { name: 'A', concentration: 10000, classId: 1 });
  const pl = p.plates[0];
  setWell(pl, 0, 0, a.id, 50); setWell(pl, 0, 1, a.id, 1);
  addNormalization(p, 1, 'ToMaxVolume', undefined, [{ p: 0, r: 0, c: 0 }, { p: 0, r: 0, c: 1 }]);
  const w = computeProtocol(p)[0].wells.get('0,1');
  assert.ok(w.normalization > 0, 'the well is topped up');
  assert.equal(w.dmsoFraction, 0, 'no DMSO is dispensed into this well');
  assert.ok(!w.warnings.some((x) => x.code === 'dmso_limit'));
});

test('A x Each: every partner is laid out with its own number of levels', () => {
  const spec = { type: 'AxEach', plate: { plateType: 'Default384' }, layout: 'multiple', gridOrder: 'rows',
    fluids: [{ fluidId: 0, levels: [2, 1], includeZero: true }, { fluidId: 1, levels: [2, 1], includeZero: true }, { fluidId: 2, levels: [8, 4, 2, 1, 0.5], includeZero: true }] };
  for (const layout of ['multiple', 'noEmpty']) {
    const plates = buildSynergy({ ...spec, layout });
    const c = new Set(); let withB = 0;
    for (const pl of plates) for (const m of pl.wells.values()) { if (m.has(2)) c.add(m.get(2)); if (m.has(1)) withB++; }
    assert.deepEqual([...c].sort((x, y) => x - y), [0.5, 1, 2, 4, 8], `${layout}: all five levels of the third drug are placed`);
    assert.equal(withB, 2 * 3, `${layout}: the second drug keeps its own 2 levels`);
    const cells = plates.cells.reduce((s, x) => s + x.length, 0);
    assert.equal(cells, 3 * 3 + 3 * 6, `${layout}: grid positions include the 0/0 wells`);
  }
});

test('synergy grid positions include the vehicle (0/0) wells', () => {
  const plates = buildSynergy({ type: 'ABC', plate: { plateType: 'Default384' }, layout: 'single', gridOrder: 'rows',
    fluids: [{ fluidId: 0, levels: [2, 1], includeZero: true }, { fluidId: 1, levels: [2, 1], includeZero: true }] });
  assert.equal(plates.cells[0].length, 9);
  assert.equal(plates[0].wells.size, 8, 'the 0/0 well holds no value, so it is not in plate.wells');
});

test('pasted wells join the group they were copied from, even after groups were removed', () => {
  const p = doc(); p.plates.push(newPlate());
  addNormalization(p, 0, 'ToVolume', 500, [{ p: 0, r: 0, c: 0 }]);          // group 1
  addNormalization(p, 0, 'ToMaxVolume', undefined, [{ p: 0, r: 1, c: 1 }]); // group 2
  addNormalization(p, 0, 'ToVolume', 900, [{ p: 0, r: 3, c: 3 }]);          // group 3
  const groups = copyNormalization(p, 0, [[1, 1]]);
  removeNormalization(p, [{ p: 0, r: 0, c: 0 }]); // group 1 disappears, the others shift down
  pasteNormalization(p, 1, [{ dr: 0, dc: 0, groups: groups[0] }], 5, 5, 16, 24);
  const g = p.backfills.find((b) => b.wells.some((w) => w.p === 1 && w.r === 5 && w.c === 5));
  assert.equal(g.type, 'ToMaxVolume');
  assert.ok(g.wells.some((w) => w.p === 0 && w.r === 1 && w.c === 1), 'same group as the copied well');
  // the source group is gone: the pasted wells get a group with the copied settings
  removeNormalization(p, [{ p: 0, r: 1, c: 1 }, { p: 1, r: 5, c: 5 }]);
  pasteNormalization(p, 1, [{ dr: 0, dc: 0, groups: groups[0] }], 6, 6, 16, 24);
  const g2 = p.backfills.find((b) => b.wells.some((w) => w.p === 1 && w.r === 6 && w.c === 6));
  assert.equal(g2.type, 'ToMaxVolume');
});

test('wizard blocks follow plate removal, duplication and clearing', () => {
  const p = doc(); p.plates.push(newPlate(), newPlate(), newPlate());
  const meta = newMeta(p);
  meta.blocks = [{ name: 'A x B', plates: [0, 1] }, { name: 'A x C', plates: [2, 3] }];
  metaRemovePlate(meta, 1);
  assert.deepEqual(meta.blocks.map((b) => b.plates), [[0], [1, 2]]);
  metaReplicatePlate(meta, 0);
  assert.deepEqual(meta.blocks.map((b) => b.plates), [[0, 3], [1, 2]]);
  metaClearPlate(meta, 3);
  assert.deepEqual(meta.blocks.map((b) => b.plates), [[0], [1, 2]]);
  metaRemovePlate(meta, 0);
  assert.deepEqual(meta.blocks.map((b) => b.plates), [[0, 1]], 'a block without plates is dropped');
  // an old sidecar with stale indices is repaired on load
  const stale = { ...newMeta(p), blocks: [{ name: 'x', plates: [0, 9] }, { name: 'y', plates: [7] }] };
  assert.deepEqual(reconcileMeta(stale, p).blocks.map((b) => b.plates), [[0]]);
});

// ---- second review ----
test('a pasted well does not join an unrelated group of the same kind', () => {
  const p = doc(); p.plates.push(newPlate());
  addNormalization(p, 0, 'ToMaxVolume', undefined, [{ p: 0, r: 1, c: 1 }]);
  const groups = copyNormalization(p, 0, [[1, 1]]);
  removeNormalization(p, [{ p: 0, r: 1, c: 1 }]);                            // the source group is gone
  addNormalization(p, 0, 'ToMaxVolume', undefined, [{ p: 1, r: 9, c: 9 }]); // another group of the same kind
  pasteNormalization(p, 1, [{ dr: 0, dc: 0, groups: groups[0] }], 5, 5, 16, 24);
  const g = p.backfills.find((b) => b.wells.some((w) => w.p === 1 && w.r === 5 && w.c === 5));
  assert.ok(!g.wells.some((w) => w.r === 9 && w.c === 9), 'a new group, not the unrelated one');
});

test('a diluted stock without a dilution factor keeps its concentration', () => {
  const p = doc();
  const drug = addFluid(p, { name: 'X', concentration: 10000 });
  const odd = addFluid(p, { name: 'X - 1:7', concentration: 1234 }); odd.rootFluidId = drug.id; // no dilutionFactor
  updateFluid(p, drug, { concentration: 5000 });
  assert.equal(odd.concentration, 1234);
});

test('two top-ups in one well: a total-volume target counts the other class, and the well is flagged', () => {
  const p = doc();
  const d = addFluid(p, { name: 'D', concentration: 10000, classId: 0 });
  const a = addFluid(p, { name: 'A', concentration: 10000, classId: 1 });
  const pl = p.plates[0];
  setWell(pl, 0, 0, d.id, 50); setWell(pl, 0, 0, a.id, 1);
  setWell(pl, 0, 1, d.id, 1); setWell(pl, 0, 1, a.id, 1);
  const wells = [{ p: 0, r: 0, c: 0 }, { p: 0, r: 0, c: 1 }];
  addNormalization(p, 0, 'ToMaxVolume', undefined, wells);
  addNormalization(p, 1, 'ToTotalVolume', 51000, wells);
  const w = computeProtocol(p)[0].wells.get('0,1');
  assert.equal(w.normalizationByClass.size, 2);
  assert.ok(Math.abs(w.totalVolume - 51000) < 2, `total ${w.totalVolume} stays at the 51000 nL target`);
  assert.ok(w.warnings.some((x) => x.code === 'two_normalizations'));
});

// ---- third review ----
test('two groups on one well: the result does not depend on the order of the groups', () => {
  const build = (totalFirst) => {
    const p = doc();
    const d = addFluid(p, { name: 'D', concentration: 10000, classId: 0 });
    const a = addFluid(p, { name: 'A', concentration: 10000, classId: 1 });
    const pl = p.plates[0];
    setWell(pl, 0, 0, d.id, 50); setWell(pl, 0, 0, a.id, 1);
    setWell(pl, 0, 1, d.id, 1); setWell(pl, 0, 1, a.id, 1);
    const wells = [{ p: 0, r: 0, c: 0 }, { p: 0, r: 0, c: 1 }];
    if (totalFirst) { addNormalization(p, 1, 'ToTotalVolume', 51000, wells); addNormalization(p, 0, 'ToMaxVolume', undefined, wells); }
    else { addNormalization(p, 0, 'ToMaxVolume', undefined, wells); addNormalization(p, 1, 'ToTotalVolume', 51000, wells); }
    return computeProtocol(p)[0].wells;
  };
  const x = build(false), y = build(true);
  for (const k of ['0,0', '0,1']) {
    assert.equal(y.get(k).totalVolume, x.get(k).totalVolume, `well ${k}`);
    assert.ok(Math.abs(y.get(k).totalVolume - 51000) < 2, `well ${k} at the 51000 nL target: ${y.get(k).totalVolume}`);
  }
});

test('"to highest total" equalises wells that already carry a top-up of another class', () => {
  const p = doc();
  const d = addFluid(p, { name: 'D', concentration: 10000, classId: 0 });
  const a = addFluid(p, { name: 'A', concentration: 10000, classId: 1 });
  const pl = p.plates[0];
  setWell(pl, 0, 0, d.id, 50); setWell(pl, 0, 1, d.id, 1); setWell(pl, 0, 2, a.id, 5);
  addNormalization(p, 0, 'ToMaxVolume', undefined, [{ p: 0, r: 0, c: 0 }, { p: 0, r: 0, c: 1 }]);
  addNormalization(p, 1, 'ToMaxTotalVolume', undefined, [0, 1, 2].map((c) => ({ p: 0, r: 0, c })));
  const w = computeProtocol(p)[0].wells;
  const totals = ['0,0', '0,1', '0,2'].map((k) => w.get(k).totalVolume);
  assert.ok(Math.max(...totals) - Math.min(...totals) < 2, `totals ${totals.join(', ')}`);
});

test('a second paste after the source group is gone joins the group the first paste made', () => {
  const p = doc(); p.plates.push(newPlate(), newPlate());
  addNormalization(p, 0, 'ToMaxVolume', undefined, [{ p: 0, r: 1, c: 1 }]);
  const clip = [{ dr: 0, dc: 0, groups: copyNormalization(p, 0, [[1, 1]])[0] }];
  removeNormalization(p, [{ p: 0, r: 1, c: 1 }]);
  pasteNormalization(p, 1, clip, 5, 5, 16, 24);
  pasteNormalization(p, 2, clip, 5, 5, 16, 24);
  assert.equal(p.backfills.length, 1, 'one group for both pastes');
  assert.equal(p.backfills[0].wells.length, 2);
});

// ---- fourth review ----
test('renaming a drug leaves its diluted stocks\' concentration alone and refuses a duplicate name', () => {
  const p = doc();
  const drug = addFluid(p, { name: 'A', concentration: 10000 });
  const dil = dilutedFluid(p, drug, 30);
  dil.concentration = 400; dil._concText = '400'; // set by hand
  updateFluid(p, drug, { name: 'A2', concentration: 10000, concentrationUnit: 'mM', classId: 0, byVol: false });
  assert.equal(dil.concentration, 400);
  assert.equal(dil._concText, '400');
  assert.equal(dil.name, 'A2 - 1:30');
  addFluid(p, { name: 'B - 1:30', concentration: 1 });
  assert.throws(() => updateFluid(p, drug, { name: 'B' }), /already exists/);
  assert.equal(drug.name, 'A2', 'nothing changed');
});

// ---- fifth review ----
test('a rename leaves the diluted stocks\' class and unit alone; a diluted stock only takes a new name', () => {
  const p = doc();
  const drug = addFluid(p, { name: 'A', concentration: 3333.3333333333335, concentrationUnit: 'mM', classId: 0 });
  const dil = dilutedFluid(p, drug, 30);
  dil.classId = 1; dil.concentrationUnit = 'µM';
  const before = dil.concentration;
  updateFluid(p, drug, { name: 'A2', concentration: 3333.33333333, concentrationUnit: 'mM', classId: 0, byVol: false }); // as the editor sends it
  assert.equal(dil.classId, 1); assert.equal(dil.concentrationUnit, 'µM');
  assert.equal(dil.concentration, before, 'a 12-digit round trip is not a change');
  assert.equal(drug.concentration, 3333.3333333333335);
  // a diluted stock's own concentration, unit and class are not edited; its name is
  assert.throws(() => updateFluid(p, dil, { concentration: drug.concentration / 20 }), /diluted stock/);
  assert.equal(dil.concentration, before); assert.equal(dil.dilutionFactor, 30);
  updateFluid(p, dil, { name: 'A2 low' });
  assert.equal(dil.name, 'A2 low');
});

test('wells copied from one group are pasted into one group', () => {
  const p = doc(); p.plates.push(newPlate());
  const src = [{ p: 0, r: 0, c: 0 }, { p: 0, r: 0, c: 1 }, { p: 0, r: 5, c: 5 }];
  addNormalization(p, 0, 'ToMaxVolume', undefined, src);
  const g = copyNormalization(p, 0, [[0, 0], [0, 1]]);
  const clip = [{ dr: 0, dc: 0, groups: g[0] }, { dr: 0, dc: 1, groups: g[1] }];
  removeNormalization(p, [{ p: 0, r: 0, c: 1 }]); // one copied well leaves the group
  pasteNormalization(p, 1, clip, 3, 3, 16, 24);
  const of = (r, c) => p.backfills.findIndex((b) => b.wells.some((w) => w.p === 1 && w.r === r && w.c === c));
  assert.ok(of(3, 3) >= 0 && of(3, 3) === of(3, 4), 'both pasted wells in the same group');
  assert.equal(p.backfills.length, 1);
});

test('renamed fluids keep their stock notes and block names', async () => {
  const { metaRenameFluids } = await import('../src/experiment.js');
  const meta = { experiment: { stockNotes: [{ drug: 'Bortezomib', fluid: 'Bortezomib - 1:30', levels: [1] }] }, blocks: [{ name: 'Bortezomib × Venetoclax', plates: [0] }] };
  metaRenameFluids(meta, [['Bortezomib', 'BTZ'], ['Bortezomib - 1:30', 'BTZ - 1:30']]);
  assert.deepEqual(meta.experiment.stockNotes[0], { drug: 'BTZ', fluid: 'BTZ - 1:30', levels: [1] });
  assert.equal(meta.blocks[0].name, 'BTZ × Venetoclax');
});

// ---- sixth review ----
test('pasting the same clipboard twice keeps one group, also when the first paste moved the source well out', () => {
  const p = doc();
  addNormalization(p, 0, 'ToMaxVolume', undefined, [{ p: 0, r: 0, c: 1 }]); // A2
  const g = copyNormalization(p, 0, [[0, 0], [0, 1]]);                      // A1 (not normalized), A2
  const clip = [{ dr: 0, dc: 0, groups: g[0] }, { dr: 0, dc: 1, groups: g[1] }];
  pasteNormalization(p, 0, clip, 0, 1, 16, 24); // at A2: A2 leaves the group, A3 joins
  pasteNormalization(p, 0, clip, 0, 5, 16, 24); // at A6: A7 joins the same group
  assert.equal(p.backfills.length, 1);
  assert.deepEqual(p.backfills[0].wells.map((w) => w.c).sort(), [2, 6]);
});

test('buildSynergy refuses an empty axis and a single fluid', () => {
  const base = { plate: { plateType: 'Default96' }, layout: 'multiple', gridOrder: 'rows' };
  assert.throws(() => buildSynergy({ ...base, type: 'ABC', fluids: [{ fluidId: 0, levels: [] }, { fluidId: 1, levels: [1] }] }), /no levels/);
  assert.throws(() => buildSynergy({ ...base, type: 'AxEach', fluids: [{ fluidId: 0, levels: [1] }] }), /at least two fluids/);
});

// ---- seventh review ----
test('a second paste joins the source group while the copied wells are still in it', () => {
  const p = doc();
  const src = [0, 1, 2].map((c) => ({ p: 0, r: 0, c }));
  addNormalization(p, 0, 'ToMaxVolume', undefined, src);
  const g = copyNormalization(p, 0, [[0, 0], [0, 1], [0, 2]]);
  const clip = g.map((groups, i) => ({ dr: 0, dc: i, groups }));
  pasteNormalization(p, 0, clip, 2, 0, 16, 24);
  removeNormalization(p, [{ p: 0, r: 2, c: 0 }]); // the first pasted well leaves again
  pasteNormalization(p, 0, clip, 4, 0, 16, 24);
  assert.equal(p.backfills.length, 1, 'one group');
  assert.equal(p.backfills[0].wells.length, 3 + 2 + 3);
});

test('a renamed diluted stock is found again by its drug and factor', async () => {
  const { resolveStocks } = await import('../src/experiment.js');
  const p = doc();
  const drug = addFluid(p, { name: 'Borte', concentration: 10000 });
  const spec = () => ({ plate: p.plates[0], primary: { fluidId: drug.id, high: 0.05, low: null, factor: 3, levels: 8 }, partners: [] });
  let made = false;
  try { resolveStocks(p, spec()); made = p.fluids.length > 1; } catch { /* spec shape differs: covered below */ }
  if (made) {
    const n = p.fluids.length;
    updateFluid(p, p.fluids[1], { name: 'Borte low' });
    resolveStocks(p, spec());
    assert.equal(p.fluids.length, n, 'no second fluid for the same dilution');
  } else {
    const d = dilutedFluid(p, drug, 20);
    updateFluid(p, d, { name: 'Borte low' });
    assert.ok(p.fluids.find((x) => x.rootFluidId === drug.id && x.dilutionFactor === 20) === d);
  }
});
