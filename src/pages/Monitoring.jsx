import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { applicationsAPI, monitoringAPI, systemAPI } from '../services/api';
import { useSmartPolling, notifyIncidentsUpdated } from '../utils/polling';
import {
  getAppStateMeta,
  formatShortTimestamp,
  formatRelativeTimestamp,
} from '../utils/monitoring';

export default function Monitoring() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const inFlightRef = useRef(false);

  const [applications, setApplications] = useState([]);
  const [selectedAppId, setSelectedAppId] = useState(null);
  const [selectedApp, setSelectedApp] = useState(null);
  const [checks, setChecks] = useState([]);
  const [summary, setSummary] = useState(null);
  const [incidents, setIncidents] = useState([]);
  const [scheduler, setScheduler] = useState(null);
  const [environment, setEnvironment] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);
  const [error, setError] = useState('');

  const loadMonitoringData = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      setRefreshing(true);
      const [overviewRes, sysRes] = await Promise.allSettled([
        monitoringAPI.getOverview(),
        systemAPI.getStatus(),
      ]);

      if (sysRes.status === 'fulfilled' && sysRes.value?.environment) {
        setEnvironment(sysRes.value.environment);
      } else {
        setEnvironment((prev) => prev || 'unavailable');
      }

      if (overviewRes.status !== 'fulfilled' || !overviewRes.value) {
        setError(overviewRes.reason?.message || 'Failed to load monitoring overview');
        return;
      }

      const ov = overviewRes.value;
      const appList = ov.applications || [];
      setApplications(appList);
      setScheduler(ov.scheduler || null);
      setError('');

      const paramId = parseInt(searchParams.get('appId') || '', 10);
      const targetId =
        Number.isFinite(paramId) && appList.some((a) => a.id === paramId)
          ? paramId
          : appList[0]?.id || null;

      setSelectedAppId(targetId);

      if (targetId) {
        if (targetId !== paramId) {
          setSearchParams({ appId: String(targetId) }, { replace: true });
        }
        const detail = await applicationsAPI.getChecks(targetId, 40);
        const enrichedMatch = appList.find((a) => a.id === targetId) || detail.application;
        setSelectedApp(enrichedMatch);
        setChecks(detail.checks || []);
        setSummary(detail.summary || null);
        setIncidents(detail.incidents || []);
      } else {
        setSelectedApp(null);
        setChecks([]);
        setSummary(null);
        setIncidents([]);
      }
    } catch (err) {
      setError(err.message || 'Failed to load monitoring history');
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, [searchParams, setSearchParams]);

  const { triggerRefresh, intervalSeconds, isPaused } = useSmartPolling({
    callback: loadMonitoringData,
    environment: loading ? null : (environment || 'unavailable'),
  });

  useEffect(() => {
    const paramId = parseInt(searchParams.get('appId') || '', 10);
    if (Number.isFinite(paramId) && paramId !== selectedAppId) {
      loadMonitoringData();
    }
  }, [searchParams, selectedAppId, loadMonitoringData]);

  const handleSelectApp = (idStr) => {
    const id = parseInt(idStr, 10);
    if (Number.isFinite(id)) {
      setSearchParams({ appId: String(id) });
    }
  };

  const handleCheckNow = async () => {
    if (!selectedAppId) return;
    try {
      setCheckingNow(true);
      setError('');
      await applicationsAPI.checkNow(selectedAppId);
      notifyIncidentsUpdated();
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Manual check failed');
    } finally {
      setCheckingNow(false);
    }
  };

  const handleIncidentStatus = async (incidentId, nextStatus) => {
    try {
      await monitoringAPI.updateIncidentStatus(incidentId, nextStatus);
      notifyIncidentsUpdated();
      await triggerRefresh();
    } catch (err) {
      setError(err.message || `Failed to mark incident as ${nextStatus}`);
    }
  };

  const orderedChecks = [...checks].reverse();
  const maxLatencyMs = orderedChecks.reduce(
    (max, c) => Math.max(max, Number(c.response_time_ms) || 0),
    selectedApp?.response_time_threshold_ms || 500
  );
  const meta = selectedApp ? getAppStateMeta(selectedApp.display_state || selectedApp.current_state) : null;

  return (
    <div className="flex flex-col w-full gap-space-lg">
      {/* Header */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-space-md">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-space-sm flex-wrap">
            <span className="px-2 py-0.5 rounded font-label-code-sm text-label-code-sm bg-secondary/15 text-secondary uppercase font-bold tracking-wider">
              HTTP Availability &amp; Latency History
            </span>
            <span className="font-label-code-sm text-on-surface-variant">
              {isPaused ? 'Auto-refresh paused (hidden)' : `Poll: ${intervalSeconds}s`}
            </span>
            {scheduler && (
              <span className="font-label-code-sm text-outline">
                • Daily Checks: {scheduler.daily_checks_count}/{scheduler.daily_checks_limit}
              </span>
            )}
          </div>
          <h1 className="font-headline-xl text-headline-xl text-on-surface tracking-tight">
            Application Monitoring
          </h1>
          <p className="font-body-md text-body-md text-on-surface-variant">
            Measured HTTP probes, availability rates, response latencies, and automated incident recovery history (7-day retention).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-space-sm">
          <div className="flex items-center gap-2 bg-surface-container px-3 py-1.5 rounded border border-outline-variant/30">
            <span className="font-label-code-sm text-outline">Application:</span>
            <select
              value={selectedAppId || ''}
              onChange={(e) => handleSelectApp(e.target.value)}
              className="bg-transparent text-on-surface font-label-code-md outline-none cursor-pointer"
            >
              {applications.length === 0 && <option value="">No applications registered</option>}
              {applications.map((app) => (
                <option key={app.id} value={app.id} className="bg-surface-container-high">
                  {app.name}
                </option>
              ))}
            </select>
          </div>

          {selectedApp?.ownership_verified && (
            <button
              onClick={handleCheckNow}
              disabled={checkingNow}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-primary text-on-primary font-label-code-sm font-bold shadow-sm disabled:opacity-50"
            >
              <span className={`material-symbols-outlined text-[16px] ${checkingNow ? 'animate-spin' : ''}`}>
                {checkingNow ? 'sync' : 'bolt'}
              </span>
              <span>Check Now</span>
            </button>
          )}

          <button
            onClick={triggerRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-surface-container-high hover:bg-surface-bright text-on-surface font-label-code-sm"
          >
            <span className={`material-symbols-outlined text-[16px] text-secondary ${refreshing ? 'animate-spin' : ''}`}>
              refresh
            </span>
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-error-container/30 border border-error/40 text-error flex items-center justify-between font-body-sm">
          <span>{error}</span>
          <button onClick={() => setError('')}>
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center justify-center h-64 gap-2">
          <span className="material-symbols-outlined text-[40px] text-primary animate-spin">autorenew</span>
          <span className="font-label-code-sm text-on-surface-variant">Loading monitoring telemetry...</span>
        </div>
      ) : !selectedApp ? (
        <div className="p-14 bg-surface-container-low rounded-xl text-center flex flex-col items-center gap-3">
          <span className="material-symbols-outlined text-[52px] text-outline">monitoring</span>
          <h2 className="font-headline-md text-headline-md text-on-surface font-semibold">
            No Monitored Application Selected
          </h2>
          <p className="font-body-sm text-on-surface-variant max-w-md">
            Register and verify a public HTTPS endpoint on the Applications page to begin collecting real availability and latency metrics.
          </p>
          <button
            onClick={() => navigate('/applications')}
            className="px-4 py-2 rounded bg-primary text-on-primary font-label-code-sm font-bold"
          >
            Go to Applications
          </button>
        </div>
      ) : (
        <>
          {/* Selected App Summary KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-space-md">
            <div className="p-space-md rounded-xl bg-surface-container-low shadow-sm">
              <span className="font-label-code-sm text-outline uppercase">Current State</span>
              <div className="mt-2">
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border font-label-code-sm font-bold ${meta.badgeClass}`}>
                  <span className={`w-2 h-2 rounded-full ${meta.dotClass}`}></span>
                  {meta.label}
                </span>
              </div>
              <p className="text-[11px] text-on-surface-variant mt-2 truncate" title={selectedApp.target_url}>
                {selectedApp.target_url}
              </p>
            </div>

            <div className="p-space-md rounded-xl bg-surface-container-low shadow-sm">
              <span className="font-label-code-sm text-outline uppercase">Availability (7d)</span>
              <div className="mt-1 font-label-code-lg text-[26px] font-bold text-tertiary">
                {summary?.availability_percent !== null && summary?.availability_percent !== undefined
                  ? `${summary.availability_percent}%`
                  : 'N/A'}
              </div>
              <p className="text-[11px] text-on-surface-variant">
                {summary?.total_checks > 0
                  ? `${summary.healthy_checks + summary.degraded_checks} / ${summary.total_checks} passing`
                  : 'No checks recorded yet'}
              </p>
            </div>

            <div className="p-space-md rounded-xl bg-surface-container-low shadow-sm">
              <span className="font-label-code-sm text-outline uppercase">Avg Response Time</span>
              <div className="mt-1 font-label-code-lg text-[26px] font-bold text-secondary">
                {summary?.avg_response_time_ms !== null && summary?.avg_response_time_ms !== undefined
                  ? `${summary.avg_response_time_ms} ms`
                  : 'N/A'}
              </div>
              <p className="text-[11px] text-on-surface-variant">
                Threshold: {selectedApp.response_time_threshold_ms} ms
              </p>
            </div>

            <div className="p-space-md rounded-xl bg-surface-container-low shadow-sm" title={selectedApp.last_failure_message || ''}>
              <span className="font-label-code-sm text-outline uppercase">Last Observed Failure</span>
              <div className="mt-1 font-label-code-md font-bold text-on-surface flex items-center gap-1.5 flex-wrap">
                <span>
                  {selectedApp.last_failure_type ||
                    (selectedApp.last_observed_failure_at ? 'Failure Recorded' : 'None Recorded')}
                </span>
                {selectedApp.last_failure_type && selectedApp.display_state === 'healthy' && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-tertiary-container/30 text-tertiary">
                    Recovered
                  </span>
                )}
              </div>
              <p className="text-[11px] text-on-surface-variant truncate">
                {formatShortTimestamp(selectedApp.last_observed_failure_at)}
              </p>
            </div>

            <div className="p-space-md rounded-xl bg-surface-container-low shadow-sm">
              <span className="font-label-code-sm text-outline uppercase">Scheduler Status</span>
              <div className="mt-1 font-label-code-md font-bold text-on-surface capitalize">
                {scheduler?.last_run_status || 'Never Scheduled'}
              </div>
              <p className="text-[11px] text-on-surface-variant">
                Last run: {formatRelativeTimestamp(scheduler?.last_run_completed_at) || 'None'}
              </p>
            </div>
          </div>

          {/* Availability & Response Time History Visual */}
          <div className="p-space-lg rounded-xl bg-surface-container-low shadow-sm flex flex-col gap-space-md">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <h2 className="font-headline-md text-headline-md text-on-surface font-semibold">
                  Availability &amp; Response Latency History
                </h2>
                <p className="font-body-sm text-on-surface-variant">
                  Measured HTTPS probe latency and status across the latest {orderedChecks.length} check(s)
                </p>
              </div>
              <div className="flex items-center gap-3 font-label-code-sm text-[11px] text-on-surface-variant">
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-tertiary"></span> Healthy</span>
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-[#f59e0b]"></span> Slow / Degraded</span>
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-error"></span> Down / Error</span>
              </div>
            </div>

            {orderedChecks.length === 0 ? (
              <div className="p-8 rounded bg-surface-container-lowest text-center text-on-surface-variant font-body-sm italic">
                Insufficient data to plot response history. Verify domain ownership and click Check Now to record actual measurements.
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {/* Availability status strip */}
                <div className="flex items-center gap-1 bg-surface-container-lowest p-2 rounded">
                  {orderedChecks.map((chk) => {
                    const barColor = !chk.success
                      ? 'bg-error'
                      : chk.failure_type === 'HighResponseTime'
                      ? 'bg-[#f59e0b]'
                      : 'bg-tertiary';
                    return (
                      <div
                        key={`avail-${chk.id}`}
                        className={`h-6 flex-1 rounded-sm ${barColor} transition-all`}
                        title={`${formatShortTimestamp(chk.checked_at)} • ${
                          chk.status_code ? `HTTP ${chk.status_code}` : chk.failure_type
                        } (${chk.response_time_ms ?? 0}ms)`}
                      />
                    );
                  })}
                </div>

                {/* Response time bar graph */}
                <div className="h-36 bg-surface-container-lowest rounded p-3 flex items-end gap-1.5 border border-outline-variant/20">
                  {orderedChecks.map((chk) => {
                    const ms = Number(chk.response_time_ms) || 0;
                    const heightPct = Math.max(8, Math.min(100, Math.round((ms / maxLatencyMs) * 100)));
                    const barColor = !chk.success
                      ? 'bg-error'
                      : chk.failure_type === 'HighResponseTime'
                      ? 'bg-[#f59e0b]'
                      : 'bg-secondary';
                    return (
                      <div
                        key={`lat-${chk.id}`}
                        className="flex-1 h-full flex flex-col justify-end items-center group"
                        title={`${formatShortTimestamp(chk.checked_at)} • ${ms}ms (${
                          chk.status_code ? `HTTP ${chk.status_code}` : chk.failure_type
                        })`}
                      >
                        <div className={`w-full rounded-t ${barColor} opacity-85 group-hover:opacity-100`} style={{ height: `${heightPct}%` }} />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Two Columns: Recent Checks + Application Incidents */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-space-lg">
            {/* Recent Check Results */}
            <div className="xl:col-span-7 bg-surface-container-low rounded-xl p-space-md shadow-sm flex flex-col gap-3">
              <h2 className="font-headline-md text-headline-md text-on-surface font-semibold">
                Recent Check Measurements
              </h2>
              {checks.length === 0 ? (
                <div className="p-6 text-center text-outline italic font-body-sm">
                  No monitoring checks recorded yet for this application.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left font-label-code-sm text-label-code-sm">
                    <thead className="bg-surface-container-lowest text-outline uppercase">
                      <tr>
                        <th className="py-2 px-3">Timestamp</th>
                        <th className="py-2 px-3">Source</th>
                        <th className="py-2 px-3">Status</th>
                        <th className="py-2 px-3">Latency</th>
                        <th className="py-2 px-3">Outcome</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-outline-variant/15">
                      {checks.slice(0, 15).map((chk) => (
                        <tr key={chk.id} className="hover:bg-surface-container/50">
                          <td className="py-2 px-3 text-on-surface-variant whitespace-nowrap">
                            {formatShortTimestamp(chk.checked_at)}
                          </td>
                          <td className="py-2 px-3 uppercase text-outline">{chk.triggered_by}</td>
                          <td className="py-2 px-3 font-mono font-semibold text-on-surface">
                            {chk.status_code ? `HTTP ${chk.status_code}` : '—'}
                          </td>
                          <td className="py-2 px-3 font-mono text-secondary">
                            {chk.response_time_ms !== null && chk.response_time_ms !== undefined
                              ? `${chk.response_time_ms} ms`
                              : '—'}
                          </td>
                          <td className="py-2 px-3">
                            {chk.success && !chk.failure_type ? (
                              <span className="text-tertiary font-semibold">Healthy</span>
                            ) : (
                              <span className={chk.failure_type === 'HighResponseTime' ? 'text-[#f59e0b]' : 'text-error'}>
                                {chk.failure_type || 'Failed'}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Application-Linked Incidents */}
            <div className="xl:col-span-5 bg-surface-container-low rounded-xl p-space-md shadow-sm flex flex-col gap-3">
              <h2 className="font-headline-md text-headline-md text-on-surface font-semibold">
                Application Incidents &amp; Recovery
              </h2>
              {incidents.length === 0 ? (
                <div className="p-6 text-center text-outline italic font-body-sm">
                  No monitoring incidents triggered for this application.
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {incidents.map((inc) => (
                    <div key={inc.id} className="p-3 rounded bg-surface-container-lowest border border-outline-variant/20 flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-label-code-sm font-bold text-primary">
                          #INC-{inc.id} • {inc.alertname}
                        </span>
                        <span className={`px-2 py-0.5 rounded font-label-code-sm uppercase font-bold ${
                          inc.status === 'firing'
                            ? 'bg-error-container/40 text-error'
                            : inc.status === 'acknowledged'
                            ? 'bg-[#f59e0b]/20 text-[#f59e0b]'
                            : 'bg-tertiary-container/30 text-tertiary'
                        }`}>
                          {inc.status}
                        </span>
                      </div>
                      <p className="font-body-sm text-[12px] text-on-surface-variant">{inc.summary}</p>
                      <div className="text-[11px] text-outline flex flex-wrap gap-x-3 gap-y-1">
                        <span>First seen: {formatShortTimestamp(inc.first_seen_at)}</span>
                        <span>Last seen: {formatShortTimestamp(inc.last_seen_at)}</span>
                        {inc.resolved_at && (
                          <span className="text-tertiary font-semibold">
                            Recovered: {formatShortTimestamp(inc.resolved_at)}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 pt-1 flex-wrap">
                        {inc.status === 'firing' && (
                          <button
                            onClick={() => handleIncidentStatus(inc.id, 'acknowledged')}
                            className="px-2 py-0.5 rounded bg-[#f59e0b]/15 text-[#f59e0b] font-label-code-sm font-semibold"
                          >
                            Acknowledge
                          </button>
                        )}
                        {inc.status !== 'resolved' && (
                          <button
                            onClick={() => handleIncidentStatus(inc.id, 'resolved')}
                            className="px-2 py-0.5 rounded bg-tertiary-container/30 text-tertiary font-label-code-sm font-semibold"
                          >
                            Resolve
                          </button>
                        )}
                        <button
                          onClick={() => navigate(`/ai-analysis?source=monitoring&incidentId=${inc.id}`)}
                          className="px-2 py-0.5 rounded bg-primary/15 text-primary font-label-code-sm font-semibold"
                        >
                          Evidence RCA
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
