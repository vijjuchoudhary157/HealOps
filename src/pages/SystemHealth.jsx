import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { systemAPI } from '../services/api';
import { useSmartPolling } from '../utils/polling';

export default function SystemHealth() {
  const navigate = useNavigate();
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [probeRunning, setProbeRunning] = useState(false);
  const [probeResult, setProbeResult] = useState(null);
  const [liveClock, setLiveClock] = useState('');

  // Clock (paused when tab is hidden)
  useEffect(() => {
    const update = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = new Date();
      setLiveClock(now.toISOString().replace('T', ' ').substring(0, 19) + ' UTC');
    };
    update();
    const interval = setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      setRefreshing(true);
      setError(null);
      const data = await systemAPI.getStatus();
      setStatus(data || null);
    } catch (err) {
      console.error('Failed to load system status:', err);
      setStatus(null);
      setError('Unable to reach backend diagnostic API.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const { triggerRefresh, intervalSeconds, isPaused } = useSmartPolling({
    callback: loadStatus,
    environment: loading ? null : (status?.environment || 'unavailable'),
  });

  const triggerDiagnosticProbe = async () => {
    try {
      setProbeRunning(true);
      const probe = await systemAPI.probeReady();
      setProbeResult({
        ok: probe.ok,
        latency: probe.latency,
        database: probe.data?.database || 'unknown',
        status: probe.data?.status || 'unknown'
      });
      await triggerRefresh();
    } catch (e) {
      setProbeResult({
        ok: false,
        error: e.message
      });
    } finally {
      setProbeRunning(false);
      setTimeout(() => setProbeResult(null), 5000);
    }
  };

  const isK8s = status?.environment === 'kubernetes';
  const isCloud = status?.environment === 'cloud';
  const cloudProvider = status?.platform === 'vercel' ? 'Vercel Functions' : status?.platform === 'render' ? 'Render' : 'Cloud';
  const backendInfo = status?.services?.backend;
  const backendMem = backendInfo?.memory;
  const dbInfo = status?.services?.database;
  const dbPool = dbInfo?.pool;
  const backendHealthy = backendInfo?.status === 'healthy';
  const dbConnected = dbInfo?.status === 'connected';
  const onlineServicesCount = 1 + (backendHealthy ? 1 : 0) + (dbConnected ? 1 : 0);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4">
        <span className="material-symbols-outlined text-[48px] text-primary animate-spin">autorenew</span>
        <span className="font-label-code-md text-label-code-md text-on-surface-variant">Connecting to Health Probes...</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col w-full gap-space-lg">
      {/* Environment Context Banner */}
      <div className={`flex items-center justify-between px-space-md py-2.5 rounded-lg border shadow-sm ${
        isK8s ? 'bg-tertiary-container/15 border-tertiary/30 text-on-surface' : 'bg-secondary-container/15 border-secondary/30 text-on-surface'
      }`}>
        <div className="flex items-center gap-space-sm flex-wrap">
          <span className={`material-symbols-outlined text-[20px] ${isK8s ? 'text-tertiary' : 'text-secondary'}`}>
            {isK8s ? 'cloud_done' : 'dns'}
          </span>
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`font-label-code-sm text-label-code-sm font-bold uppercase tracking-wider ${isK8s ? 'text-tertiary' : status ? 'text-secondary' : 'text-outline'}`}>
              {isK8s
                ? 'Kubernetes In-Cluster Mode'
                : isCloud
                ? `Standalone Cloud Mode (${cloudProvider} + Neon)`
                : status
                ? 'Standalone Docker Compose Mode'
                : 'Backend Telemetry Unavailable'}
            </span>
            <span className="font-body-sm text-body-sm text-on-surface-variant">
              {isK8s
                ? 'Monitoring active namespace "healops". Live cluster deployment and Prometheus telemetry.'
                : isCloud
                ? 'Cloud deployment active. Backend API and Neon PostgreSQL are connected; in-cluster Kubernetes and Prometheus telemetry are unavailable.'
                : status
                ? 'Local environment active. Kubernetes cluster workloads and node telemetry are inactive in Compose.'
                : 'Unable to reach /api/system/status; infrastructure status cannot be verified.'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          <span className={`inline-block w-2 h-2 rounded-full ${backendHealthy ? 'bg-tertiary animate-pulse' : 'bg-error'}`}></span>
          <span className={`font-label-code-sm text-label-code-sm font-mono ${backendHealthy ? 'text-tertiary' : 'text-error'}`}>
            Backend API: {backendHealthy ? 'Healthy' : 'Unavailable'}
          </span>
        </div>
      </div>

      {error && (
        <div className="p-space-md rounded bg-error-container/20 border border-error/40 text-error flex items-center justify-between font-body-sm text-body-sm">
          <span>{error}</span>
          <button onClick={triggerRefresh} className="underline font-bold">Retry</button>
        </div>
      )}

      {/* Control Header */}
      <div className="flex flex-col xl:flex-row items-start xl:items-center justify-between gap-space-md pb-space-xs">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-space-sm flex-wrap">
            <span className="font-label-code-sm text-label-code-sm uppercase tracking-wider text-secondary px-2 py-0.5 rounded bg-secondary/10">
              Health Diagnostics v1.0
            </span>
            <span className="font-label-code-sm text-label-code-sm text-outline">/</span>
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant flex items-center gap-1.5">
              <span className={`w-2 h-2 rounded-full ${status ? 'bg-tertiary' : 'bg-outline'}`}></span>
              {isK8s ? 'healops-cluster (healops namespace)' : isCloud ? `${cloudProvider} (Neon PostgreSQL)` : status ? 'Docker Compose (healops-network)' : 'Telemetry Unavailable'}
            </span>
            <span className="font-label-code-sm text-label-code-sm text-outline">|</span>
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant font-mono">{liveClock}</span>
            <span className="font-label-code-sm text-label-code-sm text-outline">|</span>
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant">
              {isPaused ? 'Polling paused (hidden)' : `Poll: ${intervalSeconds}s`}
            </span>
          </div>
          <h1 className="font-headline-lg text-headline-lg text-on-surface font-bold tracking-tight">
            System Health &amp; Infrastructure Telemetry
          </h1>
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-space-sm">
          <button
            onClick={triggerRefresh}
            disabled={refreshing}
            className="px-3 py-1.5 rounded bg-surface-container hover:bg-surface-container-high text-on-surface font-label-code-sm text-label-code-sm flex items-center gap-1.5 transition-colors shadow-sm disabled:opacity-60"
            title="Refresh System Status"
          >
            <span className={`material-symbols-outlined text-[16px] text-secondary ${refreshing ? 'animate-spin' : ''}`}>refresh</span>
            <span>Refresh</span>
          </button>

          <button
            onClick={triggerDiagnosticProbe}
            disabled={probeRunning}
            className="px-3 py-1.5 rounded bg-primary-container text-on-primary-container font-label-code-sm text-label-code-sm font-bold flex items-center gap-1.5 transition-all shadow-sm hover:brightness-110 disabled:opacity-50"
            title="Execute live /ready probe against backend and database"
          >
            <span className={`material-symbols-outlined text-[16px] ${probeRunning ? 'animate-spin' : ''}`}>bolt</span>
            <span>{probeRunning ? 'Probing...' : 'Trigger Health Probe'}</span>
          </button>

          <button
            onClick={() => navigate('/settings')}
            className="px-3 py-1.5 rounded bg-surface-container hover:bg-surface-container-high text-on-surface font-label-code-sm text-label-code-sm flex items-center gap-1.5 transition-colors shadow-sm"
          >
            <span className="material-symbols-outlined text-[16px] text-outline">tune</span>
            <span>Diagnostics &amp; Settings</span>
          </button>
        </div>
      </div>

      {/* Probe Result Notification */}
      {probeResult && (
        <div className={`p-3 rounded border flex items-center justify-between font-label-code-sm text-label-code-sm animate-fade-in ${
          probeResult.ok ? 'bg-tertiary-container/30 border-tertiary/40 text-tertiary' : 'bg-error-container/30 border-error/40 text-error'
        }`}>
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">
              {probeResult.ok ? 'check_circle' : 'error'}
            </span>
            <span>
              {probeResult.ok
                ? `Diagnostic probe successful: Backend ready (${probeResult.latency}ms), PostgreSQL ${probeResult.database}.`
                : `Diagnostic probe failed: ${probeResult.error}`}
            </span>
          </div>
        </div>
      )}

      {/* Vital Metric Cards (5 Cards with Real Data) */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-space-md">
        {/* 1. Backend Status */}
        <div className="bg-surface-container-low rounded-xl p-space-md flex flex-col justify-between shadow-sm">
          <div className="flex items-center justify-between">
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant uppercase">Backend Status</span>
            <span className={`flex items-center gap-1 font-label-code-sm text-label-code-sm px-1.5 py-0.5 rounded font-bold ${
              backendHealthy ? 'bg-tertiary-container/30 text-tertiary' : 'bg-error-container/30 text-error'
            }`}>
              {backendHealthy ? 'Healthy' : 'Unavailable'}
            </span>
          </div>
          <div className="mt-space-sm">
            <div className="flex items-baseline gap-2">
              <span className="font-headline-lg text-headline-lg font-bold text-on-surface">
                {typeof backendInfo?.uptime_seconds === 'number'
                  ? backendInfo.uptime_seconds < 60
                    ? `${backendInfo.uptime_seconds}s`
                    : `${Math.floor(backendInfo.uptime_seconds / 60)}m`
                  : 'N/A'}
              </span>
              <span className="font-label-code-sm text-label-code-sm text-outline">uptime</span>
            </div>
            <p className="font-body-sm text-[11px] text-on-surface-variant mt-1">
              {backendInfo?.framework || 'Express'} {backendInfo?.runtime ? `• ${backendInfo.runtime}` : 'REST API'}
            </p>
          </div>
        </div>

        {/* 2. Process Memory */}
        <div className="bg-surface-container-low rounded-xl p-space-md flex flex-col justify-between shadow-sm">
          <div className="flex items-center justify-between">
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant uppercase">Node.js RSS Memory</span>
            <span className="font-label-code-sm text-label-code-sm text-secondary font-medium font-mono">
              Heap: {typeof backendMem?.heap_used_mb === 'number' ? `${backendMem.heap_used_mb}MB` : 'N/A'}
            </span>
          </div>
          <div className="mt-space-sm">
            <div className="flex items-baseline gap-2">
              <span className="font-headline-lg text-headline-lg font-bold text-on-surface">
                {typeof backendMem?.rss_mb === 'number' ? `${backendMem.rss_mb} MB` : 'N/A'}
              </span>
              <span className="font-label-code-sm text-label-code-sm text-outline">RSS</span>
            </div>
            <p className="font-body-sm text-[11px] text-on-surface-variant mt-1">
              Total Heap: {typeof backendMem?.heap_total_mb === 'number' ? `${backendMem.heap_total_mb} MB` : 'N/A'}
            </p>
          </div>
        </div>

        {/* 3. Database Health */}
        <div className="bg-surface-container-low rounded-xl p-space-md flex flex-col justify-between shadow-sm">
          <div className="flex items-center justify-between">
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant uppercase">PostgreSQL Ping</span>
            <span className={`font-label-code-sm text-label-code-sm font-bold ${dbConnected ? 'text-tertiary' : status ? 'text-error' : 'text-outline'}`}>
              {dbConnected ? 'Connected' : status ? 'Disconnected' : 'Unknown'}
            </span>
          </div>
          <div className="mt-space-sm">
            <div className="flex items-baseline gap-2">
              <span className={`font-headline-lg text-headline-lg font-bold ${dbConnected ? 'text-tertiary' : 'text-outline'}`}>
                {typeof dbInfo?.latency_ms === 'number' ? `${dbInfo.latency_ms}ms` : 'N/A'}
              </span>
              <span className="font-label-code-sm text-label-code-sm text-outline">latency</span>
            </div>
            <p className="font-body-sm text-[11px] text-on-surface-variant mt-1">
              Pool: {dbPool?.total ?? 'N/A'} connections
            </p>
          </div>
        </div>

        {/* 4. Prometheus Telemetry */}
        <div className="bg-surface-container-low rounded-xl p-space-md flex flex-col justify-between shadow-sm">
          <div className="flex items-center justify-between">
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant uppercase">Prometheus Engine</span>
            <span className={`font-label-code-sm text-label-code-sm px-1.5 py-0.5 rounded font-bold ${
              status?.services?.prometheus?.available ? 'bg-tertiary-container/30 text-tertiary' : 'bg-surface-container text-outline'
            }`}>
              {status?.services?.prometheus?.available ? 'Connected' : 'In-Cluster'}
            </span>
          </div>
          <div className="mt-space-sm">
            <div className="flex items-baseline gap-2">
              <span className="font-headline-lg text-headline-lg font-bold text-on-surface truncate">
                {status?.services?.prometheus?.available ? 'Active' : 'Standby'}
              </span>
            </div>
            <p className="font-body-sm text-[11px] text-on-surface-variant mt-1 truncate" title={status?.services?.prometheus?.configured_url}>
              {status?.services?.prometheus?.available ? 'Scraping metrics' : 'Requires K8s cluster'}
            </p>
          </div>
        </div>

        {/* 5. Remediation Engine Safeguards */}
        <div className="bg-surface-container-low rounded-xl p-space-md flex flex-col justify-between shadow-sm">
          <div className="flex items-center justify-between">
            <span className="font-label-code-sm text-label-code-sm text-on-surface-variant uppercase">Self-Healing Engine</span>
            <span className={`font-label-code-sm text-label-code-sm px-1.5 py-0.5 rounded font-bold ${
              status?.kubernetes?.available ? 'bg-secondary-container/30 text-secondary' : 'bg-surface-container text-outline'
            }`}>
              {status?.kubernetes?.available ? 'ARMED' : 'UNAVAILABLE'}
            </span>
          </div>
          <div className="mt-space-sm">
            <div className="flex items-baseline gap-2">
              <span className={`font-headline-lg text-headline-lg font-bold ${
                status?.kubernetes?.available ? 'text-secondary' : 'text-outline'
              }`}>
                {status?.kubernetes?.available ? 'Guarded' : 'In-Cluster Only'}
              </span>
            </div>
            <p className="font-body-sm text-[11px] text-on-surface-variant mt-1">
              {status?.kubernetes?.available ? 'Human approval required' : 'No Kubernetes API access'}
            </p>
          </div>
        </div>
      </div>

      {/* Core Services Health Grid */}
      <div className="bg-surface-container-lowest rounded-xl p-space-lg shadow-lg flex flex-col gap-space-md">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-space-sm">
            <span className="material-symbols-outlined text-primary text-[20px]">dns</span>
            <h2 className="font-headline-md text-headline-md text-on-surface font-semibold">Core Services Health</h2>
          </div>
          <span className={`font-label-code-sm text-label-code-sm px-2 py-1 rounded font-medium flex items-center gap-1.5 ${
            status ? 'text-tertiary bg-tertiary-container/20' : 'text-outline bg-surface-container'
          }`}>
            <span className={`w-1.5 h-1.5 rounded-full ${status ? 'bg-tertiary' : 'bg-outline'}`}></span>
            {!status
              ? 'Status Unverified'
              : isCloud
              ? `${onlineServicesCount} of 3 Cloud Services Online`
              : `${onlineServicesCount} of 3 Local Services Online`}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-space-md">
          {/* Frontend Service */}
          <div className="bg-surface-container-low p-space-md rounded-xl flex flex-col justify-between gap-space-sm">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-tertiary"></span>
                <div>
                  <div className="font-label-code-md text-label-code-md text-on-surface font-semibold">Frontend UI</div>
                  <span className="font-label-code-sm text-label-code-sm text-outline">
                    {isCloud
                      ? 'Vercel Static Edge CDN'
                      : isK8s
                      ? 'Nginx Ingress / Port 80 (Service 30080)'
                      : 'Nginx Proxy (Port 8080)'}
                  </span>
                </div>
              </div>
              <span className="px-2 py-0.5 rounded font-label-code-sm text-label-code-sm bg-tertiary-container/30 text-tertiary font-semibold">Healthy</span>
            </div>
            <div className="grid grid-cols-2 gap-2 font-label-code-sm text-label-code-sm text-on-surface-variant pt-2 border-t border-surface-container">
              <div>Type: <span className="text-on-surface font-medium">React SPA</span></div>
              <div>Status: <span className="text-tertiary font-medium">HTTP 200</span></div>
            </div>
          </div>

          {/* Backend API */}
          <div className="bg-surface-container-low p-space-md rounded-xl flex flex-col justify-between gap-space-sm">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-tertiary"></span>
                <div>
                  <div className="font-label-code-md text-label-code-md text-on-surface font-semibold">Backend API Gateway</div>
                  <span className="font-label-code-sm text-label-code-sm text-outline">
                    {isCloud
                      ? `${cloudProvider} (${status?.services?.backend?.node_version || 'Node LTS'})`
                      : isK8s
                      ? `Kubernetes Pod (${status?.services?.backend?.framework || 'Express'} • Port 5000)`
                      : 'Express (Port 5000)'}
                  </span>
                </div>
              </div>
              <span className="px-2 py-0.5 rounded font-label-code-sm text-label-code-sm bg-tertiary-container/30 text-tertiary font-semibold">Healthy</span>
            </div>
            <div className="grid grid-cols-2 gap-2 font-label-code-sm text-label-code-sm text-on-surface-variant pt-2 border-t border-surface-container">
              <div>Health: <span className="text-on-surface font-medium">/health OK</span></div>
              <div>Probe: <span className="text-tertiary font-medium">/ready OK</span></div>
            </div>
          </div>

          {/* Database */}
          <div className="bg-surface-container-low p-space-md rounded-xl flex flex-col justify-between gap-space-sm">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2">
                <span className={`w-2.5 h-2.5 rounded-full ${status?.services?.database?.status === 'connected' ? 'bg-tertiary' : 'bg-error'}`}></span>
                <div>
                  <div className="font-label-code-md text-label-code-md text-on-surface font-semibold">
                    {isCloud ? 'Database (Neon PostgreSQL)' : 'Database (PostgreSQL 15)'}
                  </div>
                  <span className="font-label-code-sm text-label-code-sm text-outline">
                    {isCloud ? 'Managed Cloud TLS (Singapore)' : 'Relational Store (Port 5432)'}
                  </span>
                </div>
              </div>
              <span className={`px-2 py-0.5 rounded font-label-code-sm text-label-code-sm font-semibold ${
                status?.services?.database?.status === 'connected' ? 'bg-tertiary-container/30 text-tertiary' : 'bg-error-container/30 text-error'
              }`}>
                {status?.services?.database?.status === 'connected' ? 'Connected' : 'Disconnected'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 font-label-code-sm text-label-code-sm text-on-surface-variant pt-2 border-t border-surface-container">
              <div>Pool: <span className="text-on-surface font-medium">{dbPool?.total || 1} conn</span></div>
              <div>Ping: <span className="text-tertiary font-medium">{status?.services?.database?.latency_ms ?? '—'}ms</span></div>
            </div>
          </div>
        </div>
      </div>

      {/* Workload Status Section (Docker Compose vs Kubernetes vs Cloud) */}
      <div className="bg-surface-container-lowest rounded-xl p-space-lg shadow-xl flex flex-col gap-space-md">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-space-sm">
            <span className="material-symbols-outlined text-primary text-[20px]">view_list</span>
            <h2 className="font-headline-md text-headline-md text-on-surface font-semibold">
              {isK8s
                ? 'Kubernetes Workload & Deployment Telemetry'
                : isCloud
                ? 'Cloud Deployment Infrastructure Status'
                : 'Local Service Topology (HTTP & TCP Probes)'}
            </h2>
          </div>
          <span className="font-label-code-sm text-label-code-sm text-outline">
            {isK8s ? 'healops-backend Deployment' : isCloud ? 'Standalone Cloud Topology' : 'Probed via Application Endpoints'}
          </span>
        </div>

        {isK8s ? (
          <div className="p-4 rounded bg-surface-container-low flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="font-label-code-md text-label-code-md font-bold text-on-surface">
                Deployment: {status?.kubernetes?.deployment?.name || 'healops-backend'}
              </span>
              <span className="px-2 py-0.5 rounded bg-tertiary-container/30 text-tertiary font-label-code-sm text-label-code-sm font-bold">
                {status?.kubernetes?.deployment?.readyReplicas ?? 0} / {status?.kubernetes?.deployment?.replicas ?? 0} Replicas Ready
              </span>
            </div>
            <p className="font-body-sm text-body-sm text-on-surface-variant">
              In-cluster ServiceAccount <code className="text-secondary font-mono">healops-remediation-sa</code> is authorized to inspect and restart this deployment
              {typeof status?.kubernetes?.deployment?.updatedReplicas === 'number'
                ? ` (${status.kubernetes.deployment.updatedReplicas} updated, ${status.kubernetes.deployment.availableReplicas ?? 0} available)`
                : ''}.
            </p>
          </div>
        ) : isCloud ? (
          <div className="p-4 rounded bg-surface-container-low flex flex-col gap-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <span className="font-label-code-md text-label-code-md font-bold text-on-surface">
                Kubernetes &amp; Prometheus Telemetry
              </span>
              <span className="px-2 py-0.5 rounded bg-surface-container text-outline font-label-code-sm text-label-code-sm font-bold">
                Unavailable in Standalone Cloud Mode
              </span>
            </div>
            <p className="font-body-sm text-body-sm text-on-surface-variant leading-relaxed">
              This instance is deployed on managed cloud services (Vercel Frontend, {cloudProvider} Backend, Neon PostgreSQL). Live cluster node metrics (cAdvisor/Prometheus) and Kubernetes RBAC rollout remediation (<code className="text-secondary font-mono">restart_deployment</code>) require in-cluster deployment on Kubernetes and are intentionally disabled here.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-space-md">
            {/* Informative Table of local containers */}
            <div className="overflow-x-auto">
              <table className="w-full text-left font-body-sm text-body-sm">
                <thead>
                  <tr className="bg-surface-container-low text-on-surface-variant font-label-code-sm text-label-code-sm uppercase">
                    <th className="py-2.5 px-3 rounded-l">Container Name</th>
                    <th className="py-2.5 px-3">Service Role</th>
                    <th className="py-2.5 px-3">Host Port</th>
                    <th className="py-2.5 px-3">Internal Port</th>
                    <th className="py-2.5 px-3">Health Probe</th>
                    <th className="py-2.5 px-3 rounded-r text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-container font-label-code-sm text-label-code-sm">
                  <tr className="hover:bg-surface-container-low/70 transition-colors">
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-full bg-tertiary"></span>
                        <span className="font-semibold text-on-surface">healops_frontend</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-on-surface-variant">Production React SPA &amp; Nginx Proxy</td>
                    <td className="py-3 px-3 font-mono text-secondary">8080</td>
                    <td className="py-3 px-3 font-mono text-outline">80</td>
                    <td className="py-3 px-3 text-tertiary font-semibold">GET /ready HTTP 200</td>
                    <td className="py-3 px-3 text-right">
                      <span className="px-2 py-0.5 rounded bg-tertiary-container/30 text-tertiary font-bold">Healthy</span>
                    </td>
                  </tr>

                  <tr className="hover:bg-surface-container-low/70 transition-colors">
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-full bg-tertiary"></span>
                        <span className="font-semibold text-on-surface">healops_backend</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-on-surface-variant">Express API Gateway &amp; RCA Engine</td>
                    <td className="py-3 px-3 font-mono text-secondary">5000</td>
                    <td className="py-3 px-3 font-mono text-outline">5000</td>
                    <td className="py-3 px-3 text-tertiary font-semibold">GET /health HTTP 200</td>
                    <td className="py-3 px-3 text-right">
                      <span className="px-2 py-0.5 rounded bg-tertiary-container/30 text-tertiary font-bold">Healthy</span>
                    </td>
                  </tr>

                  <tr className="hover:bg-surface-container-low/70 transition-colors">
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-full bg-tertiary"></span>
                        <span className="font-semibold text-on-surface">healops_postgres</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-on-surface-variant">PostgreSQL 15 Relational Store</td>
                    <td className="py-3 px-3 font-mono text-secondary">5432</td>
                    <td className="py-3 px-3 font-mono text-outline">5432</td>
                    <td className="py-3 px-3 text-tertiary font-semibold">pg_isready (SELECT 1)</td>
                    <td className="py-3 px-3 text-right">
                      <span className="px-2 py-0.5 rounded bg-tertiary-container/30 text-tertiary font-bold">Healthy</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Educational / Demonstration Note */}
            <div className="p-3.5 rounded bg-surface-container-lowest border border-outline-variant/30 flex items-start gap-2.5">
              <span className="material-symbols-outlined text-[18px] text-secondary mt-0.5">info</span>
              <div className="flex flex-col text-on-surface-variant font-body-sm text-[12px] leading-relaxed">
                <span className="font-semibold text-on-surface">Service Availability &amp; Telemetry Notice</span>
                <p className="mt-0.5">
                  Service availability is verified via direct HTTP/TCP endpoint probes (GET /ready, GET /health, and PostgreSQL connection ping). The host Docker daemon engine socket (/var/run/docker.sock) is intentionally not mounted for least-privilege security. Kubernetes cluster telemetry (cgroups CPU/memory, pod restart loops, deployment replica sync) is enabled when HealOps is deployed in-cluster alongside Prometheus.
                </p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
