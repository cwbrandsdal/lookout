import { useEffect, useState } from 'react';

import { bridge } from './bridge';
import { isPropoFont, monoAlternative } from './helpers';

// A synchronous snapshot lets a newly selected profile use the existing list on
// its first render. In-flight reads are shared, and failed reads may be retried.
let installedFonts: string[] | null = null;
let cache: Promise<string[]> | null = null;

function loadFonts(): Promise<string[]> {
  cache ??= bridge()
    .listFonts()
    .then((list) => {
      installedFonts = [...new Set(list.filter(Boolean))].sort(new Intl.Collator(undefined, { sensitivity: 'base' }).compare);
      return installedFonts;
    })
    .catch(() => {
      cache = null;
      return [];
    });
  return cache;
}

/** Installed font families (null while loading). Cached for the session. */
export function useInstalledFonts(): string[] | null {
  const [fonts, setFonts] = useState<string[] | null>(installedFonts);
  useEffect(() => {
    if (fonts !== null) return;
    let live = true;
    void loadFonts().then((list) => {
      if (live) setFonts(list);
    });
    return () => {
      live = false;
    };
  }, [fonts]);
  return fonts;
}

export interface FontAdvice {
  tone: 'warn' | 'info';
  message: string;
  /** A face to offer instead. */
  suggestion?: string;
}

export function fontAdvice(face: string, installed: readonly string[] | null): FontAdvice | null {
  const trimmed = face.trim();
  if (!trimmed) return null;
  if (isPropoFont(trimmed)) {
    const suggestion = installed ? monoAlternative(trimmed, installed) : null;
    return {
      tone: 'warn',
      message: '“Propo” variants are proportional, so columns won’t line up. Use the “Nerd Font Mono” or plain “Nerd Font” variant.',
      suggestion: suggestion ?? undefined,
    };
  }
  const key = trimmed.toLowerCase();
  if (installed?.length && !installed.some((name) => name.toLowerCase() === key)) {
    return { tone: 'warn', message: `“${trimmed}” isn’t installed; Cascadia Mono is used instead.` };
  }
  return null;
}
