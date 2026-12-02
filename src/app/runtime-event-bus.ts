import type { AccountId } from '../contracts/account.js';
import type { EmergencySource } from '../core/emergency-stop.js';

export type RuntimeBusEvent =
  | {
      readonly type: 'inbound_persisted';
      readonly accountId: AccountId;
      readonly eventIds: readonly string[];
      readonly source?: 'dm' | 'works' | 'official_sync' | 'push' | undefined;
      readonly at?: number | undefined;
    }
  | {
      readonly type: 'emergency_changed';
      readonly stopped: boolean;
      readonly accountId?: AccountId | undefined;
      readonly reason?: string | undefined;
      readonly source?: EmergencySource | undefined;
      readonly at?: number | undefined;
    }
  | {
      readonly type: 'account_config_changed';
      readonly accountId: AccountId;
      readonly scope?: 'collection' | 'policy' | 'tier' | 'status' | 'credentials' | undefined;
      readonly at?: number | undefined;
    }
  | {
      readonly type: 'scheduler_updated';
      readonly accountId?: AccountId | undefined;
      readonly reason?: string | undefined;
      readonly at?: number | undefined;
    };

export type RuntimeBusEventType = RuntimeBusEvent['type'];
export type RuntimeBusListener<T extends RuntimeBusEventType = RuntimeBusEventType> =
  (event: Extract<RuntimeBusEvent, { type: T }>) => void;
export type RuntimeBusAnyListener = (event: RuntimeBusEvent) => void;

/** 进程内轻量事件与急停总线；隔离单监听器异常，保障调度与状态广播稳定。 */
export class RuntimeEventBus {
  private readonly wildcardListeners = new Set<RuntimeBusAnyListener>();
  private readonly typedListeners = new Map<RuntimeBusEventType, Set<RuntimeBusAnyListener>>();

  on(listener: RuntimeBusAnyListener): () => void;
  on<T extends RuntimeBusEventType>(type: T, listener: RuntimeBusListener<T>): () => void;
  on<T extends RuntimeBusEventType>(
    typeOrListener: T | RuntimeBusAnyListener,
    maybeListener?: RuntimeBusListener<T>,
  ): () => void {
    if (typeof typeOrListener === 'function') {
      this.wildcardListeners.add(typeOrListener);
      return () => {
        this.wildcardListeners.delete(typeOrListener);
      };
    }
    const listener = maybeListener as RuntimeBusAnyListener;
    let bucket = this.typedListeners.get(typeOrListener);
    if (!bucket) {
      bucket = new Set();
      this.typedListeners.set(typeOrListener, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.typedListeners.get(typeOrListener);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.typedListeners.delete(typeOrListener);
    };
  }

  emit(event: RuntimeBusEvent): void {
    const typed = this.typedListeners.get(event.type);
    const snapshot: RuntimeBusAnyListener[] = [
      ...(typed ? [...typed] : []),
      ...this.wildcardListeners,
    ];
    for (const listener of snapshot) {
      try {
        listener(event);
      } catch {
        // 隔离单个监听器错误，不得中断其他监听器或调用方流程。
      }
    }
  }

  clear(type?: RuntimeBusEventType): void {
    if (type !== undefined) {
      this.typedListeners.delete(type);
      return;
    }
    this.typedListeners.clear();
    this.wildcardListeners.clear();
  }

  listenerCount(type?: RuntimeBusEventType): number {
    if (type !== undefined) {
      return (this.typedListeners.get(type)?.size ?? 0) + this.wildcardListeners.size;
    }
    let total = this.wildcardListeners.size;
    for (const bucket of this.typedListeners.values()) total += bucket.size;
    return total;
  }
}
