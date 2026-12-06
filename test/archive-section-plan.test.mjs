import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expandArchiveSectionPlan } from '../tools/archive-section-plan.mjs';

function spans(plan, newestId) {
  return [
    { name: 'scan_from_oldest', after: 0, through: plan.oldestThrough },
    ...plan.sections,
    { name: 'scan', after: plan.newestFloor, through: newestId },
  ];
}

function coverage(plan, descending, ascending, sectionStates) {
  const states = { ...sectionStates, scan: descending, scan_from_oldest: ascending };
  const archive = new Uint8Array(descending.newest + 1);
  let through = 0;
  for (const section of spans(plan, descending.newest)) {
    assert.equal(section.after, through, `Non-contiguous scan work at ${section.name}`);
    assert.ok(section.through >= section.after, `Inverted archive bounds at ${section.name}`);
    const state = states[section.name] ?? {};
    for (let id = section.after + 1; id <= section.through; id++) {
      const covered = section.name === 'scan' ? id >= descending.oldest : state.sectionDone || id <= state.newest;
      archive[id] = covered ? 2 : 1;
    }
    through = section.through;
  }
  assert.equal(through, descending.newest);
  return archive;
}

test('a fresh large archive receives 64 contiguous sections with the uncovered IDs owned exactly once', () => {
  const descending = { oldest: 64001, newest: 80000 };
  const ascending = {};
  const input = { descending, ascending };
  const { plan, checkpoints } = expandArchiveSectionPlan(input);
  assert.equal(plan.targetSections, 64);
  assert.equal(plan.sections.length, 62);
  const ranges = spans(plan, descending.newest);
  assert.equal(new Set(ranges.map(({ name }) => name)).size, 64);
  assert.equal(ranges.filter(({ after, through }) => through > after).length, 64);
  assert.deepEqual(expandArchiveSectionPlan(input).plan, plan);

  const states = coverage(plan, descending, ascending, checkpoints);
  assert.equal(states.findIndex((value, id) => id > 0 && value !== (id < descending.oldest ? 1 : 2)), -1);
});

test('splitting a saved eight-section archive preserves the exact covered and outstanding IDs', () => {
  const plan = {
    oldestThrough: 10000,
    newestFloor: 70000,
    sections: Array.from({ length: 6 }, (_, index) => ({
      name: `scan_section_${index + 1}`,
      after: (index + 1) * 10000,
      through: (index + 2) * 10000,
    })),
  };
  const descending = { oldest: 75001, newest: 80000 };
  const ascending = { oldest: 3, newest: 5000 };
  const sectionStates = {
    scan_section_1: { oldest: 10023, newest: 17000, skippedImages: 2 },
    scan_section_2: { oldest: 20003, newest: 30000, sectionDone: true, skippedImages: 4 },
    scan_section_4: { oldest: 40042, newest: 44500, skippedImages: 1 },
    scan_section_5: { oldest: 50010, newest: 60000, sectionDone: true },
    scan_section_6: { oldest: 60017, newest: 62800, skippedImages: 3 },
  };
  const input = { plan, descending, ascending, sectionStates };
  const snapshot = structuredClone(input);
  const before = coverage(plan, descending, ascending, sectionStates);
  const { plan: expanded, checkpoints } = expandArchiveSectionPlan(input);
  assert.deepEqual(input, snapshot);
  assert.equal(expanded.targetSections, 64);
  assert.equal(expanded.sections.length, 62);
  assert.equal(new Set(spans(expanded, descending.newest).map(({ name }) => name)).size, 64);
  assert.notEqual(expanded.oldestThrough, plan.oldestThrough);
  assert.notEqual(expanded.newestFloor, plan.newestFloor);

  const nextStates = { ...sectionStates, ...checkpoints };
  const after = coverage(expanded, descending, ascending, nextStates);
  const changedId = after.findIndex((value, id) => value !== before[id]);
  assert.equal(changedId, -1, `The plan changed established coverage at post #${changedId}`);
  const imageSkips = expanded.sections.reduce((sum, section) => sum + (nextStates[section.name]?.skippedImages ?? 0), 0);
  assert.equal(imageSkips, 10);
});
