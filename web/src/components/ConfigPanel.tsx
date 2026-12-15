import { useEffect, useState } from 'react';
import type { RobotConfig } from '@pawfleet/protocol';
import { configSync, type ConfigView } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

const FIELDS: Array<{ key: keyof RobotConfig; label: string; unit: string; step: number; min: number; max: number }> = [
  { key: 'patrolSpeed', label: 'Patrol speed', unit: 'm/s', step: 0.1, min: 0.1, max: 3 },
  { key: 'returnBatteryThreshold', label: 'Return battery', unit: '%', step: 1, min: 5, max: 80 },
  { key: 'telemetryIntervalMs', label: 'Report interval', unit: 'ms', step: 100, min: 200, max: 60000 },
];

const SYNC_LABEL = { synced: 'Synced', pending: 'Syncing', partially_rejected: 'Partly rejected' } as const;

export function ConfigPanel({
  robotId,
  config,
  upsertConfig,
}: {
  robotId: string;
  config: ConfigView | undefined;
  upsertConfig: (c: ConfigView) => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft({});
    setError(null);
    void api.getConfig(robotId).then(upsertConfig).catch(() => {});
  }, [robotId, upsertConfig]);

  if (!config) return null;
  const sync = configSync(config);

  const save = async () => {
    const patch: RobotConfig = {};
    for (const f of FIELDS) {
      const v = draft[f.key];
      if (v !== undefined && v !== '') patch[f.key] = Number(v);
    }
    if (Object.keys(patch).length === 0) return;
    setSaving(true);
    setError(null);
    try {
      upsertConfig(await api.updateConfig(robotId, patch));
      setDraft({});
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="config-panel">
      <h3>
        Config <span className={`chip sync-${sync}`}>{SYNC_LABEL[sync]}</span>
      </h3>
      <p className="muted small">
        Cloud v{config.desiredVersion} · applied on robot v{config.reportedVersion}
      </p>
      <table className="config-table">
        <thead>
          <tr>
            <th />
            <th>On robot</th>
            <th>Change to</th>
          </tr>
        </thead>
        <tbody>
          {FIELDS.map((f) => {
            const rejected = config.reportedRejected.includes(f.key);
            return (
              <tr key={f.key}>
                <th scope="row">{f.label}</th>
                <td className={rejected ? 'rejected' : ''}>
                  {config.reported[f.key] ?? '—'} {f.unit}
                  {rejected && <small> (rejected {String(config.desired[f.key])})</small>}
                </td>
                <td>
                  <input
                    type="number"
                    inputMode="decimal"
                    step={f.step}
                    min={f.min}
                    max={f.max}
                    placeholder={String(config.desired[f.key] ?? config.reported[f.key] ?? '')}
                    value={draft[f.key] ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                    aria-label={`${f.label} (${f.unit})`}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {error && <p className="error">{error}</p>}
      <button className="btn btn-primary" disabled={saving || Object.values(draft).every((v) => v === '')} onClick={() => void save()}>
        {saving ? 'Sending…' : 'Apply config'}
      </button>
    </div>
  );
}
