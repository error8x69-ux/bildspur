const minimumSectionWidth = 100;
const oldestName = 'scan_from_oldest';
const newestName = 'scan';

function boundaries(after, through, count) {
  return Array.from({ length: count - 1 }, (_, index) =>
    after + Math.floor((through - after) * (index + 1) / count));
}

function refitCheckpoint(state, { after, through }) {
  const newest = Math.min(state.newest, through);
  const updated = { ...state, after, through, newest, sectionDone: newest === through };
  if (updated.oldest > newest) delete updated.oldest;
  return updated;
}

function freshPlan(upper, lower, ascending, target) {
  if (upper - lower < target * minimumSectionWidth) return null;
  const cuts = boundaries(lower, upper, target);
  const oldestThrough = cuts[0];
  const newestFloor = cuts.at(-1);
  const sections = cuts.slice(0, -1).map((after, index) => ({
    name: `scan_section_${index + 1}`, after, through: cuts[index + 1],
  }));
  const checkpoints = lower ? { [oldestName]: refitCheckpoint(ascending, { after: 0, through: oldestThrough }) } : {};
  return { plan: { oldestThrough, newestFloor, sections, targetSections: target }, checkpoints };
}

function splitArchiveOwners(owners, target) {
  const counts = owners.map(() => 1);
  for (let count = owners.length; count < target; count++) {
    let widest = -1;
    let bestWidth = 0;
    for (const [index, owner] of owners.entries()) {
      const backlog = owner.through - owner.cursor;
      if (backlog < (counts[index] + 1) * minimumSectionWidth) continue;
      const width = backlog / counts[index];
      if (width > bestWidth) {
        widest = index;
        bestWidth = width;
      }
    }
    if (widest === -1) break;
    counts[widest]++;
  }
  return counts;
}

export function expandArchiveSectionPlan({ plan, descending, ascending, sectionStates = {}, target = 64 }) {
  if (!Number.isInteger(target) || target < 2) throw new RangeError('Ungültige Anzahl Archivabschnitte.');
  const upper = (descending.oldest ?? 0) - 1;
  const lower = ascending.newest ?? 0;
  if (descending.historyDone || ascending.historyDone || upper <= lower) return null;
  if (!plan?.sections) return freshPlan(upper, lower, ascending, target);
  if ((plan.targetSections ?? plan.sections.length + 2) >= target) return null;

  // Preserve the certified prefix in its original checkpoint. Only its unexplored tail is split.
  const owners = [];
  const priorSections = new Set(plan.priorSections);
  const priorOwners = [{ name: oldestName, after: 0, through: plan.oldestThrough }, ...plan.sections];
  for (const owner of priorOwners) {
    if (owner.after >= upper) {
      priorSections.add(owner.name);
      continue;
    }
    const state = owner.name === oldestName ? ascending : sectionStates[owner.name] ?? {};
    const through = Math.min(owner.through, upper);
    const cursor = Math.min(state.newest ?? owner.after, through);
    owners.push({ ...owner, through, cursor, state });
  }
  const after = Math.min(plan.newestFloor, upper);
  owners.push({ name: newestName, after, through: upper, cursor: after });
  if (owners.every(owner => owner.cursor === owner.through)) return null;

  const counts = splitArchiveOwners(owners, target);
  const parts = [];
  const checkpoints = {};
  let newName = 0;
  for (const [index, owner] of owners.entries()) {
    const descendingOwner = owner.name === newestName;
    const cuts = [owner.after, ...boundaries(owner.cursor, owner.through, counts[index]), owner.through];
    for (let part = 0; part < counts[index]; part++) {
      const retainsCheckpoint = part === (descendingOwner ? counts[index] - 1 : 0);
      const name = retainsCheckpoint ? owner.name : `scan_section_v${target}_${++newName}`;
      const section = { name, after: cuts[part], through: cuts[part + 1] };
      parts.push(section);
      const state = owner.state;
      if (retainsCheckpoint && state?.newest !== undefined && state.through !== section.through) {
        checkpoints[name] = refitCheckpoint(state, section);
      }
    }
  }

  return {
    plan: {
      oldestThrough: parts[0].through,
      newestFloor: parts.at(-1).after,
      sections: parts.slice(1, -1),
      targetSections: target,
      ...(priorSections.size ? { priorSections: [...priorSections] } : {}),
    },
    checkpoints,
  };
}
