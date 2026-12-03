/**
 * Evidence-Based Root Cause Analysis for External HTTP Application Monitoring Incidents.
 * Strictly separates directly measured HTTP probe observations from probable causes,
 * unverified server-side hypotheses, and additional evidence required.
 * Never fabricates Prometheus/Kubernetes telemetry or arbitrary confidence percentages.
 */
function analyzeMonitoringIncident(incident, app, recentChecks = [], timeline = []) {
  const labels = incident.labels || {};
  const failureType = labels.failure_type || incident.alertname || 'HTTPMonitorFailure';
  const latestCheck = recentChecks[0] || null;
  const lastSuccessCheck = recentChecks.find((c) => c.success && c.failure_type !== 'HighResponseTime') || null;
  const failingCount = recentChecks.filter((c) => !c.success || c.failure_type === 'HighResponseTime').length;

  const measuredObservations = [];
  if (app?.target_url) {
    measuredObservations.push(`Monitored target: ${app.target_url} (expected HTTP ${app.expected_status || 200}, latency threshold ${app.response_time_threshold_ms || 2000}ms)`);
  }
  if (latestCheck) {
    const statusText = latestCheck.status_code !== null && latestCheck.status_code !== undefined
      ? `HTTP ${latestCheck.status_code}`
      : 'No HTTP status received (connection failed prior to HTTP response)';
    measuredObservations.push(`Latest recorded check at ${new Date(latestCheck.checked_at).toISOString()}: ${statusText} in ${latestCheck.response_time_ms ?? 'N/A'}ms (${latestCheck.failure_type || 'Healthy'})`);
    if (latestCheck.error_message) {
      measuredObservations.push(`Recorded probe detail: ${latestCheck.error_message}`);
    }
  } else if (labels.status_code !== undefined && labels.status_code !== null) {
    measuredObservations.push(`Recorded HTTP status at trigger: HTTP ${labels.status_code} (${labels.response_time_ms ?? 'N/A'}ms)`);
  }
  if (app) {
    measuredObservations.push(`Consecutive failing checks currently tracked: ${app.consecutive_failures ?? failingCount}`);
  }
  if (lastSuccessCheck) {
    measuredObservations.push(
      `Most recent healthy check in window: ${new Date(lastSuccessCheck.checked_at).toISOString()} (HTTP ${lastSuccessCheck.status_code}, ${lastSuccessCheck.response_time_ms}ms)`
    );
  } else {
    measuredObservations.push('No prior healthy check recorded within the recent sample window');
  }
  if (incident.status === 'resolved' && incident.resolved_at) {
    measuredObservations.push(`Automatic recovery confirmed at ${new Date(incident.resolved_at).toISOString()}`);
  }

  let probableRootCause = '';
  let probableCauses = [];
  let unverifiedHypotheses = [
    'Server-side CPU, RAM, or host disk utilization cannot be measured via external HTTPS probes.',
    'Origin database pool state, container crash logs, and internal exception stack traces are unverified unless origin diagnostics are inspected.',
  ];
  let additionalEvidenceRequired = [];
  let recommendedActions = [];

  switch (failureType) {
    case 'HTTPServerError': {
      const code = latestCheck?.status_code || labels.status_code || '5xx';
      probableRootCause = `Origin endpoint returned server error HTTP ${code} during external HTTPS probe`;
      probableCauses = [
        `Origin application handler or reverse proxy returned HTTP ${code} instead of ${app?.expected_status || 200}.`,
        'Downstream dependency, upstream gateway timeout, or unhandled request exception on origin server.',
      ];
      unverifiedHypotheses.push(
        `Whether HTTP ${code} is caused by database failure, upstream saturation, or intentional maintenance/simulation cannot be confirmed solely from HTTP status.`
      );
      additionalEvidenceRequired = [
        'Inspect origin web server / serverless function logs during the failing timestamp window.',
        'Check upstream dependency and database health directly on the monitored origin.',
      ];
      recommendedActions = [
        {
          action: 'Inspect Origin Server & Application Logs',
          priority: 'critical',
          type: 'code',
          description: `Review origin error logs around HTTP ${code} responses for stack traces or upstream timeouts.`,
        },
        {
          action: 'Verify Downstream Dependency Health',
          priority: 'high',
          type: 'database',
          description: 'Confirm database connections and third-party APIs used by the monitored endpoint are healthy.',
        },
      ];
      break;
    }

    case 'UnexpectedHTTPStatus': {
      const code = latestCheck?.status_code || labels.status_code || 'unexpected status';
      probableRootCause = `Origin responded with unexpected HTTP ${code} (expected HTTP ${app?.expected_status || 200})`;
      probableCauses = [
        'Route deployment mismatch, authentication/authorization wall (401/403), missing route (404), or unfollowed redirect (3xx).',
        'Configured expected status code no longer matches the deployed endpoint contract.',
      ];
      additionalEvidenceRequired = [
        'Confirm whether a recent deployment, route change, or WAF rule affected the endpoint path.',
        'Verify whether the configured target path returns HTTP 200 directly without redirecting.',
      ];
      recommendedActions = [
        {
          action: 'Verify Endpoint Route & Expected HTTP Status',
          priority: 'high',
          type: 'config',
          description: 'Confirm the monitored path exists and serves the expected HTTP status directly.',
        },
      ];
      break;
    }

    case 'HighResponseTime': {
      const latency = latestCheck?.response_time_ms ?? labels.response_time_ms;
      probableRootCause = `Measured endpoint latency (${latency ?? 'elevated'}ms) exceeded ${app?.response_time_threshold_ms || 2000}ms threshold`;
      probableCauses = [
        'Cold start initialization, slow downstream SQL/API calls, or elevated origin processing latency.',
        'Transitory internet routing delay between monitoring runner region and origin.',
      ];
      additionalEvidenceRequired = [
        'Compare external probe response time against origin server-side request duration logs.',
        'Inspect database query timings or cold-start metrics inside origin telemetry.',
      ];
      recommendedActions = [
        {
          action: 'Profile Origin Endpoint Response Latency',
          priority: 'high',
          type: 'code',
          description: 'Identify slow upstream calls or cold starts causing response times above threshold.',
        },
      ];
      break;
    }

    case 'ConnectionTimeout': {
      probableRootCause = 'TCP/HTTPS request timed out before receiving a complete HTTP response';
      probableCauses = [
        'Origin firewall/WAF dropping probe packets, origin process hung, or severe overload blocking request completion.',
      ];
      additionalEvidenceRequired = [
        'Test HTTPS reachability from an independent network location.',
        'Check origin firewall allowlists, worker saturation, and request queue timeouts.',
      ];
      recommendedActions = [
        {
          action: 'Check Origin Reachability & Firewall Rules',
          priority: 'critical',
          type: 'config',
          description: 'Verify port 443 ingress is accepting TLS connections within timeout budgets.',
        },
      ];
      break;
    }

    case 'DNSResolutionFailure': {
      probableRootCause = 'DNS lookup failed to resolve the monitored hostname to an IP address';
      probableCauses = [
        'Missing or expired A/AAAA/CNAME DNS records, domain expiration, or authoritative nameserver failure.',
      ];
      additionalEvidenceRequired = [
        'Query authoritative DNS records (dig / nslookup) for the monitored hostname.',
      ];
      recommendedActions = [
        {
          action: 'Verify Public DNS Records',
          priority: 'critical',
          type: 'config',
          description: 'Ensure A/AAAA/CNAME records resolve publicly and TTL propagation is intact.',
        },
      ];
      break;
    }

    case 'TLSValidationFailure': {
      probableRootCause = 'HTTPS TLS certificate validation failed during external handshake';
      probableCauses = [
        'Expired TLS certificate, missing intermediate CA chain, or certificate hostname/SAN mismatch.',
      ];
      additionalEvidenceRequired = [
        'Inspect the presented X.509 certificate chain and expiration date on port 443.',
      ];
      recommendedActions = [
        {
          action: 'Renew or Fix TLS Certificate Chain',
          priority: 'critical',
          type: 'config',
          description: 'Ensure a valid certificate with full intermediate chain matching the hostname is installed.',
        },
      ];
      break;
    }

    default: {
      probableRootCause = `Monitored HTTPS endpoint unreachable (${failureType})`;
      probableCauses = [
        'Connection refused/reset by origin server or network path failure between probe and origin.',
      ];
      additionalEvidenceRequired = [
        'Verify origin server process status, TLS listener on port 443, and ingress routing.',
      ];
      recommendedActions = [
        {
          action: 'Verify Origin Listener & Ingress Status',
          priority: 'critical',
          type: 'config',
          description: 'Check host/platform status and confirm the HTTPS endpoint is listening cleanly.',
        },
      ];
      break;
    }
  }

  const timelineEvidence = timeline.map(
    (evt) => `[${String(evt.event_type || 'event').toUpperCase()}] ${evt.summary}`
  );

  const explanation = [
    'DIRECTLY MEASURED OBSERVATIONS:',
    ...measuredObservations.map((m) => `- ${m}`),
    '',
    'PROBABLE CAUSES (BASED ON PROBE SIGNALS):',
    ...probableCauses.map((c) => `- ${c}`),
    '',
    'UNVERIFIED HYPOTHESES (NOT MEASURABLE BY EXTERNAL HTTP PROBES):',
    ...unverifiedHypotheses.map((h) => `- ${h}`),
    '',
    'ADDITIONAL EVIDENCE REQUIRED:',
    ...additionalEvidenceRequired.map((e) => `- ${e}`),
  ].join('\n');

  return {
    analysis_type: 'monitoring-rule-based',
    provider: 'healops-monitoring-rca',
    model: 'http-evidence-analyzer-v1',
    probable_root_cause: probableRootCause,
    explanation,
    confidence: 'evidence-backed (http probe only)',
    evidence: {
      fault_domain: `External HTTPS Endpoint (${app?.origin || labels.origin || 'unknown'})`,
      evidence_classification: 'measured_http_monitoring',
      telemetry_available: false,
      metrics_status: 'External HTTPS probe evidence (Prometheus/Kubernetes telemetry not applicable)',
      corroborating_metrics: measuredObservations,
      alert_trigger_context: [
        `Alert: ${incident.alertname} [severity: ${incident.severity}]`,
        incident.summary ? `Summary: ${incident.summary}` : null,
      ].filter(Boolean),
      measured_observations: measuredObservations,
      probable_causes: probableCauses,
      unverified_hypotheses: unverifiedHypotheses,
      additional_evidence_required: additionalEvidenceRequired,
      timeline_evidence: timelineEvidence,
    },
    recommended_actions: recommendedActions,
  };
}

module.exports = {
  analyzeMonitoringIncident,
};
