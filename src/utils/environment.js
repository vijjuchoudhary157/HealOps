/**
 * Derive accurate, non-fabricated environment and service display metadata
 * from the backend /api/system/status response.
 */
export function getEnvironmentDisplay(systemStatus) {
  const env = systemStatus?.environment || null;
  const platform = systemStatus?.platform || null;

  if (env === 'kubernetes') {
    return {
      environment: 'kubernetes',
      modeLabel: 'kubernetes-cluster',
      badgeLabel: 'Kubernetes In-Cluster',
      sidebarLabel: 'Kubernetes Cluster',
      frontendLabel: 'Nginx Ingress / React SPA',
      backendRuntimeLabel: systemStatus?.services?.backend?.runtime || 'Kubernetes Pod',
      telemetryDescription:
        'Live container timeseries and throughput graphs are queried directly from in-cluster Prometheus alongside backend process memory and PostgreSQL latency telemetry.',
    };
  }

  if (env === 'cloud') {
    const providerName =
      platform === 'vercel'
        ? 'Vercel'
        : platform === 'render'
        ? 'Render'
        : 'Cloud';
    const providerKey = platform === 'vercel' || platform === 'render' ? platform : 'cloud';

    return {
      environment: 'cloud',
      modeLabel: `cloud-hosted (${providerKey} + neon)`,
      badgeLabel: `${providerName} Cloud`,
      sidebarLabel: `${providerName} Cloud`,
      frontendLabel: platform === 'vercel' ? 'Vercel Edge CDN / React SPA' : 'Cloud Static SPA',
      backendRuntimeLabel: systemStatus?.services?.backend?.runtime || `${providerName} Serverless`,
      telemetryDescription: `Running in standalone cloud mode (${providerName} + Neon PostgreSQL). In-cluster Prometheus and Kubernetes node metrics are unavailable; real backend process memory and database round-trip latency are reported directly from the backend API.`,
    };
  }

  if (env === 'docker-compose') {
    return {
      environment: 'docker-compose',
      modeLabel: 'local-docker-compose',
      badgeLabel: 'Docker Compose Local',
      sidebarLabel: 'Docker Compose',
      frontendLabel: 'Nginx / Vite',
      backendRuntimeLabel: systemStatus?.services?.backend?.runtime || 'Node.js Process',
      telemetryDescription:
        'Running in standalone Docker Compose mode. In-cluster Prometheus container metrics require Kubernetes; real backend process memory and PostgreSQL round-trip latency are reported directly from the backend.',
    };
  }

  return {
    environment: null,
    modeLabel: 'telemetry-unavailable',
    badgeLabel: 'Telemetry Unavailable',
    sidebarLabel: 'Unavailable',
    frontendLabel: 'React SPA',
    backendRuntimeLabel: 'Unavailable',
    telemetryDescription:
      'Backend system telemetry is currently unavailable, so hosting environment details and infrastructure health cannot be verified.',
  };
}
