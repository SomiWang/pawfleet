import { useEffect, useState } from 'react';
import type { CommandView } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

/** 全隊急停：按一次進入確認狀態，5 秒內再按一次才送出（不用瀏覽器的 confirm 對話框） */
export function FleetEstop({ upsertCommands }: { upsertCommands: (list: CommandView[]) => void }) {
  const [armed, setArmed] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 5000);
    return () => window.clearTimeout(t);
  }, [armed]);

  useEffect(() => {
    if (!result) return;
    const t = window.setTimeout(() => setResult(null), 4000);
    return () => window.clearTimeout(t);
  }, [result]);

  const fire = async () => {
    setArmed(false);
    try {
      const list = await api.fleetEstop();
      upsertCommands(list);
      setResult(`已對 ${list.length} 台送出急停`);
    } catch (err) {
      setResult(`失敗：${(err as Error).message}`);
    }
  };

  return (
    <div className="fleet-estop">
      {result && <span className="muted small">{result}</span>}
      {armed ? (
        <>
          <button className="btn btn-estop small" onClick={() => void fire()}>
            確定全隊急停
          </button>
          <button className="btn small" onClick={() => setArmed(false)}>
            取消
          </button>
        </>
      ) : (
        <button className="btn btn-estop-outline small" onClick={() => setArmed(true)}>
          全隊急停
        </button>
      )}
    </div>
  );
}
