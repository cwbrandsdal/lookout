import { ChevronDown, ChevronUp, Copy, Download, Eye, EyeOff, Plus, RefreshCw, SquareTerminal, Star, Trash2, X } from 'lucide-react';
import { memo, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';

import { SETTINGS_LIMITS } from '../../shared/settings-defaults';
import type { CloseOnExit, CursorStyle, LookoutSettings, ProfileDefinition } from '../../shared/settings';
import { getState, pushToast, useApp } from '../../state/store';
import { allSchemes } from '../../terminal/theme';
import { buildSegments, planWindow, WINDOW_THRESHOLD, type IndexRange } from '../virtual-window';
import { bridge } from './bridge';
import { Field, Group, NumberField, SelectField, Switch, TextField } from './controls';
import { cx } from './filter';
import { FontPicker } from './FontPicker';
import { fontAdvice, useInstalledFonts } from './fonts';
import {
  duplicateProfile,
  formatEnvText,
  parseEnvText,
  PROFILE_TEMPLATES,
  profileFromTemplate,
  profileKind,
  type ProfileKind,
  type ProfileTemplateId,
} from './helpers';
import { updateSettings } from './save';
import { useDebouncedCommit } from './use-debounced';

const KIND_LABEL: Record<ProfileKind, string> = { detected: 'detected', imported: 'imported', user: 'user' };

function patchProfile(id: string, mutate: (profile: ProfileDefinition) => void) {
  return updateSettings(({ profiles }) => {
    const index = profiles.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    const profile = structuredClone(profiles[index]);
    mutate(profile);
    return { profileEdit: { op: 'replace', index, profile } };
  });
}

function makeDefault(id: string): void {
  void updateSettings(({ profiles }) => profiles.some((profile) => profile.id === id) && { defaultProfile: id });
}

function toggleHidden(id: string): void {
  // Honor earlier clicks in this window's queue. A retry after another
  // window's save must keep the target chosen on the first attempt.
  let target: boolean | undefined;
  void patchProfile(id, (entry) => {
    target ??= !entry.hidden;
    setOptional(entry, 'hidden', target || undefined);
  });
}

function setOptional<K extends keyof ProfileDefinition>(profile: ProfileDefinition, key: K, value: ProfileDefinition[K] | undefined): void {
  if (value === undefined || value === '') delete profile[key];
  else profile[key] = value;
}

// ---- List -------------------------------------------------------------------------

// Full imports can replace every profile. Pass only what each row displays
// and read the full profile at action time, including any edits to hidden fields.
interface ProfileRowProps extends Pick<ProfileDefinition, 'id' | 'name' | 'icon' | 'source' | 'hidden' | 'elevate'> {
  isDefault: boolean;
  isSelected: boolean;
  first: boolean;
  last: boolean;
  slot?: number;
  position?: number;
  count?: number;
  onSelect: (id: string | null) => void;
}

const ProfileRow = memo(function ProfileRow({
  id, name, icon, source, hidden, elevate, isDefault, isSelected, first, last, slot, position, count, onSelect,
}: ProfileRowProps) {
  const kind = profileKind(source);
  const move = (delta: number) =>
    void updateSettings(({ profiles }) => {
      const index = profiles.findIndex((profile) => profile.id === id);
      const to = index + delta;
      if (index < 0 || to < 0 || to >= profiles.length) return false;
      return { profileEdit: { op: 'move', index, to } };
    });

  const duplicate = () => {
    void updateSettings(({ profiles }) => {
      const index = profiles.findIndex((entry) => entry.id === id);
      if (index < 0) return false;
      const profile = duplicateProfile(profiles[index], profiles.map((entry) => entry.id));
      return { profileEdit: { op: 'insert', index: index + 1, profile } };
    }).then((saved) => {
      if (saved && saved.addedId) onSelect(saved.addedId);
    });
  };

  const remove = () => {
    let index: number;
    let profile: ProfileDefinition;
    let wasDefault: boolean;
    void updateSettings(({ profiles, defaultProfile }) => {
      index = profiles.findIndex((entry) => entry.id === id);
      if (index < 0 || profiles.length <= 1) return false;
      profile = profiles[index];
      wasDefault = defaultProfile === id;
      return { profileEdit: { op: 'remove', index } };
    }).then((saved) => {
      if (!saved || !saved.changed) return;
      onSelect(null);
      const replacement = getState().settings.defaultProfile;
      pushToast({
        tone: 'info',
        title: `Deleted “${profile.name}”`,
        action: {
          label: 'Undo',
          run: () => void updateSettings(({ profiles, defaultProfile }) => {
            if (profiles.some((entry) => entry.id.toLowerCase() === id.toLowerCase())) return false;
            return {
              profileEdit: { op: 'insert', index: Math.min(index, profiles.length), profile },
              ...(wasDefault && defaultProfile === replacement && { defaultProfile: id }),
            };
          }),
        },
      });
    });
  };

  return (
    <li
      className={cx('settings-item', isSelected && 'is-selected', hidden && 'is-muted')}
      data-profile-id={id}
      aria-posinset={position}
      aria-setsize={count}
    >
      <button type="button" className="settings-item__main" aria-current={isSelected || undefined} onClick={() => onSelect(id)}>
        <span className="settings-profile__icon" aria-hidden="true">
          {icon || <SquareTerminal size={13} />}
        </span>
        <span className="settings-item__title truncate">{name}</span>
        <span className={cx('settings-badge', `settings-badge--${kind}`)}>{KIND_LABEL[kind]}</span>
        {isDefault ? (
          <span className="chip chip--accent settings-item__chip">
            <Star size={10} />
            default
          </span>
        ) : null}
        {elevate ? <span className="chip settings-item__chip">admin</span> : null}
        <span className="settings-item__spacer" />
        {slot !== undefined ? <span className="settings-item__hint mono">Ctrl+Shift+{slot + 1}</span> : null}
      </button>
      <span className="settings-item__actions">
        <button type="button" className="icon-btn icon-btn--sm" aria-label={`Move ${name} up`} title="Move up" disabled={first} onClick={() => move(-1)}>
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn icon-btn--sm"
          aria-label={`Move ${name} down`}
          title="Move down"
          disabled={last}
          onClick={() => move(1)}
        >
          <ChevronDown size={13} />
        </button>
        {!isDefault ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label={`Make ${name} the default profile`}
            title="Set as default"
            onClick={() => makeDefault(id)}
          >
            <Star size={13} />
          </button>
        ) : null}
        <button type="button" className="icon-btn icon-btn--sm" aria-label={`Duplicate ${name}`} title="Duplicate" onClick={duplicate}>
          <Copy size={13} />
        </button>
        {kind === 'user' ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm icon-btn--danger"
            aria-label={`Delete ${name}`}
            title="Delete"
            disabled={first && last}
            onClick={remove}
          >
            <Trash2 size={13} />
          </button>
        ) : null}
      </span>
      <button
        type="button"
        className={cx('icon-btn icon-btn--sm settings-item__toggle', hidden && 'is-active')}
        aria-pressed={Boolean(hidden)}
        aria-label={hidden ? `Show ${name} in menus` : `Hide ${name} from menus`}
        title={hidden ? 'Hidden from menus: click to show' : 'Hide from menus'}
        onClick={() => toggleHidden(id)}
      >
        {hidden ? <EyeOff size={13} /> : <Eye size={13} />}
      </button>
    </li>
  );
});

// The first item has no divider. Keep the pitch in sync with settings.css.
const ROW_HEIGHT = 35;
// Chromium can paint the next scroll position before JS sees the event.
const OVERSCAN = 56;
const FAST_SCROLL_OVERSCAN = 132;

function rowOffset(index: number): number {
  return Math.max(0, index * ROW_HEIGHT - 1);
}

interface ProfileListProps {
  profiles: ProfileDefinition[];
  defaultProfile: string;
  selectedId?: string;
  onSelect: ProfileRowProps['onSelect'];
}

const ProfileList = memo(function ProfileList({ profiles, defaultProfile, selectedId, onSelect }: ProfileListProps) {
  const accessibility = useApp((state) => state.flags.accessibilitySupport);
  const windowed = profiles.length > WINDOW_THRESHOLD && !accessibility;
  const list = useRef<HTMLUListElement>(null);
  const [focusedId, setFocusedId] = useState<string | undefined>();
  const [range, setRange] = useState<IndexRange>(() => ({
    start: 0, end: Math.ceil(window.innerHeight / ROW_HEIGHT) + OVERSCAN,
  }));

  useLayoutEffect(() => {
    const element = list.current;
    const scroller = element?.closest<HTMLElement>('.settings-scroll');
    if (!windowed || !element || !scroller) return;

    let current: IndexRange | undefined;
    let overscan = OVERSCAN;
    function measure() {
      if (!element || !scroller || !scroller.clientHeight) return;
      const y = scroller.getBoundingClientRect().top - element.getBoundingClientRect().top;
      const first = Math.max(0, Math.floor((y + 1) / ROW_HEIGHT));
      const last = Math.max(first, Math.ceil((y + scroller.clientHeight + 1) / ROW_HEIGHT));
      // A thumb drag can traverse several thousand pixels per frame. Only
      // grow the margin after a jump outruns the original mounted rows.
      if (current && (first < current.start || last > current.end)) overscan = FAST_SCROLL_OVERSCAN;
      const next = planWindow(first, last, overscan, current);
      if (!next) return;
      current = next.range;
      if (next.jumped) flushSync(() => setRange(next.range));
      else setRange(next.range);
    }

    measure();
    scroller.addEventListener('scroll', measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    // Warning details above the list can move it without a scroll event.
    const content = element.closest('.settings-content');
    if (content) observer.observe(content);
    return () => {
      scroller.removeEventListener('scroll', measure);
      observer.disconnect();
    };
  }, [windowed]);

  const slots = useMemo(() => {
    const visible = new Map<string, number>();
    for (const profile of profiles) {
      if (!profile.hidden) visible.set(profile.id, visible.size);
      if (visible.size === 9) break;
    }
    return visible;
  }, [profiles]);

  const row = (profile: ProfileDefinition, index: number) => (
    <ProfileRow
      key={profile.id}
      id={profile.id}
      name={profile.name}
      icon={profile.icon}
      source={profile.source}
      hidden={profile.hidden}
      elevate={profile.elevate}
      isDefault={profile.id === defaultProfile}
      isSelected={profile.id === selectedId}
      first={index === 0}
      last={index === profiles.length - 1}
      slot={slots.get(profile.id)}
      position={windowed ? index + 1 : undefined}
      count={windowed ? profiles.length : undefined}
      onSelect={onSelect}
    />
  );

  // Keep the first/last Tab stops, the focused control and its neighbors
  // mounted. Track focus below the threshold too, including across Duplicate.
  const focused = windowed && focusedId ? profiles.findIndex((profile) => profile.id === focusedId) : -1;
  const selected = windowed && selectedId ? profiles.findIndex((profile) => profile.id === selectedId) : -1;
  const segments = windowed && buildSegments(profiles.length, [
    { start: 0, end: 1 },
    { start: profiles.length - 1, end: profiles.length },
    range,
    { start: focused - 1, end: focused + 2 },
    { start: selected, end: selected + 1 },
  ], rowOffset);
  return (
    <ul
      ref={list}
      className="settings-list settings-list--profiles"
      aria-label="Profiles"
      onFocus={(event) => setFocusedId(event.target.closest<HTMLElement>('[data-profile-id]')?.dataset.profileId)}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setFocusedId(undefined);
      }}
    >
      {segments
        ? segments.map((segment) => segment.kind === 'spacer'
          ? <li key={`\0space-${segment.start}`} className="settings-list__spacer" role="presentation" aria-hidden="true" style={{ height: segment.height }} />
          : row(profiles[segment.index], segment.index))
        : profiles.map(row)}
    </ul>
  );
});

export function ProfilesSection() {
  const settings = useApp((state) => state.settings);
  const { profiles, defaultProfile } = settings;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<'detect' | 'import' | null>(null);
  const selected = profiles.find((profile) => profile.id === selectedId) ?? profiles.find((profile) => profile.id === defaultProfile) ?? profiles[0];

  const detect = async () => {
    setBusy('detect');
    try {
      const { added, names, incomplete } = await bridge().redetectProfiles();
      const found = names.join(', ') + (added > names.length ? ` and ${added - names.length} more` : '');
      const notice = incomplete ? 'Some checks could not finish. Their saved profiles were kept.' : '';
      pushToast({
        tone: incomplete ? 'info' : 'success',
        title: added ? `Found ${added} new ${added === 1 ? 'shell' : 'shells'}` : incomplete ? 'Shell scan incomplete' : 'No new shells found',
        body: [found, notice].filter(Boolean).join('\n') || 'Missing shells were hidden. Your edits were kept.',
      });
    } catch (error) {
      pushToast({ tone: 'error', title: 'Could not detect shells', body: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(null);
    }
  };

  const importWt = async () => {
    setBusy('import');
    try {
      const { summary } = await bridge().importWindowsTerminal();
      pushToast({ tone: 'success', title: 'Imported from Windows Terminal', body: summary.length ? summary.join('\n') : 'Nothing new to import.', timeoutMs: 9000 });
    } catch (error) {
      pushToast({ tone: 'error', title: 'Could not import from Windows Terminal', body: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Group
        section="profiles"
        description="Order sets Ctrl+Shift+1…9 and the new-tab menu. Hidden profiles stay out of menus."
        actions={
          <>
            <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void detect()}>
              <RefreshCw size={13} className={cx(busy === 'detect' && 'settings-spin')} />
              Detect shells again
            </button>
            <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void importWt()}>
              <Download size={13} />
              Import from Windows Terminal
            </button>
          </>
        }
      >
        <ProfileList profiles={profiles} defaultProfile={defaultProfile} selectedId={selected?.id} onSelect={setSelectedId} />
        <AddProfile onAdded={setSelectedId} />
      </Group>

      {selected ? <ProfileEditor key={selected.id} profile={selected} settings={settings} isDefault={selected.id === defaultProfile} /> : null}
    </>
  );
}

// ---- Templates --------------------------------------------------------------------

function AddProfile({ onAdded }: { onAdded: (id: string) => void }) {
  const [pending, setPending] = useState<ProfileTemplateId | null>(null);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const template = PROFILE_TEMPLATES.find((entry) => entry.id === pending);

  const add = (id: ProfileTemplateId, text: string) => {
    const check = profileFromTemplate(id, text, []);
    if ('error' in check) {
      setError(check.error);
      return;
    }
    void updateSettings(({ profiles }) => {
      const result = profileFromTemplate(id, text, profiles.map((profile) => profile.id));
      if ('error' in result) return false;
      return { profileEdit: { op: 'insert', index: profiles.length, profile: result.profile } };
    }).then((saved) => {
      if (!saved || !saved.addedId) return;
      setPending(null);
      setInput('');
      setError(null);
      onAdded(saved.addedId);
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pending) add(pending, input);
  };

  if (template?.input) {
    return (
      <form className="settings-add settings-add--form" onSubmit={submit}>
        <label className="settings-add__label" htmlFor="settings-add-input">
          {template.label}: {template.input.label.toLowerCase()}
        </label>
        <input
          id="settings-add-input"
          className={cx('input input--mono', error && 'is-invalid')}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          value={input}
          placeholder={template.input.placeholder}
          aria-invalid={error ? true : undefined}
          onChange={(event) => {
            setInput(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setPending(null);
            }
          }}
        />
        <button type="submit" className="btn btn--primary btn--sm">
          Add
        </button>
        <button type="button" className="icon-btn icon-btn--sm" aria-label="Cancel" onClick={() => setPending(null)}>
          <X size={13} />
        </button>
        {error ? (
          <span className="settings-field-error" role="alert">
            {error}
          </span>
        ) : null}
      </form>
    );
  }

  return (
    <div className="settings-add" role="group" aria-label="Add a profile">
      <span className="settings-add__label">
        <Plus size={13} />
        Add
      </span>
      {PROFILE_TEMPLATES.map((entry) => (
        <button
          key={entry.id}
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => {
            if (entry.input) {
              setPending(entry.id);
              setInput('');
              setError(null);
            } else {
              add(entry.id, '');
            }
          }}
        >
          {entry.label}
          {entry.input ? '…' : ''}
        </button>
      ))}
    </div>
  );
}

// ---- Editor -----------------------------------------------------------------------

interface ProfileEditorProps {
  profile: ProfileDefinition;
  settings: LookoutSettings;
  isDefault: boolean;
}

function inheritLabel(value: string): string {
  return `Default (${value})`;
}

function ProfileEditor({ profile, settings, isDefault }: ProfileEditorProps) {
  const fonts = useInstalledFonts();
  const schemes = allSchemes(settings);
  const id = profile.id;
  const kind = profileKind(profile.source);
  const advice = profile.font?.face ? fontAdvice(profile.font.face, fonts) : null;
  const patch = (mutate: (entry: ProfileDefinition) => void) => patchProfile(id, mutate);
  const envErrors = (text: string) => parseEnvText(text).errors[0] ?? null;

  return (
    <>
      <Group section="profiles" title={`Edit “${profile.name}”`}>
        {kind === 'detected' ? (
          <div className="settings-banner">Detected automatically. Your edits are kept when shells are detected again.</div>
        ) : null}
        <Field label="Name">
          {(controlId) => (
            <TextField
              id={controlId}
              width={260}
              value={profile.name}
              validate={(value) => (value.trim() ? null : 'A name is required.')}
              onCommit={(value) => patch((entry) => { entry.name = value.trim(); })}
            />
          )}
        </Field>
        <Field label="Icon" description="An emoji, a Nerd Font glyph or one or two letters.">
          {(controlId) => (
            <TextField id={controlId} width={72} maxLength={8} value={profile.icon ?? ''} placeholder="🐧" onCommit={(value) => patch((entry) => setOptional(entry, 'icon', value.trim()))} />
          )}
        </Field>
        <Field label="Command line" description="%VAR% references expand when the shell starts.">
          {(controlId) => (
            <TextField
              id={controlId}
              mono
              width={340}
              value={profile.commandline}
              validate={(value) => (value.trim() ? null : 'A command line is required.')}
              onCommit={(value) => patch((entry) => { entry.commandline = value.trim(); })}
            />
          )}
        </Field>
        <Field label="Starting directory" description="Empty starts in your home folder. ~ and %VAR% are expanded.">
          {(controlId) => (
            <TextField
              id={controlId}
              mono
              width={340}
              value={profile.startingDirectory ?? ''}
              placeholder="~"
              onCommit={(value) => patch((entry) => setOptional(entry, 'startingDirectory', value.trim()))}
            />
          )}
        </Field>
        <Field label="Startup command" description="Typed into the shell once it is ready.">
          {(controlId) => (
            <TextField
              id={controlId}
              mono
              width={340}
              value={profile.startupCommand ?? ''}
              placeholder="e.g. conda activate dev"
              onCommit={(value) => patch((entry) => setOptional(entry, 'startupCommand', value.trim()))}
            />
          )}
        </Field>
        <Field label="Tab color">
          {(controlId) => <ColorField id={controlId} value={profile.tabColor} onCommit={(value) => patch((entry) => setOptional(entry, 'tabColor', value))} />}
        </Field>
      </Group>

      <Group section="profiles" title="Appearance overrides">
        <Field label="Color scheme">
          {(controlId) => (
            <SelectField
              id={controlId}
              width={220}
              value={profile.colorScheme ?? ''}
              options={[{ value: '', label: inheritLabel(settings.colorScheme) }, ...schemes.map((scheme) => ({ value: scheme.name, label: scheme.name }))]}
              onChange={(value) => void patch((entry) => setOptional(entry, 'colorScheme', value))}
            />
          )}
        </Field>
        <Field label="Font face" note={advice ? <div className="settings-note settings-note--warn">{advice.message}</div> : null}>
          {(controlId) => (
            <FontPicker
              id={controlId}
              allowEmpty
              fonts={fonts}
              value={profile.font?.face ?? ''}
              placeholder={inheritLabel(settings.font.face)}
              onCommit={(face) =>
                patch((entry) => {
                  const font = { ...entry.font };
                  setOptionalFont(font, 'face', face || undefined);
                  setFont(entry, font);
                })
              }
            />
          )}
        </Field>
        <Field label="Font size">
          {(controlId) => (
            <NumberField
              id={controlId}
              optional
              suffix="px"
              step={0.5}
              value={profile.font?.size}
              placeholder={String(settings.font.size)}
              min={SETTINGS_LIMITS.fontSize.min}
              max={SETTINGS_LIMITS.fontSize.max}
              onCommit={(size) =>
                patch((entry) => {
                  const font = { ...entry.font };
                  setOptionalFont(font, 'size', size);
                  setFont(entry, font);
                })
              }
            />
          )}
        </Field>
        <Field label="Cursor shape">
          {(controlId) => (
            <SelectField<'' | CursorStyle>
              id={controlId}
              width={160}
              value={profile.cursorStyle ?? ''}
              options={[
                { value: '', label: inheritLabel(settings.terminal.cursorStyle) },
                { value: 'bar', label: 'Bar' },
                { value: 'block', label: 'Block' },
                { value: 'underline', label: 'Underline' },
              ]}
              onChange={(value) => void patch((entry) => setOptional(entry, 'cursorStyle', value || undefined))}
            />
          )}
        </Field>
        <Field label="Cursor blink">
          {(controlId) => (
            <SelectField<'' | 'on' | 'off'>
              id={controlId}
              width={160}
              value={profile.cursorBlink === undefined ? '' : profile.cursorBlink ? 'on' : 'off'}
              options={[
                { value: '', label: inheritLabel(settings.terminal.cursorBlink ? 'on' : 'off') },
                { value: 'on', label: 'Blink' },
                { value: 'off', label: 'Steady' },
              ]}
              onChange={(value) => void patch((entry) => setOptional(entry, 'cursorBlink', value ? value === 'on' : undefined))}
            />
          )}
        </Field>
      </Group>

      <Group section="profiles" title="Behavior">
        <Field label="Shell integration" description="Tracks the folder and marks commands. Turn off for shells that misbehave with it.">
          {(controlId) => (
            <Switch
              id={controlId}
              checked={profile.shellIntegration !== false}
              onChange={(value) => void patch((entry) => setOptional(entry, 'shellIntegration', value ? undefined : false))}
            />
          )}
        </Field>
        <Field label="When the shell exits">
          {(controlId) => (
            <SelectField<'' | CloseOnExit>
              id={controlId}
              width={200}
              value={profile.closeOnExit ?? ''}
              options={[
                { value: '', label: inheritLabel(settings.terminal.closeOnExit) },
                { value: 'graceful', label: 'Close if it succeeded' },
                { value: 'always', label: 'Always close' },
                { value: 'never', label: 'Keep the pane open' },
              ]}
              onChange={(value) => void patch((entry) => setOptional(entry, 'closeOnExit', value || undefined))}
            />
          )}
        </Field>
        <Field label="Run as administrator" description="Opens in an elevated Lookout window after a UAC prompt.">
          {(controlId) => <Switch id={controlId} checked={Boolean(profile.elevate)} onChange={(value) => void patch((entry) => setOptional(entry, 'elevate', value || undefined))} />}
        </Field>
        {!isDefault ? (
          <Field label="Default profile" description="Used for new tabs and the lookout command.">
            <button type="button" className="btn btn--sm" onClick={() => makeDefault(id)}>
              Make default
            </button>
          </Field>
        ) : null}
      </Group>

      <Group section="profiles" title="Environment variables">
        <Field
          stacked
          label="Variables"
          description={
            <>
              One <span className="mono">KEY=VALUE</span> per line; <span className="mono">#</span> starts a comment. settings.json is plain text, so keep
              secrets out of it and load them from your secret store in the startup command instead.
            </>
          }
        >
          {(controlId) => (
            <TextField
              id={controlId}
              multiline
              rows={4}
              width="100%"
              value={formatEnvText(profile.env)}
              placeholder={'NODE_ENV=development\nPATH=%PATH%;C:\\tools'}
              validate={envErrors}
              onCommit={(text) =>
                patch((entry) => {
                  const { env } = parseEnvText(text);
                  if (Object.keys(env).length) entry.env = env;
                  else delete entry.env;
                })
              }
            />
          )}
        </Field>
      </Group>
    </>
  );
}

type FontOverride = NonNullable<ProfileDefinition['font']>;

function setOptionalFont<K extends keyof FontOverride>(font: FontOverride, key: K, value: FontOverride[K] | undefined): void {
  if (value === undefined) delete font[key];
  else font[key] = value;
}

function setFont(profile: ProfileDefinition, font: FontOverride): void {
  if (Object.keys(font).length) profile.font = font;
  else delete profile.font;
}

// ---- Color ------------------------------------------------------------------------

function ColorField({ id, value, onCommit }: { id: string; value: string | undefined; onCommit: (value: string | undefined) => unknown }) {
  const [draft, setDraft] = useState<string | null>(null);
  const { schedule, flush } = useDebouncedCommit<string | undefined>();
  const shown = draft ?? value ?? '';
  return (
    <span className="settings-inline">
      <input
        id={id}
        type="color"
        className="settings-color"
        value={/^#[\da-f]{6}$/i.test(shown) ? shown : '#f0883e'}
        onChange={(event) => {
          setDraft(event.target.value);
          schedule(event.target.value, onCommit);
        }}
        onBlur={() => void flush().then(() => setDraft(null))}
      />
      <span className="mono faint">{shown || 'None'}</span>
      {value ? (
        <button type="button" className="icon-btn icon-btn--sm" aria-label="Clear tab color" title="Clear" onClick={() => void onCommit(undefined)}>
          <X size={13} />
        </button>
      ) : null}
    </span>
  );
}
