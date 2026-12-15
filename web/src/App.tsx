import { useMemo, useState } from 'react';
import { FleetMap } from './components/FleetMap.tsx';
import { StatsBar } from './components/StatsBar.tsx';
import { RobotList } from './components/RobotList.tsx';
import { RobotDetail } from './components/RobotDetail.tsx';
import { EventFeed } from './components/EventFeed.tsx';
import { FleetEstop } from './components/FleetEstop.tsx';
import { useFleet, useNow } from './useFleet.ts';
import { displayState, type DisplayState } from './stateStyle.ts';

export function App() {
  const fleet = useFleet();
  const now = useNow(1000);
  const serverNow = now + fleet.clockOffset;
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<DisplayState | null>(null);
  const [query, setQuery] = useState('');
  const [showRoutes, setShowRoutes] = useState(true);
  const [tab, setTab] = useState<'robots' | 'events'>('robots');

  const robots = useMemo(() => [...fleet.live.values()], [fleet.live]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return robots.filter((r) => {
      if (filter && displayState(r, serverNow) !== filter) return false;
      if (!q) return true;
      const name = fleet.info.get(r.id)?.name ?? '';
      return r.id.includes(q) || name.toLowerCase().includes(q);
    });
  }, [robots, filter, query, serverNow, fleet.info]);

  const selectedRobot = selected ? fleet.live.get(selected) : undefined;
  const selectedEvents = useMemo(
    () => fleet.events.filter((e) => e.robotId === selected).slice(0, 20),
    [fleet.events, selected],
  );

  return (
    <div className="app">
      <header className="topbar">
        <h1>
          PawFleet <span className="muted">· {fleet.site?.site.name ?? 'Loading'}</span>
        </h1>
        <div className="topbar-right">
          <FleetEstop upsertCommands={fleet.upsertCommands} />
          <span className={`conn conn-${fleet.conn}`} role="status">
            {fleet.conn === 'open' ? 'Live' : fleet.conn === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
        </div>
      </header>

      <StatsBar robots={robots} serverNow={serverNow} filter={filter} onFilter={setFilter} />

      <main className="layout">
        <section className="map-panel">
          {fleet.site ? (
            <FleetMap
              site={fleet.site}
              robots={visible}
              info={fleet.info}
              selected={selected}
              onSelect={setSelected}
              serverNow={serverNow}
              showRoutes={showRoutes}
            />
          ) : (
            <div className="map-placeholder">Loading floor plan…</div>
          )}
          <label className="map-toggle">
            <input type="checkbox" checked={showRoutes} onChange={(e) => setShowRoutes(e.target.checked)} /> Show patrol routes
          </label>
        </section>

        <aside className="side-panel">
          {selectedRobot ? (
            <RobotDetail
              robot={selectedRobot}
              info={fleet.info.get(selectedRobot.id)}
              events={selectedEvents}
              serverNow={serverNow}
              onClose={() => setSelected(null)}
              commands={fleet.commands}
              config={fleet.configs.get(selectedRobot.id)}
              upsertCommands={fleet.upsertCommands}
              upsertConfig={fleet.upsertConfig}
            />
          ) : (
            <>
              <div className="tabs" role="tablist">
                <button role="tab" aria-selected={tab === 'robots'} onClick={() => setTab('robots')}>
                  Robots <span className="badge">{visible.length}</span>
                </button>
                <button role="tab" aria-selected={tab === 'events'} onClick={() => setTab('events')}>
                  Events
                </button>
              </div>
              {tab === 'robots' ? (
                <>
                  <input
                    className="search"
                    type="search"
                    placeholder="Search name or ID"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <RobotList robots={visible} info={fleet.info} serverNow={serverNow} selected={selected} onSelect={setSelected} />
                </>
              ) : (
                <EventFeed events={fleet.events} info={fleet.info} onSelect={setSelected} />
              )}
            </>
          )}
        </aside>
      </main>
    </div>
  );
}
