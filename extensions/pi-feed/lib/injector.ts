import type { Item } from "./db.ts";

export interface InjectorDeps {
  /**
   * 合并一条发送该批条目。返回 Promise 时,只有 resolve 后才标记 delivered;
   * reject = 丢弃该批内存队列(条目回 DB 保持 pending,由 poller 重拾)。
   */
  send(items: Item[]): Promise<void> | void;
  /** send resolve 后逐个标记 delivered(退避 next_due 由调用方计算) */
  markDelivered(items: Item[]): void;
  /**
   * 冲刷前复核条目当前状态:返回 false(已归档)的条目被丢弃,不进 send/markDelivered。
   * 关闭「入队 → 归档 → 迟到发送」竞态窗口。缺省恒可投递(单测无需接 DB)。
   */
  isDeliverable?(id: string): boolean;
}

export interface Injector {
  setIdle(idle: boolean): void;
  /** poll 入队(去重);空闲则立即合并全部发送 */
  poll(due: Item[]): Promise<void>;
  /** turn_end:空闲发全部,忙碌只发 high(steer 插下一轮) */
  onTurnEnd(): Promise<void>;
  /** agent_settled:残留 high + normal 合并发送(必空闲) */
  onSettled(): Promise<void>;
  queueSizes(): { high: number; normal: number };
}

export function createInjector(deps: InjectorDeps): Injector {
  let high: Item[] = [];
  let normal: Item[] = [];
  let idle = false;
  // 同一时刻只允许一次冲刷:并发冲刷会互相偷队列/重复发送
  let flushing: Promise<void> = Promise.resolve();

  function enqueue(items: Item[]): void {
    const seen = new Set([...high, ...normal].map((i) => i.id));
    for (const it of items) {
      if (seen.has(it.id)) continue; // 队列去重,防 poller 重复入队
      seen.add(it.id);
      (it.priority === "high" ? high : normal).push(it);
    }
  }

  // 冲刷前按当前状态过滤:已归档条目从队列丢弃(不再发送也不再标记)
  function deliverable(items: Item[]): Item[] {
    return deps.isDeliverable ? items.filter((i) => deps.isDeliverable!(i.id)) : items;
  }

  /**
   * 先清队列再发送:send 失败 → 该批已从内存丢弃,条目留 DB pending,下轮 poll 重入队。
   * 标记只在 send resolve 之后发生 —— 否则 send 失败时条目已被标 delivered,
   * 要等一个退避周期(10min)才会重投,消息实际丢失窗口远大于 30s。
   */
  async function flush(which: "all" | "high"): Promise<void> {
    const batch = deliverable(which === "all" ? [...high, ...normal] : [...high]);
    if (which === "all") {
      high = [];
      normal = [];
    } else {
      high = [];
    }
    if (batch.length === 0) return;
    await deps.send(batch);
    deps.markDelivered(batch);
  }

  /** 串行化冲刷,异常向调用方传播(扩展层接住并打日志) */
  function run(which: "all" | "high"): Promise<void> {
    flushing = flushing.then(
      () => flush(which),
      () => flush(which), // 上一次失败不阻塞后续冲刷
    );
    return flushing;
  }

  return {
    setIdle(v) {
      idle = v;
    },
    poll(due) {
      enqueue(due);
      return idle ? run("all") : Promise.resolve();
    },
    onTurnEnd() {
      return run(idle ? "all" : "high");
    },
    onSettled() {
      idle = true;
      return run("all");
    },
    queueSizes() {
      return { high: high.length, normal: normal.length };
    },
  };
}
