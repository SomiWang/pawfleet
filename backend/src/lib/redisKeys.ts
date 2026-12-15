export const REDIS_KEYS = {
  /** HASH：robotId → RobotLive JSON */
  state: 'fleet:state',
  /** PUB/SUB：有變動的 RobotLive[]（ingest → 所有 API 實例） */
  stateChannel: 'fleet:state:updates',
  /** PUB/SUB：去重後的機器人事件 */
  eventsChannel: 'fleet:events',
  /** PUB/SUB：指令狀態變動（CommandView） */
  commandsChannel: 'fleet:commands',
  /** PUB/SUB：有新指令，叫醒派送器（不用等下一輪掃描） */
  commandsKick: 'fleet:commands:kick',
  /** PUB/SUB：參數 desired／reported 變動（ConfigView） */
  configChannel: 'fleet:config',
} as const;
