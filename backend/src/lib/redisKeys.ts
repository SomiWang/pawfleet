export const REDIS_KEYS = {
  /** HASH: robotId -> RobotLive JSON */
  state: 'fleet:state',
  /** PUB/SUB: changed RobotLive[] (ingest -> every API instance) */
  stateChannel: 'fleet:state:updates',
  /** PUB/SUB: robot ids taken out of the fleet (string[]); every API instance drops them from its snapshot */
  removedChannel: 'fleet:removed',
  /** PUB/SUB: deduplicated robot events */
  eventsChannel: 'fleet:events',
  /** PUB/SUB: command status changes (CommandView) */
  commandsChannel: 'fleet:commands',
  /** PUB/SUB: new command, wake the dispatcher (no need to wait for the next scan) */
  commandsKick: 'fleet:commands:kick',
  /** PUB/SUB: config desired / reported changes (ConfigView) */
  configChannel: 'fleet:config',
} as const;
