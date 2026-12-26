import { describe, expect, it } from 'vitest';

import { BUILTIN_SCHEMES } from '../shared/color-schemes';
import { createDefaultSettings } from '../shared/settings-defaults';
import { DARK_THEME_INFO } from '../shared/themes';
import { allSchemes, resolveScheme } from './theme';

describe('scheme index', () => {
  it('overrides built-ins in place and appends custom names in insertion order', () => {
    const settings = createDefaultSettings();
    const first = BUILTIN_SCHEMES[0];
    const custom = { ...first, name: 'Custom' };
    const override = { ...first, name: first.name.toUpperCase(), foreground: '#023456' };
    settings.schemes = [custom, override, { ...custom, name: 'CUSTOM' }];
    settings.colorScheme = first.name;
    const schemes = allSchemes(settings);
    expect(schemes[0]).toBe(override);
    expect(schemes).toHaveLength(BUILTIN_SCHEMES.length + 1);
    expect(schemes.at(-1)).toBe(settings.schemes[2]);
    expect(resolveScheme(settings)).toBe(override);
    expect(resolveScheme(settings, { id: 'p', name: 'p', commandline: 'cmd', colorScheme: 'custom' })).toBe(schemes.at(-1));
  });

  it('reuses an immutable snapshot and immediately reflects replacement or removal', () => {
    const settings = createDefaultSettings();
    const first = BUILTIN_SCHEMES[0];
    settings.colorScheme = first.name;
    settings.schemes = [{ ...first, foreground: '#123456' }];
    const schemes = allSchemes(settings);
    expect(allSchemes({ ...settings })).toBe(schemes);
    const changed = { ...settings, schemes: [{ ...first, foreground: '#654321' }] };
    expect(resolveScheme(changed)).toBe(changed.schemes[0]);
    expect(resolveScheme({ ...changed, schemes: [] })).toBe(first);
    expect(resolveScheme(settings)).toBe(settings.schemes[0]);
  });

  it('chooses the current dark or light fallback even with the same index', () => {
    const settings = createDefaultSettings();
    settings.colorScheme = 'missing';
    expect(resolveScheme(settings, undefined, 'dark').name).toBe(DARK_THEME_INFO[settings.darkTheme].scheme);
    expect(resolveScheme(settings, undefined, 'light').name).toBe('Lookout Day');
  });
});
