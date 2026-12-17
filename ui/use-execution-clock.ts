import {useCallback, useEffect, useState, useSyncExternalStore} from 'react';
import type {ExecutionClock} from './execution-clock';

const noClock = () => NaN;
export function useExecutionClock(clock: ExecutionClock | undefined, active: boolean) {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  useEffect(() => {
    const changed = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const subscribe = useCallback((listener: () => void) => active && visible && clock
    ? clock.subscribe(listener) : () => {}, [clock, active, visible]);
  const snap = clock?.snapshot || noClock;
  return {now: useSyncExternalStore(subscribe, snap, snap), visible};
}
