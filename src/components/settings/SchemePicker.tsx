import { Trash2 } from 'lucide-react';
import { memo, useMemo, useState } from 'react';

import { isLightScheme } from '../../shared/color-schemes';
import type { ColorScheme } from '../../shared/settings';
import { Segmented } from './controls';
import { cx } from './filter';
import { SCHEME_ANSI_KEYS } from './helpers';

type SchemeFilter = 'all' | 'dark' | 'light';

// One strip each for the normal and bright colors, with eight equal-width hard stops.
const SWATCH_ROWS = [SCHEME_ANSI_KEYS.slice(0, 8), SCHEME_ANSI_KEYS.slice(8)];

interface SchemePickerProps {
  schemes: readonly ColorScheme[];
  selected: string;
  /** Lowercased names of schemes defined in settings.json (deletable). */
  userSchemes: ReadonlySet<string>;
  onSelect: (name: string) => void;
  onDelete: (name: string) => void;
}

export function SchemePicker({ schemes, selected, userSchemes, onSelect, onDelete }: SchemePickerProps) {
  const [filter, setFilter] = useState<SchemeFilter>('all');
  const visible = useMemo(
    () => filter === 'all' ? schemes : schemes.filter((scheme) => (filter === 'light') === isLightScheme(scheme)),
    [schemes, filter],
  );
  const selectedKey = selected.toLowerCase();

  return (
    <div className="settings-schemes">
      <div className="settings-schemes__bar">
        <Segmented
          label="Show schemes"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'dark', label: 'Dark' },
            { value: 'light', label: 'Light' },
          ]}
        />
        <span className="faint">{visible.length} schemes</span>
      </div>
      <ul className="settings-schemes__grid" aria-label="Color schemes">
        {visible.map((scheme) => {
          const key = scheme.name.toLowerCase();
          return (
            <SchemeCard
              key={scheme.name}
              {...scheme}
              isSelected={key === selectedKey}
              isUser={userSchemes.has(key)}
              onSelect={onSelect}
              onDelete={onDelete}
            />
          );
        })}
      </ul>
    </div>
  );
}

interface SchemeCardProps extends ColorScheme, Pick<SchemePickerProps, 'onSelect' | 'onDelete'> {
  isSelected: boolean;
  isUser: boolean;
}

// Color values are scalar props so a new settings snapshot only redraws changed cards.
const SchemeCard = memo(function SchemeCard({ isSelected, isUser, onSelect, onDelete, ...scheme }: SchemeCardProps) {
  return (
    <li className="settings-scheme">
      <button
        type="button"
        className={cx('settings-scheme__card', isSelected && 'is-selected')}
        aria-pressed={isSelected}
        aria-label={`${scheme.name}${isSelected ? ' (current)' : ''}`}
        onClick={() => onSelect(scheme.name)}
      >
        <span className="settings-scheme__sample" style={{ background: scheme.background, color: scheme.foreground }} aria-hidden="true">
          <span style={{ color: scheme.green }}>❯</span> <span style={{ color: scheme.blue }}>~/src</span>{' '}
          <span style={{ color: scheme.purple }}>main</span> <span style={{ color: scheme.red }}>err</span>
          <span className="settings-scheme__cursor" style={{ background: scheme.cursorColor }} />
        </span>
        <span className="settings-scheme__swatches" aria-hidden="true">
          {SWATCH_ROWS.map((keys) => {
            const stops = keys.map((key, index) => `${scheme[key]} ${index * 12.5}% ${(index + 1) * 12.5}%`);
            return <span key={keys[0]} style={{ background: `linear-gradient(to right, ${stops.join(', ')})` }} />;
          })}
        </span>
        <span className="settings-scheme__name">
          <span className="truncate">{scheme.name}</span>
          {isUser ? <span className="settings-scheme__tag">custom</span> : null}
        </span>
      </button>
      {isUser ? (
        <button
          type="button"
          className="icon-btn icon-btn--sm icon-btn--danger settings-scheme__delete"
          aria-label={`Delete ${scheme.name}`}
          title="Delete scheme"
          onClick={() => onDelete(scheme.name)}
        >
          <Trash2 size={12} />
        </button>
      ) : null}
    </li>
  );
});
