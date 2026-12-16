/** 重投退避表(分钟), 之后恒 480(8h), 无限重投直到归档 */
export const RETRY_DELAYS_MIN = [10, 20, 40, 80, 160, 480];

export function nextDelayMs(retryCount: number): number {
  return RETRY_DELAYS_MIN[Math.min(retryCount, RETRY_DELAYS_MIN.length - 1)] * 60_000;
}

/** 第 retryCount 次投递后的下次到期时刻 */
export function nextDueAt(now: number, retryCount: number): number {
  return now + nextDelayMs(retryCount);
}
