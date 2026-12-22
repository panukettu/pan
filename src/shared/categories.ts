export interface Categories {
  categories: Record<string, string>;
  categoryColors: Record<string, string>;
}

type Changes = [string, string | null][];

export interface CategoryPatch {
  categories: Changes;
  categoryColors: Changes;
  importOnly?: boolean;
}

function changes(before: Record<string, string>, after: Record<string, string>) {
  const result: Changes = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const next = Object.hasOwn(after, key) ? after[key] : undefined;
    if (next !== before[key]) {
      result.push([key, next ?? null]);
    }
  }
  return result;
}

/** Only send edited keys. Another client may have changed the rest since the last refresh. */
export function categoryPatch(before: Categories, after: Categories): CategoryPatch | undefined {
  const categories = changes(before.categories, after.categories);
  const categoryColors = changes(before.categoryColors, after.categoryColors);
  return categories.length || categoryColors.length ? { categories, categoryColors } : undefined;
}
