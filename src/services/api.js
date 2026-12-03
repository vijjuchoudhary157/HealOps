const rawApiBaseUrl = (import.meta.env.VITE_API_BASE_URL || '').trim();
export const API_BASE_URL = rawApiBaseUrl.replace(/\/+$/, '');

export function buildApiUrl(path) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE_URL}${normalizedPath}`;
}

const API_URL = buildApiUrl('/api');

function getAuthHeaders() {
  const token = localStorage.getItem('token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function fetchWithAuth(url, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...getAuthHeaders(),
    ...options.headers,
  };

  const response = await fetch(`${API_URL}${url}`, {
    ...options,
    headers,
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const message = errorData?.error?.message || errorData?.message || `API Error: ${response.status} ${response.statusText}`;
    throw new Error(message);
  }

  if (response.status === 204) {
    return null;
  }

  return response.json();
}

export const authAPI = {
  getConfig: () =>
    fetchWithAuth('/auth/config', {
      method: 'GET',
    }),

  login: (email, password) =>
    fetchWithAuth('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),

  register: (name, email, password, inviteCode) =>
    fetchWithAuth('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name,
        email,
        password,
        ...(inviteCode ? { inviteCode } : {}),
      }),
    }),

  getMe: () =>
    fetchWithAuth('/auth/me', {
      method: 'GET',
    }),
};

export const tasksAPI = {
  getAll: () =>
    fetchWithAuth('/tasks', {
      method: 'GET',
    }),

  getById: (id) =>
    fetchWithAuth(`/tasks/${id}`, {
      method: 'GET',
    }),

  create: (taskData) =>
    fetchWithAuth('/tasks', {
      method: 'POST',
      body: JSON.stringify(taskData),
    }),

  update: (id, taskData) =>
    fetchWithAuth(`/tasks/${id}`, {
      method: 'PUT',
      body: JSON.stringify(taskData),
    }),

  updateStatus: (id, status) =>
    fetchWithAuth(`/tasks/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  delete: (id) =>
    fetchWithAuth(`/tasks/${id}`, {
      method: 'DELETE',
    }),
};

export const incidentsAPI = {
  getAll: (params = {}) => {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set('page', params.page);
    if (params.limit) searchParams.set('limit', params.limit);
    if (params.status && params.status !== 'all') searchParams.set('status', params.status);
    if (params.severity && params.severity !== 'all') searchParams.set('severity', params.severity);
    if (params.search) searchParams.set('search', params.search);
    const query = searchParams.toString();
    return fetchWithAuth(`/incidents${query ? `?${query}` : ''}`, { method: 'GET' });
  },

  getStats: () =>
    fetchWithAuth('/incidents/stats', { method: 'GET' }),

  getById: (id) =>
    fetchWithAuth(`/incidents/${id}`, { method: 'GET' }),

  updateStatus: (id, status) =>
    fetchWithAuth(`/incidents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
};

export const analysisAPI = {
  analyzeIncident: (incidentId) =>
    fetchWithAuth(`/incidents/${incidentId}/analyze`, { method: 'POST' }),

  getIncidentAnalysis: (incidentId) =>
    fetchWithAuth(`/incidents/${incidentId}/analysis`, { method: 'GET' }),

  getAllAnalyses: () =>
    fetchWithAuth('/analysis', { method: 'GET' }),
};

export const remediationAPI = {
  remediate: (incidentId, data = {}) =>
    fetchWithAuth(`/incidents/${incidentId}/remediate`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getIncidentRemediations: (incidentId) =>
    fetchWithAuth(`/incidents/${incidentId}/remediations`, {
      method: 'GET',
    }),

  getAll: (params = {}) => {
    const searchParams = new URLSearchParams();
    if (params.limit) searchParams.set('limit', params.limit);
    if (params.offset) searchParams.set('offset', params.offset);
    if (params.status) searchParams.set('status', params.status);
    const query = searchParams.toString();
    return fetchWithAuth(`/remediations${query ? `?${query}` : ''}`, { method: 'GET' });
  },

  getById: (id) =>
    fetchWithAuth(`/remediations/${id}`, { method: 'GET' }),
};

export const systemAPI = {
  getStatus: () =>
    fetchWithAuth('/system/status', { method: 'GET' }),

  getHealth: () =>
    fetch(buildApiUrl('/health')).then(res => res.json()),

  getReady: () =>
    fetch(buildApiUrl('/ready')).then(res => res.json()),

  probeReady: async () => {
    const start = Date.now();
    const res = await fetch(buildApiUrl('/ready'));
    const latency = Date.now() - start;
    const data = await res.json().catch(() => ({}));
    return {
      ok: res.ok,
      statusCode: res.status,
      latency,
      data,
    };
  },
};

export const applicationsAPI = {
  getAll: () => fetchWithAuth('/applications', { method: 'GET' }),
  getById: (id) => fetchWithAuth(`/applications/${id}`, { method: 'GET' }),
  create: (data) =>
    fetchWithAuth('/applications', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id, data) =>
    fetchWithAuth(`/applications/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id) => fetchWithAuth(`/applications/${id}`, { method: 'DELETE' }),
  verify: (id) => fetchWithAuth(`/applications/${id}/verify`, { method: 'POST' }),
  pause: (id) => fetchWithAuth(`/applications/${id}/pause`, { method: 'POST' }),
  resume: (id) => fetchWithAuth(`/applications/${id}/resume`, { method: 'POST' }),
  checkNow: (id) => fetchWithAuth(`/applications/${id}/check`, { method: 'POST' }),
  getChecks: (id, limit = 50) =>
    fetchWithAuth(`/applications/${id}/checks?limit=${limit}`, { method: 'GET' }),
};

export const monitoringAPI = {
  getOverview: () => fetchWithAuth('/monitoring/overview', { method: 'GET' }),
  getIncidents: (params = {}) => {
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set('page', params.page);
    if (params.limit) searchParams.set('limit', params.limit);
    if (params.application_id) searchParams.set('application_id', params.application_id);
    if (params.status && params.status !== 'all') searchParams.set('status', params.status);
    if (params.severity && params.severity !== 'all') searchParams.set('severity', params.severity);
    if (params.search) searchParams.set('search', params.search);
    const query = searchParams.toString();
    return fetchWithAuth(`/monitoring/incidents${query ? `?${query}` : ''}`, { method: 'GET' });
  },
  getIncidentById: (id) => fetchWithAuth(`/monitoring/incidents/${id}`, { method: 'GET' }),
  updateIncidentStatus: (id, status) =>
    fetchWithAuth(`/monitoring/incidents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
  analyzeIncident: (id) => fetchWithAuth(`/monitoring/incidents/${id}/analyze`, { method: 'POST' }),
  getIncidentAnalysis: (id) => fetchWithAuth(`/monitoring/incidents/${id}/analysis`, { method: 'GET' }),
};

export const demoTargetAPI = {
  getStatus: () => fetchWithAuth('/demo-target/status', { method: 'GET' }),
  control: (data, controlSecret) =>
    fetchWithAuth('/demo-target/control', {
      method: 'POST',
      headers: controlSecret ? { 'X-Demo-Control-Secret': controlSecret } : {},
      body: JSON.stringify(data),
    }),
};
