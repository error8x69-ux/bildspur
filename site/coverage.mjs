const postId = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const amount = new Intl.NumberFormat('de-DE');

export function validArchiveFrontier(coverage) {
  const oldest = coverage?.oldestFirstThroughId;
  return oldest === undefined || oldest === null || postId(oldest);
}

export function archiveCoverageStatus(coverage) {
  const oldest = coverage?.oldestFirstThroughId;
  const newest = coverage?.oldestId;
  const incomplete = coverage?.historyComplete !== true;
  const opposing = incomplete && postId(oldest);
  const sections = incomplete && Number.isInteger(coverage?.activeArchiveSections) && coverage.activeArchiveSections > 0;
  const notes = coverage?.historyComplete === false || opposing || sections ? ['Historischer Index im Aufbau'] : [];
  if (opposing) {
    notes.push(`Alt nach neu bis #${amount.format(oldest)} geprüft`);
    if (postId(newest)) notes.push(`Neu nach alt bis #${amount.format(newest)} geprüft`);
  }
  if (sections) notes.push('Weitere Archivabschnitte im Aufbau');
  return { notes, showIndexedDates: !opposing && !sections };
}
