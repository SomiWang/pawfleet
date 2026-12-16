import { useEffect, useMemo, useState } from 'react';
import { FleetMap, missionRoute } from './components/FleetMap.tsx';
import { StatsBar } from './components/StatsBar.tsx';
import { RobotList } from './components/RobotList.tsx';
import { RobotDetail } from './components/RobotDetail.tsx';
import { EventFeed } from './components/EventFeed.tsx';
import { FleetActions } from './components/FleetActions.tsx';
import { MissionPanel, type Draft } from './components/MissionPanel.tsx';
import { DemoControls } from './components/DemoControls.tsx';
import { Architecture } from './components/Architecture.tsx';
import { AiGateway } from './components/AiGateway.tsx';
import { useMissions } from './useMissions.ts';
import { useFleet, useNow } from './useFleet.ts';
import { displayState, type DisplayState } from './stateStyle.ts';

type View = 'fleet' | 'architecture' | 'ai-gateway';
const viewFromHash = (): View =>
  location.hash === '#architecture' ? 'architecture' : location.hash === '#ai-gateway' ? 'ai-gateway' : 'fleet';

/** Top-level page, kept in the URL hash so #architecture can be linked directly */
function useView(): View {
  const [view, setView] = useState<View>(viewFromHash);
  useEffect(() => {
    const on = () => setView(viewFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return view;
}

export function App() {
  const view = useView();
  const fleet = useFleet();
  const now = useNow(1000);
  const serverNow = now + fleet.clockOffset;
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<DisplayState | null>(null);
  const [query, setQuery] = useState('');
  const [showRoutes, setShowRoutes] = useState(true);
  const [tab, setTab] = useState<'robots' | 'missions' | 'events'>('robots');
  const { missions, reload: reloadMissions } = useMissions();
  const [openMission, setOpenMission] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const planning = tab === 'missions' && draft !== null && !selected;
  const previewMission = tab === 'missions' && !selected ? missions.find((m) => m.id === openMission) ?? null : null;
  const [viewFloor, setViewFloor] = useState(1);
  const [blocked, setBlocked] = useState<string | null>(null);
  // The map follows whatever is in focus: the route being drawn, the selected robot (also when it takes an elevator), or the previewed mission
  const selectedFloor = selected ? fleet.live.get(selected)?.floor : undefined;
  const floor = planning ? draft.floor : viewFloor;
  useEffect(() => {
    if (selectedFloor) setViewFloor(selectedFloor);
  }, [selected, selectedFloor]);
  useEffect(() => {
    if (previewMission) setViewFloor(previewMission.floor);
  }, [previewMission?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!blocked) return;
    const t = window.setTimeout(() => setBlocked(null), 2500);
    return () => window.clearTimeout(t);
  }, [blocked]);
  const chooseFloor = (f: number) => {
    setViewFloor(f);
    if (planning && draft.waypoints.length === 0) setDraft({ ...draft, floor: f });
  };

  const robots = useMemo(() => [...fleet.live.values()], [fleet.live]);
  const perFloor = useMemo(() => {
    const m = new Map<number, number>();
    for (const r of robots) if (r.online) m.set(r.floor ?? 1, (m.get(r.floor ?? 1) ?? 0) + 1);
    return m;
  }, [robots]);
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
  const openTab = (t: typeof tab) => {
    setSelected(null);
    setTab(t);
  };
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
        <nav className="views">
          <a href="#fleet" aria-current={view === 'fleet' ? 'page' : undefined}>
            Fleet
          </a>
          <a href="#architecture" aria-current={view === 'architecture' ? 'page' : undefined}>
            Architecture
          </a>
          <a href="#ai-gateway" aria-current={view === 'ai-gateway' ? 'page' : undefined}>
            AI Gateway
          </a>
        </nav>
        <div className="topbar-right">
          <FleetActions upsertCommands={fleet.upsertCommands} />
          <span className={`conn conn-${fleet.conn}`} role="status">
            {fleet.conn === 'open' ? 'Live' : fleet.conn === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
        </div>
      </header>

      {view === 'architecture' || view === 'ai-gateway' ? (
        <main className="arch-page">{view === 'architecture' ? <Architecture /> : <AiGateway />}</main>
      ) : (
      <>
      <StatsBar robots={robots} serverNow={serverNow} filter={filter} onFilter={setFilter} />

      <main className="layout">
        <section className="map-panel">
          {fleet.site ? (
            <FleetMap
              site={fleet.site}
              floor={floor}
              robots={visible}
              live={fleet.live}
              info={fleet.info}
              missions={missions}
              selected={selected}
              onSelect={setSelected}
              serverNow={serverNow}
              showRoutes={showRoutes}
              preview={previewMission}
              planning={
                planning
                  ? {
                      ...draft,
                      onAdd: (p) => setDraft((d) => (d && d.waypoints.length < 100 ? { ...d, waypoints: [...d.waypoints, p] } : d)),
                      onBlocked: (p) => setBlocked(`(${p.x}, ${p.y}) is a wall, a rack or outside the floor`),
                    }
                  : null
              }
            />
          ) : (
            <div className="map-placeholder">Loading floor plan…</div>
          )}
          <div className="map-footer">
            {fleet.site && (
              <div className="floor-switch" role="group" aria-label="Floor">
                {fleet.site.floors.map((f) => (
                  <button
                    key={f.id}
                    aria-pressed={floor === f.id}
                    disabled={planning && draft.waypoints.length > 0 && draft.floor !== f.id}
                    onClick={() => chooseFloor(f.id)}
                  >
                    {f.name} <span className="badge">{perFloor.get(f.id) ?? 0}</span>
                  </button>
                ))}
              </div>
            )}
            <label className="map-toggle">
              <input type="checkbox" checked={showRoutes} onChange={(e) => setShowRoutes(e.target.checked)} /> Show patrol routes
            </label>
            {planning && !blocked && <span className="muted small">Planning on {fleet.site?.floors.find((f) => f.id === floor)?.name}: click the map to add waypoints</span>}
            {blocked && <span className="error">{blocked}</span>}
          </div>
          <DemoControls />
        </section>

        <aside className="side-panel">
          {/* The tabs stay visible while a robot is open, so Missions is always one click away */}
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={!selectedRobot && tab === 'robots'} onClick={() => openTab('robots')}>
              Robots <span className="badge">{visible.length}</span>
            </button>
            <button role="tab" aria-selected={!selectedRobot && tab === 'missions'} onClick={() => openTab('missions')}>
              Missions <span className="badge">{missions.length}</span>
            </button>
            <button role="tab" aria-selected={!selectedRobot && tab === 'events'} onClick={() => openTab('events')}>
              Events
            </button>
          </div>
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
              mission={fleet.site ? missionRoute(selectedRobot.missionId, missions, fleet.site) : null}
            />
          ) : (
            <>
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
              ) : tab === 'missions' ? (
                <MissionPanel
                  missions={missions}
                  reload={reloadMissions}
                  live={fleet.live}
                  info={fleet.info}
                  serverNow={serverNow}
                  upsertCommands={fleet.upsertCommands}
                  openId={openMission}
                  setOpenId={setOpenMission}
                  draft={draft}
                  setDraft={setDraft}
                  floor={floor}
                  floorName={(id) => fleet.site?.floors.find((f) => f.id === id)?.name ?? `${id}F`}
                  onSelectRobot={setSelected}
                />
              ) : (
                <EventFeed events={fleet.events} info={fleet.info} onSelect={setSelected} />
              )}
            </>
          )}
        </aside>
      </main>
      </>
      )}
    </div>
  );
}
