import { useCallback, useEffect, useState } from 'react';
import type { MissionView } from '@pawfleet/protocol/api';
import { api } from './api.ts';

/** Saved patrol missions; reloaded after every change made from this browser */
export function useMissions() {
  const [missions, setMissions] = useState<MissionView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setMissions(await api.listMissions());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { missions, error, reload };
}
