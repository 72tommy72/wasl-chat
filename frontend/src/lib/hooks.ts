'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from './api';
import { ensureUser } from './chat';
import { useStore } from './store';

export function useAsync<T>(task: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const version = useRef(0);
  const run = useRef(task);
  run.current = task;
  const reload = useCallback(async () => {
    const mine = ++version.current;
    setLoading(true);
    try {
      const result = await run.current();
      if (mine === version.current) {
        setData(result);
        setError(undefined);
      }
    } catch (e) {
      if (mine === version.current) setError(errorText(e));
    } finally {
      if (mine === version.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => {
      version.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, loading, reload, setData };
}

export function useDebounced<T>(value: T, delay = 300): T {
  const [current, setCurrent] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setCurrent(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return current;
}

/** Display name for any user id, fetched when unknown. */
export function useNameOf(): (id: string, you?: string) => string {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  return useCallback(
    (id: string, you = 'You') => {
      if (id === meId) return you;
      const user = users[id];
      if (user) return user.displayName;
      queueMicrotask(() => ensureUser(id));
      return 'Someone';
    },
    [users, meId],
  );
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

export const useIsDesktop = (): boolean => useMediaQuery('(min-width: 768px)');
