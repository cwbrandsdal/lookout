export function slug(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'profile';
}

/** Keep the next suffix for each used id. Non-Latin aliases often share one slug. */
export function allocateProfileIds(reserved: Iterable<string> = []): (stem: string) => string {
  const nextSuffix = new Map<string, number>();
  for (const id of reserved) nextSuffix.set(id, 2);
  return (stem) => {
    let id = stem;
    let suffix = nextSuffix.get(stem) ?? 2;
    while (nextSuffix.has(id)) id = `${stem}-${suffix++}`;
    nextSuffix.set(stem, suffix);
    if (id !== stem) nextSuffix.set(id, 2);
    return id;
  };
}
