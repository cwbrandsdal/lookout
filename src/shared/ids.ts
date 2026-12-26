export function slugify(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Return the first free id, remembering where to resume for repeated stems. */
export function createIdAllocator(options: { reserved?: Iterable<string>; caseSensitive?: boolean } = {}): (stem: string) => string {
  const key = (id: string) => options.caseSensitive ? id : id.toLowerCase();
  const next = new Map<string, number>();
  for (const id of options.reserved ?? []) next.set(key(id), 2);
  return (stem) => {
    const root = key(stem);
    let suffix = next.get(root);
    if (suffix === undefined) {
      next.set(root, 2);
      return stem;
    }
    let id: string;
    do {
      id = `${stem}-${suffix++}`;
    } while (next.has(key(id)));
    next.set(root, suffix);
    next.set(key(id), 2);
    return id;
  };
}
