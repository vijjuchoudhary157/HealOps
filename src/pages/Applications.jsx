import React, { useState, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { applicationsAPI, demoTargetAPI, systemAPI } from '../services/api';
import { useSmartPolling, notifyIncidentsUpdated } from '../utils/polling';
import {
  getAppStateMeta,
  formatShortTimestamp,
  formatRelativeTimestamp,
} from '../utils/monitoring';

export default function Applications() {
  const navigate = useNavigate();
  const inFlightRef = useRef(false);

  const [applications, setApplications] = useState([]);
  const [limits, setLimits] = useState({ per_user_max: 3, user_count: 0, manual_cooldown_seconds: 15 });
  const [monitoringEnabled, setMonitoringEnabled] = useState(true);
  const [scheduler, setScheduler] = useState(null);
  const [environment, setEnvironment] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState(null);
  const [busyAppId, setBusyAppId] = useState(null);

  // Add application modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formState, setFormState] = useState({
    name: '',
    target_url: '',
    description: '',
    expected_status: '200',
    response_time_threshold_ms: '2000',
    check_interval_minutes: '10',
    consecutive_failure_threshold: '2',
    is_demo_mode: false,
  });

  // Verification modal state
  const [verifyTargetApp, setVerifyTargetApp] = useState(null);
  const [demoSecretInput, setDemoSecretInput] = useState('');
  const [demoStatus, setDemoStatus] = useState(null);
  const [demoBusy, setDemoBusy] = useState(false);
  const [showDemoPanel, setShowDemoPanel] = useState(false);

  const loadApplications = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      setRefreshing(true);
      const [appsRes, sysRes, demoRes] = await Promise.allSettled([
        applicationsAPI.getAll(),
        systemAPI.getStatus(),
        demoTargetAPI.getStatus(),
      ]);

      if (appsRes.status === 'fulfilled' && appsRes.value) {
        setApplications(appsRes.value.applications || []);
        if (appsRes.value.limits) setLimits(appsRes.value.limits);
        setMonitoringEnabled(appsRes.value.monitoring_enabled_globally !== false);
        setScheduler(appsRes.value.scheduler || null);
        setError('');
      } else {
        setError(appsRes.reason?.message || 'Failed to load monitored applications');
      }

      if (sysRes.status === 'fulfilled' && sysRes.value?.environment) {
        setEnvironment(sysRes.value.environment);
      } else {
        setEnvironment((prev) => prev || 'unavailable');
      }

      if (demoRes.status === 'fulfilled' && demoRes.value) {
        setDemoStatus(demoRes.value);
      }
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const { triggerRefresh } = useSmartPolling({
    callback: loadApplications,
    environment: loading ? null : (environment || 'unavailable'),
  });

  const handleCreateApp = async (e) => {
    e.preventDefault();
    try {
      setSubmitting(true);
      setError('');
      const intervalNum = parseInt(formState.check_interval_minutes, 10);
      const res = await applicationsAPI.create({
        name: formState.name,
        target_url: formState.target_url,
        description: formState.description,
        expected_status: parseInt(formState.expected_status, 10) || 200,
        response_time_threshold_ms: parseInt(formState.response_time_threshold_ms, 10) || 2000,
        check_interval_minutes: intervalNum,
        consecutive_failure_threshold: parseInt(formState.consecutive_failure_threshold, 10) || 2,
        is_demo_mode: formState.is_demo_mode || intervalNum === 1,
      });

      setShowAddModal(false);
      setFormState({
        name: '',
        target_url: '',
        description: '',
        expected_status: '200',
        response_time_threshold_ms: '2000',
        check_interval_minutes: '10',
        consecutive_failure_threshold: '2',
        is_demo_mode: false,
      });
      setVerifyTargetApp(res.application);
      setFeedback({
        type: 'success',
        text: `Application "${res.application.name}" registered. Complete HTTPS ownership verification to activate checks.`,
      });
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Failed to register application');
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyApp = async (appId) => {
    try {
      setBusyAppId(appId);
      setError('');
      const res = await applicationsAPI.verify(appId);
      setFeedback({ type: 'success', text: res.message || 'Ownership verified over HTTPS.' });
      setVerifyTargetApp(null);
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Ownership verification failed');
    } finally {
      setBusyAppId(null);
    }
  };

  const handleCheckNow = async (appId) => {
    try {
      setBusyAppId(appId);
      setError('');
      const res = await applicationsAPI.checkNow(appId);
      const chk = res.check;
      const appName = res.application?.name || 'Application';
      const statusTxt = chk?.status_code ? `HTTP ${chk.status_code}` : (chk?.failure_type || 'Probe Failed');
      setFeedback({
        type: chk?.success && !chk?.failure_type ? 'success' : 'warning',
        text: `${appName}: ${statusTxt} in ${chk?.response_time_ms ?? 0}ms${
          res.incident_action && res.incident_action !== 'none'
            ? ` • Incident ${res.incident_action}`
            : ''
        }`,
      });
      notifyIncidentsUpdated();
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Manual health check failed');
    } finally {
      setBusyAppId(null);
    }
  };

  const handlePauseResume = async (app) => {
    try {
      setBusyAppId(app.id);
      setError('');
      if (app.is_enabled) {
        await applicationsAPI.pause(app.id);
        setFeedback({ type: 'info', text: `Paused monitoring for "${app.name}".` });
      } else {
        await applicationsAPI.resume(app.id);
        setFeedback({ type: 'success', text: `Resumed monitoring for "${app.name}".` });
      }
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Failed to update monitoring state');
    } finally {
      setBusyAppId(null);
    }
  };

  const handleDeleteApp = async (app) => {
    if (!window.confirm(`Delete monitored application "${app.name}" and its check history/private incidents?`)) {
      return;
    }
    try {
      setBusyAppId(app.id);
      setError('');
      await applicationsAPI.delete(app.id);
      notifyIncidentsUpdated();
      setFeedback({ type: 'info', text: `Deleted application "${app.name}".` });
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Failed to delete application');
    } finally {
      setBusyAppId(null);
    }
  };

  const handleDemoPublishToken = async (token) => {
    if (!demoSecretInput.trim()) {
      setError('Enter DEMO_CONTROL_SECRET to authorize controlled demo updates.');
      return;
    }
    try {
      setDemoBusy(true);
      setError('');
      await demoTargetAPI.control({ verification_token: token }, demoSecretInput.trim());
      setFeedback({
        type: 'success',
        text: 'Published verification token to /.well-known/healops-verification.txt on demo origin.',
      });
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Failed to authorize demo verification token');
    } finally {
      setDemoBusy(false);
    }
  };

  const handleDemoToggleStatus = async (nextStatus) => {
    if (!demoSecretInput.trim()) {
      setError('Enter DEMO_CONTROL_SECRET to control the isolated demo target.');
      return;
    }
    try {
      setDemoBusy(true);
      setError('');
      await demoTargetAPI.control(
        {
          status_code: nextStatus,
          reason:
            nextStatus === 503
              ? 'Deliberately induced HTTP 503 failure for controlled demonstration'
              : null,
        },
        demoSecretInput.trim()
      );
      setFeedback({
        type: nextStatus === 200 ? 'success' : 'warning',
        text: `Controlled demo target switched to HTTP ${nextStatus}.`,
      });
      await triggerRefresh();
    } catch (err) {
      setError(err.message || 'Failed to update controlled demo target state');
    } finally {
      setDemoBusy(false);
    }
  };

  const quotaFull = (limits.user_count || 0) >= (limits.per_user_max || 3);

  return (
    <div className="flex flex-col w-full gap-space-lg">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-space-md">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-space-sm flex-wrap">
            <span className="px-2 py-0.5 rounded font-label-code-sm text-label-code-sm bg-primary/15 text-primary uppercase font-bold tracking-wider">
              Application Monitoring MVP
            </span>
            <span className="px-2 py-0.5 rounded font-label-code-sm text-label-code-sm bg-surface-container-high text-secondary font-mono">
              {limits.user_count} / {limits.per_user_max} Apps Registered (Private)
            </span>
            <span className="px-2 py-0.5 rounded font-label-code-sm text-label-code-sm bg-surface-container text-outline">
              HTTPS Port 443 • SSRF-Protected
            </span>
          </div>
          <h1 className="font-headline-xl text-headline-xl text-on-surface tracking-tight">
            Monitored Applications
          </h1>
          <p className="font-body-md text-body-md text-on-surface-variant">
            Register verified public HTTPS websites or APIs for availability, latency, TLS, and automated incident monitoring.
          </p>
        </div>

        <div className="flex items-center gap-space-sm flex-wrap">
          <button
            onClick={() => setShowDemoPanel((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-surface-container-high hover:bg-surface-bright text-secondary font-label-code-sm text-label-code-sm transition-all"
          >
            <span className="material-symbols-outlined text-[16px]">science</span>
            <span>Demo Endpoint Control</span>
          </button>
          <button
            onClick={triggerRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-surface-container hover:bg-surface-container-high text-on-surface font-label-code-sm text-label-code-sm transition-all disabled:opacity-60"
          >
            <span className={`material-symbols-outlined text-[16px] text-secondary ${refreshing ? 'animate-spin' : ''}`}>
              refresh
            </span>
            <span>Refresh</span>
          </button>
          <button
            onClick={() => setShowAddModal(true)}
            disabled={quotaFull}
            title={quotaFull ? `Maximum ${limits.per_user_max} applications per user reached` : 'Register a new HTTPS endpoint'}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded bg-primary hover:bg-primary-container text-on-primary font-label-code-sm text-label-code-sm font-bold shadow-md transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="material-symbols-outlined text-[18px]">add</span>
            <span>Add Application</span>
          </button>
        </div>
      </div>

      {/* Scheduler Warning if Disabled */}
      {(!monitoringEnabled || scheduler?.enabled === false) && (
        <div className="p-3 rounded-lg bg-[#f59e0b]/15 border border-[#f59e0b]/30 text-[#f59e0b] flex items-center gap-2 font-body-sm">
          <span className="material-symbols-outlined text-[18px]">pause_circle</span>
          <span>Global background monitoring scheduler is currently disabled. On-demand verified checks remain available.</span>
        </div>
      )}

      {/* Controlled Demo Target Helper Panel */}
      {showDemoPanel && (
        <div className="p-space-md rounded-xl bg-surface-container-low border border-secondary/30 shadow-sm flex flex-col gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="font-headline-md text-headline-md text-on-surface font-semibold flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-secondary">science</span>
                <span>Controlled Demo Endpoint Control (Isolated Target)</span>
              </h2>
              <p className="font-body-sm text-body-sm text-on-surface-variant">
                Safely toggle the isolated <code className="font-mono text-secondary">/api/demo-target/health</code> endpoint between HTTP 200 and deliberate HTTP 503 without impacting HealOps core services.
              </p>
            </div>
            <span className={`px-2.5 py-1 rounded font-label-code-sm text-label-code-sm font-bold ${
              demoStatus?.simulated_status_code === 503
                ? 'bg-error-container/40 text-error'
                : 'bg-tertiary-container/30 text-tertiary'
            }`}>
              Current Demo State: HTTP {demoStatus?.simulated_status_code || 200}
            </span>
          </div>

          <div className="flex flex-col md:flex-row items-stretch md:items-center gap-3">
            <input
              type="password"
              value={demoSecretInput}
              onChange={(e) => setDemoSecretInput(e.target.value)}
              placeholder="Enter DEMO_CONTROL_SECRET (kept in memory only)"
              className="flex-1 h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-label-code-sm border border-outline-variant/40 outline-none focus:ring-1 focus:ring-secondary"
            />
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={demoBusy}
                onClick={() => handleDemoToggleStatus(503)}
                className="px-3 py-1.5 rounded bg-error-container/40 hover:bg-error-container/60 text-error font-label-code-sm font-bold transition-all disabled:opacity-50"
              >
                Induce HTTP 503 Failure
              </button>
              <button
                type="button"
                disabled={demoBusy}
                onClick={() => handleDemoToggleStatus(200)}
                className="px-3 py-1.5 rounded bg-tertiary-container/30 hover:bg-tertiary-container/50 text-tertiary font-label-code-sm font-bold transition-all disabled:opacity-50"
              >
                Restore HTTP 200
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Alerts / Feedback */}
      {error && (
        <div className="p-3 rounded-lg bg-error-container/30 border border-error/40 text-error flex items-center justify-between font-body-sm">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">error</span>
            <span>{error}</span>
          </div>
          <button onClick={() => setError('')} className="text-error">
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
      )}

      {feedback && (
        <div className={`p-3 rounded-lg border flex items-center justify-between font-body-sm ${
          feedback.type === 'success'
            ? 'bg-tertiary-container/25 border-tertiary/40 text-tertiary'
            : feedback.type === 'warning'
            ? 'bg-[#f59e0b]/15 border-[#f59e0b]/40 text-[#f59e0b]'
            : 'bg-secondary-container/20 border-secondary/30 text-secondary'
        }`}>
          <span>{feedback.text}</span>
          <button onClick={() => setFeedback(null)}>
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
      )}

      {/* Applications List */}
      <div className="bg-surface-container-low rounded-xl shadow-md overflow-hidden">
        {loading ? (
          <div className="flex flex-col items-center justify-center h-56 gap-2">
            <span className="material-symbols-outlined text-[36px] text-primary animate-spin">autorenew</span>
            <span className="font-label-code-sm text-on-surface-variant">Loading your monitored applications...</span>
          </div>
        ) : applications.length === 0 ? (
          <div className="flex flex-col items-center justify-center p-14 text-center gap-3">
            <span className="material-symbols-outlined text-[52px] text-outline">language</span>
            <h2 className="font-headline-md text-headline-md text-on-surface font-semibold">
              No Applications Registered Yet
            </h2>
            <p className="font-body-sm text-on-surface-variant max-w-lg">
              Register a public HTTPS website or API (up to {limits.per_user_max} per account) to measure genuine availability, HTTP response codes, TLS validity, and latency over time.
            </p>
            <button
              onClick={() => setShowAddModal(true)}
              className="mt-1 inline-flex items-center gap-1.5 px-4 py-2 rounded bg-primary text-on-primary font-label-code-sm font-bold shadow-md"
            >
              <span className="material-symbols-outlined text-[18px]">add</span>
              <span>Register First Application</span>
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-body-sm text-body-sm min-w-[1100px]">
              <thead className="bg-surface-container-lowest text-outline font-label-code-sm text-label-code-sm uppercase tracking-wider">
                <tr>
                  <th className="py-3 px-4">Application &amp; Target URL</th>
                  <th className="py-3 px-3">Health State</th>
                  <th className="py-3 px-3">HTTP Status</th>
                  <th className="py-3 px-3">Response Time</th>
                  <th className="py-3 px-3">Last Checked</th>
                  <th className="py-3 px-3">Next Scheduled</th>
                  <th className="py-3 px-4 text-right">Controls</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/15">
                {applications.map((app) => {
                  const meta = getAppStateMeta(app.display_state || app.current_state);
                  const isBusy = busyAppId === app.id;
                  return (
                    <tr key={app.id} className="hover:bg-surface-container/50 transition-colors">
                      <td className="py-3 px-4">
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-on-surface">{app.name}</span>
                            {app.is_demo_mode && (
                              <span className="px-1.5 py-0.2 rounded bg-secondary/15 text-secondary font-label-code-sm text-[10px] font-bold">
                                1m DEMO
                              </span>
                            )}
                          </div>
                          <span className="font-mono text-[12px] text-secondary truncate max-w-md" title={app.target_url}>
                            {app.target_url}
                          </span>
                          {app.description && (
                            <span className="text-[11px] text-on-surface-variant truncate max-w-md">{app.description}</span>
                          )}
                          {app.stale_reason && (
                            <span className="text-[11px] text-[#f59e0b]">{app.stale_reason}</span>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-3">
                        <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border font-label-code-sm text-label-code-sm font-semibold ${meta.badgeClass}`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`}></span>
                          {meta.label}
                        </span>
                        {app.last_failure_type && app.display_state !== 'healthy' && (
                          <div className="text-[11px] text-error font-mono mt-1">{app.last_failure_type}</div>
                        )}
                      </td>

                      <td className="py-3 px-3 font-mono font-semibold text-on-surface">
                        {app.last_status_code ? `HTTP ${app.last_status_code}` : '—'}
                        <div className="text-[11px] text-outline font-normal">
                          Expected: {app.expected_status}
                        </div>
                      </td>

                      <td className="py-3 px-3 font-mono">
                        <span className={
                          app.last_response_time_ms > app.response_time_threshold_ms
                            ? 'text-[#f59e0b] font-bold'
                            : 'text-on-surface font-semibold'
                        }>
                          {app.last_response_time_ms !== null && app.last_response_time_ms !== undefined
                            ? `${app.last_response_time_ms} ms`
                            : '—'}
                        </span>
                        <div className="text-[11px] text-outline">
                          Threshold: {app.response_time_threshold_ms} ms
                        </div>
                      </td>

                      <td className="py-3 px-3 font-label-code-sm text-on-surface-variant">
                        <div>{formatShortTimestamp(app.last_checked_at)}</div>
                        <div className="text-[11px] text-outline">{formatRelativeTimestamp(app.last_checked_at)}</div>
                      </td>

                      <td className="py-3 px-3 font-label-code-sm text-on-surface-variant">
                        {app.ownership_verified && app.is_enabled ? (
                          <>
                            <div>{formatShortTimestamp(app.next_check_at)}</div>
                            <div className="text-[11px] text-outline">Every {app.check_interval_minutes}m</div>
                          </>
                        ) : (
                          <span className="text-outline italic">
                            {app.ownership_verified ? 'Paused' : 'Verify first'}
                          </span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5 flex-wrap">
                          {!app.ownership_verified ? (
                            <button
                              onClick={() => setVerifyTargetApp(app)}
                              disabled={isBusy}
                              className="px-2.5 py-1 rounded bg-secondary/20 hover:bg-secondary/30 text-secondary font-label-code-sm font-bold flex items-center gap-1 transition-all"
                            >
                              <span className="material-symbols-outlined text-[15px]">verified_user</span>
                              <span>Verify</span>
                            </button>
                          ) : (
                            <>
                              <button
                                onClick={() => handleCheckNow(app.id)}
                                disabled={isBusy}
                                className="px-2.5 py-1 rounded bg-primary/20 hover:bg-primary/30 text-primary font-label-code-sm font-bold flex items-center gap-1 transition-all disabled:opacity-50"
                                title={`Run immediate check (${limits.manual_cooldown_seconds}s cooldown)`}
                              >
                                <span className={`material-symbols-outlined text-[15px] ${isBusy ? 'animate-spin' : ''}`}>
                                  {isBusy ? 'sync' : 'bolt'}
                                </span>
                                <span>Check Now</span>
                              </button>
                              <button
                                onClick={() => handlePauseResume(app)}
                                disabled={isBusy}
                                className="px-2 py-1 rounded bg-surface-container-high hover:bg-surface-bright text-on-surface-variant font-label-code-sm flex items-center gap-1 transition-all"
                              >
                                <span className="material-symbols-outlined text-[15px]">
                                  {app.is_enabled ? 'pause' : 'play_arrow'}
                                </span>
                                <span>{app.is_enabled ? 'Pause' : 'Resume'}</span>
                              </button>
                            </>
                          )}
                          <button
                            onClick={() => navigate(`/monitoring?appId=${app.id}`)}
                            className="p-1.5 rounded bg-surface-container hover:bg-surface-container-high text-secondary"
                            title="View Monitoring History"
                          >
                            <span className="material-symbols-outlined text-[16px]">monitoring</span>
                          </button>
                          <button
                            onClick={() => handleDeleteApp(app)}
                            disabled={isBusy}
                            className="p-1.5 rounded bg-surface-container hover:bg-error-container/30 text-outline hover:text-error"
                            title="Delete Application"
                          >
                            <span className="material-symbols-outlined text-[16px]">delete</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Add Application Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 overflow-y-auto">
          <div className="bg-surface-container-low border border-outline-variant/30 rounded-xl w-full max-w-xl p-space-lg shadow-2xl flex flex-col gap-space-md">
            <div className="flex items-center justify-between border-b border-outline-variant/20 pb-3">
              <h2 className="font-headline-md text-headline-md text-on-surface font-bold">
                Register Monitored HTTPS Application
              </h2>
              <button onClick={() => setShowAddModal(false)} className="text-outline hover:text-on-surface">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <form onSubmit={handleCreateApp} className="flex flex-col gap-3">
              <div>
                <label className="font-label-code-sm text-on-surface-variant block mb-1">Application Name *</label>
                <input
                  required
                  value={formState.name}
                  onChange={(e) => setFormState({ ...formState, name: e.target.value })}
                  placeholder="e.g. Controlled Demo Target or HealOps Public Web"
                  className="w-full h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-body-sm outline-none focus:ring-1 focus:ring-primary"
                />
              </div>

              <div>
                <label className="font-label-code-sm text-on-surface-variant block mb-1">
                  Public HTTPS URL (Port 443 Only) *
                </label>
                <input
                  required
                  type="url"
                  value={formState.target_url}
                  onChange={(e) => setFormState({ ...formState, target_url: e.target.value })}
                  placeholder="https://example.com/health"
                  className="w-full h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-mono text-[13px] outline-none focus:ring-1 focus:ring-primary"
                />
              </div>

              <div>
                <label className="font-label-code-sm text-on-surface-variant block mb-1">Optional Description</label>
                <input
                  value={formState.description}
                  onChange={(e) => setFormState({ ...formState, description: e.target.value })}
                  placeholder="Short operational note"
                  className="w-full h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-body-sm outline-none focus:ring-1 focus:ring-primary"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="font-label-code-sm text-on-surface-variant block mb-1">Expected HTTP Status</label>
                  <input
                    type="number"
                    min="100"
                    max="599"
                    value={formState.expected_status}
                    onChange={(e) => setFormState({ ...formState, expected_status: e.target.value })}
                    className="w-full h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-mono text-[13px]"
                  />
                </div>
                <div>
                  <label className="font-label-code-sm text-on-surface-variant block mb-1">Latency Threshold (ms)</label>
                  <input
                    type="number"
                    min="100"
                    max="30000"
                    value={formState.response_time_threshold_ms}
                    onChange={(e) => setFormState({ ...formState, response_time_threshold_ms: e.target.value })}
                    className="w-full h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-mono text-[13px]"
                  />
                </div>
                <div>
                  <label className="font-label-code-sm text-on-surface-variant block mb-1">Monitoring Interval</label>
                  <select
                    value={formState.check_interval_minutes}
                    onChange={(e) =>
                      setFormState({
                        ...formState,
                        check_interval_minutes: e.target.value,
                        is_demo_mode: e.target.value === '1',
                      })
                    }
                    className="w-full h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-label-code-sm"
                  >
                    <option value="1">1 min (Approved Demo Target Only • 24h TTL)</option>
                    <option value="5">5 min (Minimum Normal)</option>
                    <option value="10">10 min (Default)</option>
                    <option value="15">15 min</option>
                    <option value="30">30 min</option>
                    <option value="60">60 min</option>
                  </select>
                </div>
                <div>
                  <label className="font-label-code-sm text-on-surface-variant block mb-1">
                    Consecutive Failures Before Incident
                  </label>
                  <select
                    value={formState.consecutive_failure_threshold}
                    onChange={(e) => setFormState({ ...formState, consecutive_failure_threshold: e.target.value })}
                    className="w-full h-9 px-3 rounded bg-surface-container-lowest text-on-surface font-label-code-sm"
                  >
                    <option value="1">1 failure (Immediate / Demo)</option>
                    <option value="2">2 failures (Default)</option>
                    <option value="3">3 failures</option>
                  </select>
                </div>
              </div>

              <div className="p-2.5 rounded bg-surface-container-lowest border border-outline-variant/30 text-[12px] text-on-surface-variant">
                After registration, you will prove control of the HTTPS origin by hosting a verification token at{' '}
                <code className="font-mono text-secondary">/.well-known/healops-verification.txt</code>.
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 rounded bg-surface-container text-on-surface font-label-code-sm"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 rounded bg-primary text-on-primary font-label-code-sm font-bold disabled:opacity-60"
                >
                  {submitting ? 'Registering...' : 'Register Application'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Ownership Verification Modal */}
      {verifyTargetApp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 overflow-y-auto">
          <div className="bg-surface-container-low border border-outline-variant/30 rounded-xl w-full max-w-xl p-space-lg shadow-2xl flex flex-col gap-space-md">
            <div className="flex items-center justify-between border-b border-outline-variant/20 pb-3">
              <h2 className="font-headline-md text-headline-md text-on-surface font-bold">
                Verify Domain Ownership — {verifyTargetApp.name}
              </h2>
              <button onClick={() => setVerifyTargetApp(null)} className="text-outline hover:text-on-surface">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <div className="flex flex-col gap-3 font-body-sm text-on-surface-variant">
              <p>
                Host the exact verification token below as plain text at:
              </p>
              <div className="p-2.5 rounded bg-surface-container-lowest font-mono text-[12px] text-secondary break-all">
                {verifyTargetApp.origin}/.well-known/healops-verification.txt
              </div>

              <div className="flex items-center justify-between gap-2 p-2.5 rounded bg-surface-container-lowest border border-outline-variant/30">
                <code className="font-mono text-[12px] text-on-surface break-all">
                  {verifyTargetApp.verification_token}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(verifyTargetApp.verification_token);
                    setFeedback({ type: 'info', text: 'Verification token copied to clipboard.' });
                  }}
                  className="px-2 py-1 rounded bg-surface-container-high text-secondary font-label-code-sm shrink-0"
                >
                  Copy
                </button>
              </div>

              {verifyTargetApp.target_url?.includes('/api/demo-target/') && (
                <div className="p-3 rounded bg-secondary/10 border border-secondary/30 flex flex-col gap-2">
                  <span className="font-label-code-sm font-bold text-secondary">
                    Controlled Demo Target Option
                  </span>
                  <p className="text-[12px]">
                    If verifying the built-in demo target on this backend, enter <code className="font-mono">DEMO_CONTROL_SECRET</code> to authorize publishing this verification token to <code className="font-mono">/.well-known/healops-verification.txt</code>:
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={demoSecretInput}
                      onChange={(e) => setDemoSecretInput(e.target.value)}
                      placeholder="Enter DEMO_CONTROL_SECRET"
                      className="flex-1 h-8 px-2.5 rounded bg-surface-container-lowest text-on-surface font-label-code-sm outline-none"
                    />
                    <button
                      type="button"
                      disabled={demoBusy}
                      onClick={() => handleDemoPublishToken(verifyTargetApp.verification_token)}
                      className="px-3 py-1 rounded bg-secondary/25 text-secondary font-label-code-sm font-bold"
                    >
                      {demoBusy ? 'Publishing...' : 'Publish Token'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-outline-variant/20">
              <button
                type="button"
                onClick={() => setVerifyTargetApp(null)}
                className="px-4 py-2 rounded bg-surface-container text-on-surface font-label-code-sm"
              >
                Close
              </button>
              <button
                type="button"
                disabled={busyAppId === verifyTargetApp.id}
                onClick={() => handleVerifyApp(verifyTargetApp.id)}
                className="px-4 py-2 rounded bg-primary text-on-primary font-label-code-sm font-bold disabled:opacity-50"
              >
                {busyAppId === verifyTargetApp.id ? 'Verifying Over HTTPS...' : 'Verify Ownership'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
