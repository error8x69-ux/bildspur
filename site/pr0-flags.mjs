export const publicFlags = 1;
export const ageRestrictedFlags = 2 | 4;
export const allFlags = 31;

export const categories = Object.freeze([
  Object.freeze({ label: 'SFW', bit: publicFlags }),
  Object.freeze({ label: 'NSFW', bit: 2 }),
  Object.freeze({ label: 'NSFL', bit: 4 }),
  Object.freeze({ label: 'NSFP', bit: 8 }),
  Object.freeze({ label: 'POL', bit: 16 }),
]);

export function isPr0Flags(mask) {
  return Number.isInteger(mask) && mask > 0 && mask <= allFlags;
}

export function categoryBits(mask) {
  if (!isPr0Flags(mask)) return 0;
  return (mask & ~publicFlags) || publicFlags;
}

export function matchesCategories(flags, selection) {
  const bits = categoryBits(flags);
  return bits !== 0 && (bits & selection) === bits;
}
