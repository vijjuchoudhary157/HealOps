import { useState, useEffect, useRef, useCallback } from 'react';

export const DEFAULT_CLOUD_REFRESH_SECONDS = 60;
export const DEFAULT_LOCAL_REFRESH_SECONDS = 10;
export const REFRESH_PREFERENCE_KEY = 'healops_refresh_interval';
export const REFRESH_PREFERENCE_EVENT = 'healops:refresh-interval-changed';
export const INCIDENTS_UPDATED_EVENT = 'healops:incidents-updated';

/**
 * Determine the active refresh interval in seconds from saved client preference
 * or environment-aware default (60s in cloud mode, 10s in local/Kubernetes).
 */
export function getEffectiveRefreshIntervalSeconds(environment) {
  try {
    const raw = localStorage.getItem(REFRESH_PREFERENCE_KEY);
    if (raw !== null && raw !== '') {
      const parsed = parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= 5) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage access failures in restricted environments
  }

  return environment === 'cloud'
    ? DEFAULT_CLOUD_REFRESH_SECONDS
    : DEFAULT_LOCAL_REFRESH_SECONDS;
}

/**
 * Notify active listeners (e.g. Sidebar badge, Dashboard) that incident counts changed.
 */
export function notifyIncidentsUpdated() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(INCIDENTS_UPDATED_EVENT));
  }
}

/**
 * Notify active polling hooks that the user changed refresh interval preferences.
 */
export function notifyRefreshPreferenceChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(REFRESH_PREFERENCE_EVENT));
  }
}

/**
 * Visibility-aware, overlap-safe polling hook.
 * - Executes once on mount without repeating when environment resolves.
 * - Pauses timer when document.visibilityState === 'hidden'.
 * - Prevents overlapping in-flight requests.
 * - Honors localStorage refresh preferences and environment defaults.
 */
export function useSmartPolling({ callback, environment = null, enabled = true }) {
  const callbackRef = useRef(callback);
  const inFlightRef = useRef(false);
  const initialRunDoneRef = useRef(false);
  const lastCompletedAtRef = useRef(0);
  const mountedRef = useRef(true);

  const [intervalSeconds, setIntervalSeconds] = useState(() =>
    getEffectiveRefreshIntervalSeconds(environment)
  );
  const [isPaused, setIsPaused] = useState(() =>
    typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false
  );

  useEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Recompute interval whenever environment resolves or user preference changes
  useEffect(() => {
    const syncInterval = () => {
      setIntervalSeconds(getEffectiveRefreshIntervalSeconds(environment));
    };

    syncInterval();

    const handleStorage = (e) => {
      if (e.key === REFRESH_PREFERENCE_KEY) {
        syncInterval();
      }
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener(REFRESH_PREFERENCE_EVENT, syncInterval);
    return () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener(REFRESH_PREFERENCE_EVENT, syncInterval);
    };
  }, [environment]);

  const runSafely = useCallback(async () => {
    if (!mountedRef.current || inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    try {
      await callbackRef.current();
    } finally {
      inFlightRef.current = false;
      lastCompletedAtRef.current = Date.now();
    }
  }, []);

  // Single initial fetch on mount
  useEffect(() => {
    if (!enabled) return;
    if (!initialRunDoneRef.current) {
      initialRunDoneRef.current = true;
      runSafely();
    }
  }, [enabled, runSafely]);

  // Scheduled polling + visibility pause/resume (starts once environment is known)
  useEffect(() => {
    if (!enabled || !environment) {
      return undefined;
    }

    const intervalMs = intervalSeconds * 1000;
    let timerId = null;

    const stopTimer = () => {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
    };

    const startTimer = () => {
      stopTimer();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        setIsPaused(true);
        return;
      }
      setIsPaused(false);
      timerId = setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          runSafely();
        }
      }, intervalMs);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        setIsPaused(true);
        stopTimer();
      } else {
        setIsPaused(false);
        const elapsed = Date.now() - lastCompletedAtRef.current;
        if (elapsed >= intervalMs) {
          runSafely();
        }
        startTimer();
      }
    };

    startTimer();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [enabled, environment, intervalSeconds, runSafely]);

  return {
    triggerRefresh: runSafely,
    intervalSeconds,
    intervalMs: intervalSeconds * 1000,
    isPaused,
  };
}
