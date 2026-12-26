import { Upload } from 'lucide-react';
import { useMemo, useRef } from 'react';

import { findScheme } from '../../shared/color-schemes';
import { DEFAULT_COLOR_SCHEME, SETTINGS_LIMITS } from '../../shared/settings-defaults';
import type { ColorScheme, FontSettings } from '../../shared/settings';
import { DARK_THEME_INFO, isLookoutDarkScheme, type DarkTheme } from '../../shared/themes';
import { pushToast, useApp } from '../../state/store';
import { allSchemes, resolveAppTheme, resolveScheme } from '../../terminal/theme';
import { Group, NumberField, Row, Segmented, SelectField, Switch } from './controls';
import { DarkThemePicker } from './DarkThemePicker';
import { useRowVisible } from './filter';
import { FontPicker } from './FontPicker';
import { fontAdvice, useInstalledFonts } from './fonts';
import { importSchemesFromFile, mergeSchemes } from './helpers';
import { updateSettings } from './save';
import { SchemePicker } from './SchemePicker';
import { TerminalPreview } from './TerminalPreview';

const FONT_WEIGHT_OPTIONS: ReadonlyArray<{ value: FontSettings['weight']; label: string }> = [
  { value: 'normal', label: 'Normal' },
  { value: 'bold', label: 'Bold' },
  { value: '100', label: '100 · Thin' },
  { value: '200', label: '200 · Extra light' },
  { value: '300', label: '300 · Light' },
  { value: '400', label: '400 · Regular' },
  { value: '500', label: '500 · Medium' },
  { value: '600', label: '600 · Semibold' },
  { value: '700', label: '700 · Bold' },
  { value: '800', label: '800 · Extra bold' },
  { value: '900', label: '900 · Black' },
];

function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}.`));
    reader.readAsText(file);
  });
}

async function importSchemeFiles(files: readonly File[]): Promise<void> {
  const imported: ColorScheme[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      imported.push(...importSchemesFromFile(file.name, await readFileText(file)));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (imported.length && (await updateSettings(({ schemes }) => ({ schemes: mergeSchemes(schemes, imported) })))) {
    const [first] = imported;
    pushToast({
      tone: 'success',
      title: imported.length === 1 ? `Imported “${first.name}”` : `Imported ${imported.length} color schemes`,
      body: imported.length > 1 ? imported.map((scheme) => scheme.name).join(', ') : undefined,
      action: imported.length === 1 ? { label: 'Use it', run: () => void updateSettings({ colorScheme: first.name }) } : undefined,
    });
  }
  if (errors.length) {
    pushToast({ tone: 'error', title: 'Could not import color scheme', body: errors.join('\n') });
  }
}

/** Switches the dark window theme; terminals on a Lookout dark scheme follow along, other schemes stay. */
function selectDarkTheme(theme: DarkTheme): void {
  void updateSettings(({ appTheme, colorScheme }) => ({
    darkTheme: theme,
    ...(isLookoutDarkScheme(colorScheme) && { colorScheme: DARK_THEME_INFO[theme].scheme }),
    ...(appTheme === 'light' && { appTheme: 'dark' }),
  }));
}

function selectScheme(name: string): void {
  void updateSettings({ colorScheme: name });
}

function deleteScheme(name: string): void {
  const key = name.toLowerCase();
  let removed: ColorScheme | undefined;
  let wasCurrent: boolean;
  void updateSettings((current) => {
    removed = current.schemes.find((scheme) => scheme.name.toLowerCase() === key);
    if (!removed) return false;
    wasCurrent = current.colorScheme.toLowerCase() === key;
    const schemes = current.schemes.filter((scheme) => scheme !== removed);
    return { schemes, ...(!findScheme(current.colorScheme, schemes) && { colorScheme: DEFAULT_COLOR_SCHEME }) };
  }).then((saved) => {
    if (!saved || !saved.changed || !removed) return;
    const scheme = removed;
    pushToast({
      tone: 'info',
      title: `Deleted “${scheme.name}”`,
      action: {
        label: 'Undo',
        run: () => void updateSettings(({ schemes, colorScheme }) => {
          if (schemes.some((entry) => entry.name.toLowerCase() === key)) return false;
          const restore = wasCurrent && colorScheme === DEFAULT_COLOR_SCHEME;
          return { schemes: mergeSchemes(schemes, [scheme]), ...(restore && { colorScheme: scheme.name }) };
        }),
      },
    });
  });
}

function FontFaceRow({ face }: { face: string }) {
  const fonts = useInstalledFonts();
  const advice = fontAdvice(face, fonts);
  const suggestion = advice?.suggestion;
  return (
    <Row
      id="appearance.fontFace"
      note={
        advice ? (
          <div className="settings-note settings-note--warn">
            {advice.message}
            {suggestion ? (
              <button type="button" className="settings-link" onClick={() => void updateSettings({ font: { face: suggestion } })}>
                Use {suggestion}
              </button>
            ) : null}
          </div>
        ) : null
      }
    >
      {(id) => (
        <FontPicker
          id={id}
          fonts={fonts}
          value={face}
          placeholder="Cascadia Mono"
          onCommit={(face) => updateSettings({ font: { face } })}
        />
      )}
    </Row>
  );
}

export function AppearanceSection() {
  const settings = useApp((state) => state.settings);
  const fileInput = useRef<HTMLInputElement>(null);
  const { font, terminal } = settings;

  const schemes = allSchemes(settings);
  const userSchemes = useMemo(() => new Set(settings.schemes.map((scheme) => scheme.name.toLowerCase())), [settings.schemes]);
  const scheme = resolveScheme(settings, undefined, resolveAppTheme(settings));
  const fontFaceVisible = useRowVisible('appearance.fontFace');

  const previewVisible = [
    useRowVisible('appearance.preview'),
    fontFaceVisible,
    useRowVisible('appearance.colorScheme'),
    useRowVisible('appearance.cursorStyle'),
  ].some(Boolean);

  return (
    <>
      <Group section="appearance">
        <Row id="appearance.appTheme">
          {(id) => (
            <Segmented
              id={id}
              value={settings.appTheme}
              options={[
                { value: 'system', label: 'System' },
                { value: 'dark', label: 'Dark' },
                { value: 'light', label: 'Light' },
              ]}
              onChange={(value) => void updateSettings({ appTheme: value })}
            />
          )}
        </Row>
        <Row id="appearance.darkTheme" stacked disabled={settings.appTheme === 'light'}>
          {(id) => <DarkThemePicker id={id} value={settings.darkTheme} onChange={selectDarkTheme} />}
        </Row>
      </Group>

      {previewVisible ? (
        <div className="settings-group">
          <TerminalPreview scheme={scheme} font={font} cursorStyle={terminal.cursorStyle} cursorBlink={terminal.cursorBlink} />
        </div>
      ) : null}

      <Group section="appearance" title="Font">
        {fontFaceVisible ? <FontFaceRow face={font.face} /> : null}
        <Row id="appearance.fontSize">
          {(id) => (
            <NumberField
              id={id}
              suffix="px"
              step={0.5}
              value={font.size}
              min={SETTINGS_LIMITS.fontSize.min}
              max={SETTINGS_LIMITS.fontSize.max}
              onCommit={(value) => value !== undefined && updateSettings({ font: { size: value } })}
            />
          )}
        </Row>
        <Row id="appearance.lineHeight">
          {(id) => (
            <NumberField
              id={id}
              step={0.05}
              value={font.lineHeight}
              min={SETTINGS_LIMITS.lineHeight.min}
              max={SETTINGS_LIMITS.lineHeight.max}
              onCommit={(value) => value !== undefined && updateSettings({ font: { lineHeight: value } })}
            />
          )}
        </Row>
        <Row id="appearance.letterSpacing">
          {(id) => (
            <NumberField
              id={id}
              suffix="px"
              step={0.5}
              value={font.letterSpacing}
              min={SETTINGS_LIMITS.letterSpacing.min}
              max={SETTINGS_LIMITS.letterSpacing.max}
              onCommit={(value) => value !== undefined && updateSettings({ font: { letterSpacing: value } })}
            />
          )}
        </Row>
        <Row id="appearance.fontWeight">
          {(id) => (
            <SelectField id={id} width={160} value={font.weight} options={FONT_WEIGHT_OPTIONS} onChange={(value) => void updateSettings({ font: { weight: value } })} />
          )}
        </Row>
        <Row id="appearance.fontWeightBold">
          {(id) => (
            <SelectField
              id={id}
              width={160}
              value={font.weightBold}
              options={FONT_WEIGHT_OPTIONS}
              onChange={(value) => void updateSettings({ font: { weightBold: value } })}
            />
          )}
        </Row>
      </Group>

      <Group section="appearance" title="Cursor">
        <Row id="appearance.cursorStyle">
          {(id) => (
            <Segmented
              id={id}
              value={terminal.cursorStyle}
              options={[
                { value: 'bar', label: 'Bar' },
                { value: 'block', label: 'Block' },
                { value: 'underline', label: 'Underline' },
              ]}
              onChange={(value) => void updateSettings({ terminal: { cursorStyle: value } })}
            />
          )}
        </Row>
        <Row id="appearance.cursorBlink">
          {(id) => <Switch id={id} checked={terminal.cursorBlink} onChange={(value) => void updateSettings({ terminal: { cursorBlink: value } })} />}
        </Row>
      </Group>

      <Group
        section="appearance"
        title="Color scheme"
        description="Used by every profile without its own scheme. Import .itermcolors files or Windows Terminal scheme JSON."
        bare
        actions={
          <>
            <input
              ref={fileInput}
              type="file"
              hidden
              multiple
              accept=".itermcolors,.json,application/json"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = '';
                if (files.length) void importSchemeFiles(files);
              }}
            />
            <button type="button" className="btn btn--sm" title="Import a .itermcolors file or Windows Terminal scheme JSON" onClick={() => fileInput.current?.click()}>
              <Upload size={13} />
              Import…
            </button>
          </>
        }
      >
        <SchemePicker
          schemes={schemes}
          selected={scheme.name}
          userSchemes={userSchemes}
          onSelect={selectScheme}
          onDelete={deleteScheme}
        />
      </Group>

      <Group section="appearance" title="Rendering">
        <Row id="appearance.minimumContrastRatio">
          {(id) => (
            <NumberField
              id={id}
              step={0.5}
              value={terminal.minimumContrastRatio}
              min={SETTINGS_LIMITS.minimumContrastRatio.min}
              max={SETTINGS_LIMITS.minimumContrastRatio.max}
              onCommit={(value) => value !== undefined && updateSettings({ terminal: { minimumContrastRatio: value } })}
            />
          )}
        </Row>
        <Row id="appearance.gpu">
          {(id) => (
            <Switch
              id={id}
              checked={terminal.gpuAcceleration === 'auto'}
              onChange={(value) => void updateSettings({ terminal: { gpuAcceleration: value ? 'auto' : 'off' } })}
            />
          )}
        </Row>
        <Row id="appearance.unicodeVersion">
          {(id) => (
            <Segmented
              id={id}
              value={terminal.unicodeVersion}
              options={[
                { value: '11', label: 'Unicode 11' },
                { value: 'graphemes', label: 'Graphemes' },
              ]}
              onChange={(value) => void updateSettings({ terminal: { unicodeVersion: value } })}
            />
          )}
        </Row>
      </Group>
    </>
  );
}
