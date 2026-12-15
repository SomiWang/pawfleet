export const REDIS_KEYS = {
  /** HASH：robotId → RobotLive JSON */
  state: 'fleet:state',
  /** PUB/SUB：有變動的 RobotLive[]（ingest → 所有 API 實例） */
  stateChannel: 'fleet:state:updates',
  /** PUB/SUB：去重後的機器人事件 */
  eventsChannel: 'fleet:events',
} as const;
