/**
 * =============================================================================
 * ROADWISE AI – ACCIDENT SEVERITY PREDICTION
 * Complete Client-Side Controller & Intelligence Engine
 * =============================================================================
 */

'use strict';

// =============================================================================
// 1. CONSTANTS, GEOGRAPHICAL DATA & CONFIGURATION
// =============================================================================

const DEFAULT_API_BASE_URL =
  (window.location.protocol === 'http:' || window.location.protocol === 'https:')
    ? window.location.origin
    : 'http://127.0.0.1:8000';

const RESOLVED_BASE_URL = (
  localStorage.getItem('roadwise_api_base_url') ||
  DEFAULT_API_BASE_URL
).replace(/\/+$/, '');

const API_CONFIG = {
  BASE_URL: RESOLVED_BASE_URL,
  PREDICT_ENDPOINT: `${RESOLVED_BASE_URL}/predict`,
  AUTH_STORAGE_KEY: 'roadwise_ai_police_auth_v2',
  SESSION_TIMEOUT_HOURS: 8
};

/**
 * Safely read and parse a Fetch Response body exactly once.
 * Prevents "Unexpected end of JSON input" on empty or malformed server responses.
 */
async function safeParseJson(response) {
  const rawText = await response.text();
  if (!rawText || !rawText.trim()) {
    return { data: null, isEmpty: true, isInvalidJson: false, rawText: '' };
  }
  try {
    return { data: JSON.parse(rawText), isEmpty: false, isInvalidJson: false, rawText };
  } catch (e) {
    return { data: null, isEmpty: false, isInvalidJson: true, rawText };
  }
}

// Five Most Frequent States based on actual US_Accidents.csv counts
const SUPPORTED_STATES = {
  'CA': {
    name: 'California',
    abbr: 'CA',
    records: 113274,
    center: [37.2741, -119.2734],
    hub: [34.0522, -118.2437], // Los Angeles
    bounds: [[32.5366, -124.4108], [42.0117, -114.1361]],
    zoom: 6
  },
  'FL': {
    name: 'Florida',
    abbr: 'FL',
    records: 56710,
    center: [28.0619, -83.8321],
    hub: [28.5383, -81.3792], // Orlando
    bounds: [[25.1208, -87.6331], [31.0030, -80.0311]],
    zoom: 7
  },
  'TX': {
    name: 'Texas',
    abbr: 'TX',
    records: 37355,
    center: [31.1947, -100.0850],
    hub: [30.2672, -97.7431], // Austin
    bounds: [[25.8876, -106.6436], [36.5019, -93.5263]],
    zoom: 6
  },
  'SC': {
    name: 'South Carolina',
    abbr: 'SC',
    records: 24737,
    center: [33.6155, -80.9403],
    hub: [34.0007, -81.0348], // Columbia
    bounds: [[32.0327, -83.3392], [35.1983, -78.5414]],
    zoom: 7
  },
  'NY': {
    name: 'New York',
    abbr: 'NY',
    records: 22594,
    center: [42.7812, -75.9317],
    hub: [40.7128, -74.0060], // New York City
    bounds: [[40.5438, -79.7628], [45.0185, -72.1005]],
    zoom: 7
  }
};

const SEVERITY_INFO = {
  1: {
    title: 'Minor Accident',
    classText: 'Class 1',
    color: '#10b981',
    cssClass: 'sev-1',
    badgeClass: 'badge-sev-1',
    defaultMsg: 'Minor accident - Low predicted severity. Follow normal safety and reporting procedures.'
  },
  2: {
    title: 'Moderate Accident',
    classText: 'Class 2',
    color: '#eab308',
    cssClass: 'sev-2',
    badgeClass: 'badge-sev-2',
    defaultMsg: 'Moderate accident - Exercise caution and assess the situation carefully.'
  },
  3: {
    title: 'Serious Accident',
    classText: 'Class 3',
    color: '#f97316',
    cssClass: 'sev-3',
    badgeClass: 'badge-sev-3',
    defaultMsg: 'Serious accident - Seek emergency assistance and medical evaluation.'
  },
  4: {
    title: 'Severe Accident',
    classText: 'Class 4',
    color: '#ef4444',
    cssClass: 'sev-4',
    badgeClass: 'badge-sev-4',
    defaultMsg: 'Severe accident - Contact emergency services immediately.'
  }
};

// =============================================================================
// 2. JWT POLICE OFFICER AUTHENTICATION MODULE (MYSQL BACKED)
// =============================================================================

class AuthService {
  static async login(email, password) {
    const cleanEmail = (email || '').trim().toLowerCase();
    if (!cleanEmail || !password) {
      throw new Error('Please enter both Officer Email and secure password.');
    }

    let response;
    try {
      response = await fetch(`${API_CONFIG.BASE_URL}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, password })
      });
    } catch (networkErr) {
      throw new Error(`Authentication server unreachable: ${networkErr.message}`);
    }

    if (!response.ok) {
      let detail = '';
      try {
        const errJson = await response.json();
        detail = errJson.detail || '';
      } catch (e) {}

      if (!detail) {
        if (response.status === 401) {
          detail = 'Invalid officer email or password.';
        } else if (response.status === 503) {
          detail = 'Authentication database temporarily unavailable.';
        } else {
          detail = `Authentication server error (HTTP ${response.status}). Please try again later.`;
        }
      }
      throw new Error(detail);
    }

    const data = await response.json();
    const sessionData = {
      token: data.access_token,
      officerId: data.officer.officer_id,
      officerName: data.officer.name,
      email: data.officer.email,
      assignedState: data.officer.assigned_state,
      evaluationMode: Boolean(data.evaluation_mode),
      loginTimestamp: new Date().toISOString(),
      expiresAt: Date.now() + (API_CONFIG.SESSION_TIMEOUT_HOURS * 3600 * 1000)
    };

    localStorage.setItem(API_CONFIG.AUTH_STORAGE_KEY, JSON.stringify(sessionData));
    return sessionData;
  }

  static async verifySession() {
    const session = this.getSession();
    if (!session) return null;

    try {
      const res = await fetch(`${API_CONFIG.BASE_URL}/auth/me`, {
        headers: this.getAuthHeaders()
      });
      if (res.status === 401 || res.status === 403) {
        this.logout();
        return null;
      }
      if (res.ok) {
        const me = await res.json();
        session.officerId = me.officer_id;
        session.officerName = me.name;
        session.email = me.email;
        session.assignedState = me.assigned_state;
        session.evaluationMode = Boolean(me.evaluation_mode);
        localStorage.setItem(API_CONFIG.AUTH_STORAGE_KEY, JSON.stringify(session));
      }
      return session;
    } catch (e) {
      // Network hiccup: keep local session metadata until next API call
      return session;
    }
  }

  static getAuthHeaders() {
    const session = this.getSession();
    if (!session || !session.token) return {};
    return { Authorization: `Bearer ${session.token}` };
  }

  static getSession() {
    try {
      const raw = localStorage.getItem(API_CONFIG.AUTH_STORAGE_KEY);
      if (!raw) return null;
      const session = JSON.parse(raw);
      if (!session || !session.token || Date.now() > session.expiresAt) {
        this.logout();
        return null;
      }
      return session;
    } catch (e) {
      return null;
    }
  }

  static logout() {
    localStorage.removeItem(API_CONFIG.AUTH_STORAGE_KEY);
    // Clear any legacy local prediction cache
    localStorage.removeItem('roadwise_ai_records_v1');
  }

  static isAuthenticated() {
    return this.getSession() !== null;
  }
}

// =============================================================================
// 3. APPLICATION STATE
// =============================================================================

const AppState = {
  currentTab: 'dashboard',
  selectedState: 'CA',
  analysisState: 'ALL', // 'ALL' or 'CA', 'FL', 'TX', 'SC', 'NY'
  analysisViewMode: 'charts', // 'charts' | 'history'
  historyArchiveMode: 'active', // 'active' | 'archived'
  selectedCoordinates: null, // { lat: number, lng: number }
  isCoordInsideState: false,
  currentPredictionResult: null,
  geoJsonData: null,
  stateLayers: {},
  historyRecords: [],
  analyticsData: null,
  weekdayAnalyticsData: null,
  map: null,
  accidentMarker: null,
  facilityMarkersLayer: null,
  emergencyServicesVisible: false,
  nearbyRequestId: 0,
  nearbyAbortController: null,
  modalMiniMap: null,
  charts: {
    chart1: null,
    chart2: null,
    chart3: null,
    chart4: null,
    weekdayWeekendChart: null,
    shapChart: null
  }
};

// =============================================================================
// 4. MYSQL-BACKED PREDICTION REPOSITORY (OFFICER-SCOPED)
// =============================================================================

class RecordRepository {
  static async load() {
    // Analytics & history are fetched directly from MySQL per authenticated officer
    await StateAnalysisManager.refresh();
    return AppState.historyRecords;
  }

  static updateStats(dashboardStats = null) {
    const stats = dashboardStats || AppState.analyticsData?.dashboard_stats || {
      total: 0,
      c1: 0,
      c2: 0,
      c3: 0,
      c4: 0
    };

    const elTotal = document.getElementById('stat-total-count');
    const elC1 = document.getElementById('stat-class-1-count');
    const elC2 = document.getElementById('stat-class-2-count');
    const elC3 = document.getElementById('stat-class-3-count');
    const elC4 = document.getElementById('stat-class-4-count');
    const analysisBadge = document.getElementById('state-analysis-badge');

    if (elTotal) elTotal.textContent = stats.total || 0;
    if (elC1) elC1.textContent = stats.c1 || 0;
    if (elC2) elC2.textContent = stats.c2 || 0;
    if (elC3) elC3.textContent = stats.c3 || 0;
    if (elC4) elC4.textContent = stats.c4 || 0;
    if (analysisBadge) analysisBadge.textContent = `${stats.total || 0} Recs`;
  }
}

// =============================================================================
// 5. GEOMETRY & POINT-IN-POLYGON (RAY-CASTING)
// =============================================================================

class GeoValidator {
  static isPointInRing(point, ring) {
    const lat = point[0];
    const lng = point[1];
    let inside = false;

    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];

      const intersect = ((yi > lat) !== (yj > lat)) &&
        (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  static isPointInState(point, stateAbbr) {
    if (!AppState.geoJsonData) {
      const stateObj = SUPPORTED_STATES[stateAbbr];
      if (!stateObj) return false;
      const b = stateObj.bounds;
      return point[0] >= b[0][0] && point[0] <= b[1][0] &&
             point[1] >= b[0][1] && point[1] <= b[1][1];
    }

    const feature = AppState.geoJsonData.features.find(f => {
      const p = f.properties;
      return p.abbr === stateAbbr || p.name === SUPPORTED_STATES[stateAbbr]?.name;
    });

    if (!feature) return false;

    const geom = feature.geometry;
    if (geom.type === 'Polygon') {
      return this.isPointInRing(point, geom.coordinates[0]);
    } else if (geom.type === 'MultiPolygon') {
      for (const poly of geom.coordinates) {
        if (this.isPointInRing(point, poly[0])) return true;
      }
      return false;
    }
    return false;
  }

  static distanceInMiles(lat1, lon1, lat2, lon2) {
    const R = 3958.8; // Earth radius in miles
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }
}

// =============================================================================
// 6. COLORFUL AND INTERACTIVE MAP MODULE (LEAFLET + OPENSTREETMAP)
// =============================================================================

class MapManager {
  static init() {
    const mapEl = document.getElementById('accident-map');
    if (!mapEl) return;

    // If map already exists, just resize and return
    if (AppState.map) {
      this.forceResize();
      return;
    }

    // Delay initialization slightly to ensure DOM is fully painted
    setTimeout(() => {
      this._doInit();
    }, 100);
  }

  static _doInit() {
    const mapEl = document.getElementById('accident-map');
    if (!mapEl || AppState.map) return;

    // Configure Leaflet default icons - use inline data URIs as fallback
    if (window.L && L.Icon && L.Icon.Default) {
      delete L.Icon.Default.prototype._getIconUrl;
      L.Icon.Default.mergeOptions({
        iconRetinaUrl: 'assets/leaflet/images/marker-icon-2x.png',
        iconUrl: 'assets/leaflet/images/marker-icon.png',
        shadowUrl: 'assets/leaflet/images/marker-shadow.png'
      });
    }

    const defaultState = SUPPORTED_STATES[AppState.selectedState || 'CA'];

    try {
      // Initialize Map
      AppState.map = L.map('accident-map', {
        zoomControl: true,
        attributionControl: true,
        scrollWheelZoom: true,
        preferCanvas: false
      }).setView(defaultState.center, defaultState.zoom);
    } catch (err) {
      console.error('[MapManager] Failed to initialize Leaflet map:', err);
      return;
    }

    // ── Colorful Basemap Tile Layers (No API Key Required) ──

    // 1. OpenStreetMap Standard – Universally recognized, vibrant colorful roads, parks, rivers, towns, highway badges
    const osmStandard = L.tileLayer(
      'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors'
      }
    );

    // 2. Esri World Street Map – High detail highways, contours & arterial networks
    const esriStreet = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri &mdash; OpenStreetMap contributors'
      }
    );

    // 3. Esri World Topo Map – Rich topography and park features
    const esriTopo = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri &mdash; National Geographic, HERE'
      }
    );

    // Add OpenStreetMap Standard as the colorful default
    osmStandard.addTo(AppState.map);

    // Layer switcher control (top right)
    L.control.layers({
      '🌍 OpenStreetMap (Colorful Standard)': osmStandard,
      '🛣️ Esri World Street': esriStreet,
      '🏔️ Esri Topographic': esriTopo
    }, null, { position: 'topright', collapsed: true }).addTo(AppState.map);

    // Emergency Facilities Layer Group
    AppState.facilityMarkersLayer = L.layerGroup().addTo(AppState.map);

    // Map click – place accident marker
    AppState.map.on('click', (e) => {
      MapManager.handleMapClick(e.latlng.lat, e.latlng.lng);
    });

    // Place initial default pin for selected state hub
    this.setDefaultPinForState(AppState.selectedState || 'CA');

    // Load & render US State boundary polygons
    this.loadStateBoundaries();

    // Force multiple resize calls to fix tile rendering
    this.forceResize();

    // Resize on window resize
    window.addEventListener('resize', () => {
      if (AppState.map) AppState.map.invalidateSize();
    });

    console.log('[MapManager] Map initialized successfully on', mapEl.id);
  }

  static forceResize() {
    [50, 150, 300, 600, 1000, 1500, 2500].forEach(delay => {
      setTimeout(() => {
        if (AppState.map) {
          AppState.map.invalidateSize({ animate: false });
        }
      }, delay);
    });
  }

  static async loadStateBoundaries() {
    if (window.FIVE_STATES_GEOJSON) {
      AppState.geoJsonData = window.FIVE_STATES_GEOJSON;
      this.renderStatePolygons();
      return;
    }
    try {
      const res = await fetch('assets/five_states.geojson');
      if (res.ok) {
        AppState.geoJsonData = await res.json();
        this.renderStatePolygons();
      }
    } catch (err) {
      console.warn('Could not load assets/five_states.geojson:', err);
    }
  }

  static renderStatePolygons() {
    if (!AppState.geoJsonData || !AppState.map) return;

    Object.values(AppState.stateLayers).forEach(layer => AppState.map.removeLayer(layer));
    AppState.stateLayers = {};

    // Distinct pastel fill colors per state (for unselected states)
    const stateUnselectedColors = {
      'CA': { color: '#7c3aed', fill: '#ede9fe' }, // Purple
      'FL': { color: '#0891b2', fill: '#cffafe' }, // Cyan
      'TX': { color: '#d97706', fill: '#fef3c7' }, // Amber
      'SC': { color: '#059669', fill: '#d1fae5' }, // Green
      'NY': { color: '#dc2626', fill: '#fee2e2' }  // Red
    };

    AppState.geoJsonData.features.forEach(feat => {
      const abbr = feat.properties.abbr;
      const isSelected = abbr === AppState.selectedState;
      const unselColor = stateUnselectedColors[abbr] || { color: '#94a3b8', fill: '#f1f5f9' };

      const layer = L.geoJSON(feat, {
        style: {
          color: isSelected ? '#0284c7' : unselColor.color,
          weight: isSelected ? 3.5 : 1.5,
          opacity: isSelected ? 1 : 0.6,
          fillColor: isSelected ? '#0284c7' : unselColor.fill,
          fillOpacity: isSelected ? 0.05 : 0.02,
          dashArray: null
        },
        onEachFeature: (feature, polyLayer) => {
          polyLayer.on('click', (e) => {
            MapManager.handleMapClick(e.latlng.lat, e.latlng.lng);
          });
          // Add state label tooltip
          const stateObj = SUPPORTED_STATES[abbr];
          if (stateObj) {
            polyLayer.bindTooltip(`<strong>${stateObj.name}</strong> (${abbr})`, {
              permanent: false,
              sticky: true,
              className: 'state-tooltip'
            });
          }
        }
      }).addTo(AppState.map);

      layer.on('click', (e) => {
        MapManager.handleMapClick(e.latlng.lat, e.latlng.lng);
      });

      AppState.stateLayers[abbr] = layer;
    });

    this.zoomToSelectedState();
  }

  static updatePolygonStyles() {
    const stateUnselectedColors = {
      'CA': { color: '#7c3aed', fill: '#ede9fe' },
      'FL': { color: '#0891b2', fill: '#cffafe' },
      'TX': { color: '#d97706', fill: '#fef3c7' },
      'SC': { color: '#059669', fill: '#d1fae5' },
      'NY': { color: '#dc2626', fill: '#fee2e2' }
    };

    Object.entries(AppState.stateLayers).forEach(([abbr, layer]) => {
      const isSelected = abbr === AppState.selectedState;
      const unselColor = stateUnselectedColors[abbr] || { color: '#94a3b8', fill: '#f1f5f9' };
      layer.setStyle({
        color: isSelected ? '#0284c7' : unselColor.color,
        weight: isSelected ? 3.5 : 1.5,
        opacity: isSelected ? 1 : 0.6,
        fillColor: isSelected ? '#0284c7' : unselColor.fill,
        fillOpacity: isSelected ? 0.05 : 0.02,
        dashArray: null
      });
      if (isSelected) {
        layer.bringToFront();
      }
    });
  }

  static zoomToSelectedState() {
    if (!AppState.map) return;
    const layer = AppState.stateLayers[AppState.selectedState];
    if (layer) {
      AppState.map.fitBounds(layer.getBounds(), { padding: [30, 30], maxZoom: 8, animate: true });
    } else {
      const stateObj = SUPPORTED_STATES[AppState.selectedState];
      if (stateObj) {
        AppState.map.fitBounds(stateObj.bounds, { padding: [30, 30], maxZoom: 8, animate: true });
      }
    }
    this.forceResize();
  }

  static setDefaultPinForState(stateAbbr) {
    const stateObj = SUPPORTED_STATES[stateAbbr];
    if (!stateObj) return;
    const hub = stateObj.hub || stateObj.center;
    this.handleMapClick(hub[0], hub[1]);
  }

  static handleMapClick(lat, lng, severity = null) {
    const stateObj = SUPPORTED_STATES[AppState.selectedState];
    const isInside = GeoValidator.isPointInState([lat, lng], AppState.selectedState);

    const coordsChanged = !AppState.selectedCoordinates ||
      Math.abs(AppState.selectedCoordinates.lat - lat) > 1e-6 ||
      Math.abs(AppState.selectedCoordinates.lng - lng) > 1e-6;

    AppState.selectedCoordinates = { lat, lng };
    AppState.isCoordInsideState = isInside;

    if (coordsChanged) {
      UI.clearEmergencyResults();
    }

    if (AppState.accidentMarker) {
      AppState.map.removeLayer(AppState.accidentMarker);
    }

    let coreClass = '';
    let pulseClass = '';
    let popupTitle = 'Selected Incident Site';
    let popupSeverityBadge = '';

    if (severity) {
      coreClass = `sev-c${severity}`;
      pulseClass = `sev-c${severity}`;
      const sevInfo = SEVERITY_INFO[severity] || SEVERITY_INFO[2];
      popupTitle = `Predicted Severity: ${sevInfo.classText}`;
      popupSeverityBadge = `
        <div style="margin: 4px 0;">
          <span class="badge-sev ${sevInfo.badgeClass}">${sevInfo.title}</span>
        </div>
      `;
    }

    const pinHtml = `
      <div class="custom-accident-pin">
        <div class="pin-pulse ${pulseClass}"></div>
        <div class="pin-core ${coreClass}"></div>
      </div>
    `;

    const customIcon = L.divIcon({
      html: pinHtml,
      className: '',
      iconSize: [26, 26],
      iconAnchor: [13, 13]
    });

    AppState.accidentMarker = L.marker([lat, lng], { icon: customIcon }).addTo(AppState.map);
    AppState.accidentMarker.bindPopup(`
      <div style="font-size: 0.85rem; line-height: 1.4;">
        <strong>${popupTitle}</strong>
        ${popupSeverityBadge}
        <div style="color: #475569; font-size: 0.78rem; margin-top: 4px;">
          <strong>Coordinates:</strong> ${lat.toFixed(5)}, ${lng.toFixed(5)}<br>
          <strong>State:</strong> ${stateObj.name} (${stateObj.abbr})
        </div>
      </div>
    `).openPopup();

    const coordsText = document.getElementById('map-location-coords');
    const statusText = document.getElementById('map-location-status');

    if (coordsText) coordsText.textContent = `Lat: ${lat.toFixed(4)}, Lng: ${lng.toFixed(4)}`;

    if (isInside) {
      if (statusText) {
        statusText.textContent = `Inside ${stateObj.name} boundary (Valid)`;
        statusText.className = 'loc-status-ready';
      }
    } else {
      if (statusText) {
        statusText.textContent = `⚠️ Outside ${stateObj.name} boundary!`;
        statusText.className = 'loc-status-warn';
      }
    }
  }

  static updateMarkerSeverity(severity) {
    if (!AppState.selectedCoordinates) return;
    this.handleMapClick(
      AppState.selectedCoordinates.lat,
      AppState.selectedCoordinates.lng,
      severity
    );
  }

  static clearFacilityMarkers() {
    if (AppState.facilityMarkersLayer) {
      AppState.facilityMarkersLayer.clearLayers();
    }
  }

  static renderFacilityMarkers(facilities) {
    if (!AppState.facilityMarkersLayer) return;
    AppState.facilityMarkersLayer.clearLayers();

    const markers = [];

    facilities.forEach(fac => {
      let iconClass = 'pin-police-station';
      let iconSymbol = '👮';
      let typeLabel = 'Police Department';
      if (fac.type === 'hospital') {
        iconClass = 'pin-hospital-fac';
        iconSymbol = '🏥';
        typeLabel = 'Emergency Hospital';
      } else if (fac.type === 'ambulance') {
        iconClass = 'pin-ambulance-fac';
        iconSymbol = '🚑';
        typeLabel = 'EMS Ambulance Rescue';
      }

      const iconHtml = `
        <div class="custom-facility-pin ${iconClass}">
          <div class="fac-pin-bubble">
            <span class="fac-icon">${iconSymbol}</span>
          </div>
          <div class="fac-pin-pointer"></div>
        </div>
      `;

      const icon = L.divIcon({
        html: iconHtml,
        className: '',
        iconSize: [36, 42],
        iconAnchor: [18, 42],
        popupAnchor: [0, -38]
      });

      const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${fac.lat},${fac.lon}`;

      const marker = L.marker([fac.lat, fac.lon], { icon }).addTo(AppState.facilityMarkersLayer);
      marker.bindPopup(`
        <div style="font-size:0.86rem; line-height:1.45; min-width:180px;">
          <div style="display:flex; align-items:center; gap:6px; margin-bottom:4px;">
            <span style="font-size:1.1rem;">${iconSymbol}</span>
            <strong style="color:#0f172a; font-size:0.92rem;">${fac.name}</strong>
          </div>
          <span style="font-size:0.75rem; font-weight:700; text-transform:uppercase; color:#0284c7; background:#e0f2fe; padding:2px 6px; border-radius:4px;">${typeLabel}</span>
          <div style="color:#64748b; font-size:0.78rem; margin:6px 0 4px;">${fac.address || 'Verified Emergency Station'}</div>
          <div style="font-size:0.8rem; color:#0f172a;">
            <strong>Distance:</strong> ${fac.distanceMiles.toFixed(1)} miles (${(fac.distanceMiles * 1.609).toFixed(1)} km)
          </div>
          <a href="${directionsUrl}" target="_blank" style="color:#0284c7; font-weight:700; text-decoration:underline; font-size:0.82rem; display:inline-block; margin-top:6px;">
            Get Directions →
          </a>
        </div>
      `);
      markers.push(marker);
    });

    // Zoom/fit map to encompass both the accident site and all emergency markers
    if (AppState.accidentMarker && markers.length > 0) {
      const allLayers = [AppState.accidentMarker, ...markers];
      const group = L.featureGroup(allLayers);
      AppState.map.fitBounds(group.getBounds().pad(0.2), { animate: true, maxZoom: 14 });
    }
  }
}

// =============================================================================
// 7. NEARBY POLICE & AMBULANCE SERVICE SEARCH (OPENSTREETMAP)
// =============================================================================

class EmergencyLocator {
  static async searchNearby(lat, lon, stateAbbr, externalSignal = null) {
    const results = [];
    const delta = 0.16; // approx 12-15 miles

    // Live OpenStreetMap Nominatim queries for police, hospitals, ambulances & fire/rescue stations
    const queries = [
      { q: 'police', type: 'police' },
      { q: 'hospital', type: 'hospital' },
      { q: 'ambulance', type: 'ambulance' },
      { q: 'fire station', type: 'ambulance' }
    ];

    let successCount = 0;
    let lastError = null;

    for (const item of queries) {
      if (externalSignal?.aborted) {
        throw new DOMException('Search aborted', 'AbortError');
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4000);
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }

      try {
        const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(item.q)}&format=json&limit=3&viewbox=${lon - delta},${lat + delta},${lon + delta},${lat - delta}&bounded=1`;
        const res = await fetch(url, { signal: controller.signal });

        if (!res.ok) {
          throw new Error(`OpenStreetMap returned status ${res.status}`);
        }

        successCount += 1;
        const list = await res.json();
        list.forEach(node => {
          const nLat = parseFloat(node.lat);
          const nLon = parseFloat(node.lon);
          if (Number.isNaN(nLat) || Number.isNaN(nLon)) return;
          const dist = GeoValidator.distanceInMiles(lat, lon, nLat, nLon);
          const rawName = (node.display_name || '').split(',')[0].trim();
          results.push({
            name: rawName || `${item.type.toUpperCase()} Station`,
            address: node.display_name || '',
            lat: nLat,
            lon: nLon,
            type: item.type,
            distanceMiles: dist
          });
        });
      } catch (err) {
        if (externalSignal?.aborted) {
          throw new DOMException('Search aborted', 'AbortError');
        }
        lastError = err;
      } finally {
        clearTimeout(timeoutId);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    if (successCount === 0 && lastError) {
      throw new Error('Unable to reach OpenStreetMap to fetch nearby emergency services. Please try again.');
    }

    // Deduplicate and sort by distance
    const unique = [];
    const seen = new Set();
    results.forEach(r => {
      const key = `${r.lat.toFixed(4)},${r.lon.toFixed(4)}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(r);
      }
    });

    unique.sort((a, b) => a.distanceMiles - b.distanceMiles);
    return unique.slice(0, 8);
  }
}

// =============================================================================
// 8. PREDICTION ENGINE (FASTAPI INTEGRATION)
// =============================================================================

class PredictionEngine {
  static convertRoadFeatureToPayload(featureSelection) {
    const feature = (featureSelection || '').trim();
    return {
      Junction: feature === 'Junction',
      Traffic_Signal: feature === 'Traffic Signal',
      Crossing: feature === 'Crossing',
      Stop: feature === 'Stop',
      Railway: feature === 'Railway'
    };
  }

  static async executePrediction(formData) {
    const session = AuthService.getSession();
    if (!session) {
      throw new Error('Authentication Expired: Please log in again to make predictions.');
    }

    if (!formData.date) {
      throw new Error('Please select an accident date.');
    }

    if (!formData.time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(formData.time.trim())) {
      throw new Error('Please select a valid Time of Accident (HH:MM).');
    }

    if (!AppState.selectedCoordinates) {
      throw new Error('Please click on the interactive map to select the accident location.');
    }

    if (!AppState.isCoordInsideState) {
      const stateName = SUPPORTED_STATES[formData.state]?.name || formData.state;
      throw new Error(`The selected coordinates are outside ${stateName}. Please click inside the highlighted state boundary.`);
    }

    const roadBooleans = this.convertRoadFeatureToPayload(formData.roadFeature);
    const cleanTime = formData.time.trim();
    const startTimePayload = `${formData.date} ${cleanTime}:00`;

    const payload = {
      Start_Time: startTimePayload,
      accident_time: cleanTime,
      Start_Lat: AppState.selectedCoordinates.lat,
      Start_Lng: AppState.selectedCoordinates.lng,
      State: formData.state,
      Weather_Condition: formData.weather,
      ...roadBooleans
    };

    console.log('[RoadWise AI] Sending prediction payload to FastAPI:', payload);

    let response;
    try {
      response = await fetch(API_CONFIG.PREDICT_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...AuthService.getAuthHeaders()
        },
        body: JSON.stringify(payload)
      });
    } catch (networkError) {
      throw new Error(`API Connection Failed: ${networkError.message}.`);
    }

    if (response.status === 401) {
      AuthService.logout();
      window.location.reload();
      throw new Error('Session expired. Please log in again.');
    }

    const parsed = await safeParseJson(response);

    if (!response.ok) {
      const errorDetail = parsed.data?.detail || response.statusText || `HTTP ${response.status}`;
      throw new Error(`Backend Error (${response.status}): ${errorDetail}`);
    }

    if (parsed.isEmpty || parsed.isInvalidJson || !parsed.data || typeof parsed.data !== 'object') {
      throw new Error('The server returned an empty or incomplete prediction response. Please try again.');
    }

    const apiResult = parsed.data;
    console.log('[RoadWise AI] Received prediction response:', apiResult);

    const explanationData = apiResult.explanation || null;
    const dateStamp = formData.date.replace(/-/g, '');
    const dbId = apiResult.prediction_id;
    const displayId = dbId
      ? `RW-${dateStamp}-${String(dbId).padStart(4, '0')}`
      : `RW-${dateStamp}-EVAL`;

    const completeRecord = {
      prediction_id: displayId,
      db_prediction_id: dbId || null,
      officer_id: session.officerId,
      officer_name: session.officerName,
      assigned_state: session.assignedState,
      accident_date: formData.date,
      accident_time: apiResult.accident_time || cleanTime,
      state: formData.state,
      weather_condition: formData.weather,
      additional_road_feature: formData.roadFeature,
      latitude: AppState.selectedCoordinates.lat,
      longitude: AppState.selectedCoordinates.lng,
      predicted_severity: apiResult.predicted_severity,
      severity_message: apiResult.severity_message || SEVERITY_INFO[apiResult.predicted_severity]?.defaultMsg,
      class_probabilities: apiResult.class_probabilities || {},
      explanation: explanationData,
      saved_to_db: Boolean(apiResult.saved_to_db),
      is_test: Boolean(apiResult.is_test),
      timestamp: apiResult.created_at || new Date().toISOString()
    };

    AppState.currentPredictionResult = completeRecord;

    // Only refresh dashboard counts & MySQL analytics if persisted (never store evaluation predictions)
    if (completeRecord.saved_to_db) {
      await StateAnalysisManager.refresh();
    }

    return completeRecord;
  }
}

// =============================================================================
// 9. STATE-WISE ANALYSIS & COMPARATIVE CHARTS (ALL STATES + PER STATE)
// =============================================================================

class StateAnalysisManager {
  static init() {
    const stateSelect = document.getElementById('analysis-state-select');
    const toggleHistoryBtn = document.getElementById('toggle-state-history-btn');
    const backToAnalysisBtn = document.getElementById('back-to-analysis-btn');
    const exportBtn = document.getElementById('export-history-btn');
    // TEMPORARY_EVALUATION_RESET: Button reference
    const resetTestBtn = document.getElementById('reset-test-predictions-btn');

    const search = document.getElementById('history-search');
    const sevFilter = document.getElementById('history-severity-filter');
    const dateFilter = document.getElementById('history-date-filter');
    const sort = document.getElementById('history-sort');
    const activeTabBtn = document.getElementById('history-tab-active');
    const archivedTabBtn = document.getElementById('history-tab-archived');

    activeTabBtn?.addEventListener('click', () => this.setHistoryArchiveMode('active'));
    archivedTabBtn?.addEventListener('click', () => this.setHistoryArchiveMode('archived'));

    stateSelect?.addEventListener('change', (e) => {
      this.selectState(e.target.value);
    });

    toggleHistoryBtn?.addEventListener('click', () => {
      if (AppState.analysisViewMode === 'charts') {
        this.toggleView('history');
      } else {
        this.toggleView('charts');
      }
    });

    backToAnalysisBtn?.addEventListener('click', () => {
      this.toggleView('charts');
    });

    const triggerHistoryRefresh = () => this.fetchAndRenderHistory(AppState.analysisState);
    search?.addEventListener('input', triggerHistoryRefresh);
    sevFilter?.addEventListener('change', triggerHistoryRefresh);
    dateFilter?.addEventListener('change', triggerHistoryRefresh);
    sort?.addEventListener('change', triggerHistoryRefresh);

    exportBtn?.addEventListener('click', () => {
      this.exportStateHistoryToCsv(AppState.analysisState);
    });

    // TEMPORARY_EVALUATION_RESET: Reset button event handler with confirmation
    resetTestBtn?.addEventListener('click', async () => {
      await this.handleResetTestPredictions();
    });
  }

  // TEMPORARY_EVALUATION_RESET: Reset test predictions handler
  static async handleResetTestPredictions() {
    const confirmed = confirm(
      'Are you sure you want to delete all test prediction records (is_test = TRUE) for your account?\n\n' +
      'Your normal predictions and other officers\' records will remain untouched.'
    );
    if (!confirmed) return;

    const resetBtn = document.getElementById('reset-test-predictions-btn');
    const feedbackEl = document.getElementById('reset-test-feedback');
    const feedbackText = document.getElementById('reset-test-feedback-text');

    if (resetBtn) resetBtn.disabled = true;
    if (feedbackEl) feedbackEl.classList.add('hidden');

    try {
      const res = await fetch(`${API_CONFIG.BASE_URL}/predictions/reset-test`, {
        method: 'POST',
        headers: {
          ...AuthService.getAuthHeaders()
        }
      });

      if (res.status === 401) {
        AuthService.logout();
        window.location.reload();
        return;
      }

      const parsed = await safeParseJson(res);
      if (!res.ok) {
        throw new Error(parsed.data?.detail || `Failed to reset test predictions (HTTP ${res.status}).`);
      }

      if (parsed.isEmpty || parsed.isInvalidJson || !parsed.data || typeof parsed.data !== 'object') {
        throw new Error('The server returned an empty or invalid response while resetting test predictions. Please try again.');
      }

      const data = parsed.data;

      if (feedbackEl && feedbackText) {
        feedbackEl.className = 'alert alert-success';
        feedbackText.textContent = data.message || `Deleted ${data.deleted_count} test prediction record(s).`;
        feedbackEl.classList.remove('hidden');
      }

      await this.refresh();
    } catch (err) {
      if (feedbackEl && feedbackText) {
        feedbackEl.className = 'alert alert-danger';
        feedbackText.textContent = err.message || 'Unable to reset test predictions.';
        feedbackEl.classList.remove('hidden');
      }
    } finally {
      if (resetBtn) resetBtn.disabled = false;
    }
  }

  static selectState(stateAbbr) {
    AppState.analysisState = stateAbbr;
    const badgeEl = document.getElementById('history-state-badge');
    const histTitle = document.getElementById('history-table-title');
    const mainTitle = document.getElementById('state-analysis-main-title');

    if (stateAbbr === 'ALL') {
      if (mainTitle) mainTitle.textContent = 'All States Accident Severity Intelligence';
      if (badgeEl) badgeEl.textContent = 'All Jurisdictions';
      if (histTitle) histTitle.textContent = 'All States Prediction History';
    } else {
      const stateObj = SUPPORTED_STATES[stateAbbr] || SUPPORTED_STATES['CA'];
      if (mainTitle) mainTitle.textContent = `${stateObj.name} Accident Severity Analysis`;
      if (badgeEl) badgeEl.textContent = `${stateObj.name} Records`;
      if (histTitle) histTitle.textContent = `${stateObj.name} Prediction History`;
    }

    this.refresh();
  }

  static toggleView(mode) {
    const chartsView = document.getElementById('state-analysis-dashboard-view');
    const historyView = document.getElementById('state-history-view');
    const toggleBtnText = document.getElementById('toggle-history-btn-text');

    if (mode === 'history') {
      const selectedState = document.getElementById('analysis-state-select')?.value || AppState.analysisState || 'ALL';
      AppState.analysisState = selectedState;
      AppState.analysisViewMode = 'history';
      chartsView?.classList.add('hidden');
      historyView?.classList.remove('hidden');
      if (toggleBtnText) toggleBtnText.textContent = 'Back to Analysis';
      this.fetchAndRenderHistory(selectedState);
    } else {
      AppState.analysisViewMode = 'charts';
      historyView?.classList.add('hidden');
      chartsView?.classList.remove('hidden');
      this.clearStateImage();
      if (toggleBtnText) toggleBtnText.textContent = 'View History';
      this.refresh();
    }
  }

  static clearStateImage() {
    this._imageRenderToken = (this._imageRenderToken || 0) + 1;
    const imgEl = document.getElementById('state-history-image');
    const unavailableEl = document.getElementById('state-image-unavailable');
    if (imgEl) {
      imgEl.onload = null;
      imgEl.onerror = null;
      imgEl.removeAttribute('src');
      imgEl.classList.add('hidden');
    }
    unavailableEl?.classList.add('hidden');
  }

  static getStateImageCandidates(stateKey) {
    const normalized = String(stateKey || '').trim().toLowerCase();
    const stateObj = SUPPORTED_STATES[String(stateKey || '').trim().toUpperCase()];
    const stateName = (stateObj?.name || normalized).toLowerCase();

    // Map known state abbreviations/names to filenames in assets/state_images/
    const explicitFileMap = {
      'ca': ['calfornia.jpg', 'california.jpg', 'california.jpeg', 'california.png', 'california.webp'],
      'california': ['calfornia.jpg', 'california.jpg', 'california.jpeg', 'california.png', 'california.webp'],
      'fl': ['florida.jpg', 'florida.jpeg', 'florida.png', 'florida.webp'],
      'florida': ['florida.jpg', 'florida.jpeg', 'florida.png', 'florida.webp'],
      'tx': ['texas.jpg', 'texas.jpeg', 'texas.png', 'texas.webp'],
      'texas': ['texas.jpg', 'texas.jpeg', 'texas.png', 'texas.webp'],
      'sc': ['south carolina.jpg', 'south carolina.jpeg', 'south carolina.png', 'south carolina.webp'],
      'south carolina': ['south carolina.jpg', 'south carolina.jpeg', 'south carolina.png', 'south carolina.webp'],
      'ny': ['new york.jpg', 'new york.jpeg', 'new york.png', 'new york.webp'],
      'new york': ['new york.jpg', 'new york.jpeg', 'new york.png', 'new york.webp']
    };

    if (explicitFileMap[normalized]) {
      return explicitFileMap[normalized];
    }
    if (explicitFileMap[stateName]) {
      return explicitFileMap[stateName];
    }

    const extensions = ['jpg', 'jpeg', 'png', 'webp'];
    const candidates = [];
    [stateName, stateName.toUpperCase()].forEach(base => {
      if (!base) return;
      extensions.forEach(ext => {
        candidates.push(`${base}.${ext}`);
        candidates.push(`${base}.${ext.toUpperCase()}`);
      });
    });
    return candidates;
  }

  static renderStateImage(stateAbbr) {
    const sectionEl = document.getElementById('state-image-section');
    const imgEl = document.getElementById('state-history-image');
    const unavailableEl = document.getElementById('state-image-unavailable');
    const labelEl = document.getElementById('state-image-label');
    if (!imgEl || !unavailableEl) return;

    const token = (this._imageRenderToken = (this._imageRenderToken || 0) + 1);
    const rawState = String(stateAbbr || 'ALL').trim();
    const upperState = rawState.toUpperCase();

    imgEl.onload = null;
    imgEl.onerror = null;
    imgEl.removeAttribute('src');
    imgEl.classList.add('hidden');
    unavailableEl.classList.add('hidden');

    if (!rawState || upperState === 'ALL') {
      if (labelEl) labelEl.textContent = '';
      sectionEl?.classList.add('hidden');
      return;
    }

    sectionEl?.classList.remove('hidden');

    const stateObj = SUPPORTED_STATES[upperState];
    const displayName = stateObj?.name || rawState;
    if (labelEl) {
      labelEl.textContent = displayName;
    }

    const candidates = this.getStateImageCandidates(rawState);
    if (candidates.length === 0) {
      unavailableEl.classList.remove('hidden');
      return;
    }

    const basePath = 'assets/state_images/';
    let attemptIndex = 0;

    const tryNextCandidate = () => {
      if (token !== this._imageRenderToken) return;
      if (attemptIndex >= candidates.length) {
        imgEl.removeAttribute('src');
        imgEl.classList.add('hidden');
        unavailableEl.classList.remove('hidden');
        return;
      }

      const fileName = candidates[attemptIndex++];
      imgEl.alt = `${displayName} state image`;
      imgEl.onload = () => {
        if (token !== this._imageRenderToken) return;
        unavailableEl.classList.add('hidden');
        imgEl.classList.remove('hidden');
      };
      imgEl.onerror = () => {
        if (token !== this._imageRenderToken) return;
        tryNextCandidate();
      };
      imgEl.src = encodeURI(`${basePath}${fileName}`);
    };

    tryNextCandidate();
  }

  static renderMetrics(stateAbbr, stateStats = null) {
    const stats = stateStats || AppState.analyticsData?.state_stats || {
      total: 0, c1: 0, c2: 0, c3: 0, c4: 0
    };

    const elTotal = document.getElementById('state-stat-total');
    const elC1 = document.getElementById('state-stat-c1');
    const elC2 = document.getElementById('state-stat-c2');
    const elC3 = document.getElementById('state-stat-c3');
    const elC4 = document.getElementById('state-stat-c4');
    const nameLabel = document.getElementById('state-stat-name-label');

    if (elTotal) elTotal.textContent = stats.total || 0;
    if (elC1) elC1.textContent = stats.c1 || 0;
    if (elC2) elC2.textContent = stats.c2 || 0;
    if (elC3) elC3.textContent = stats.c3 || 0;
    if (elC4) elC4.textContent = stats.c4 || 0;
    if (nameLabel) {
      nameLabel.textContent = stateAbbr === 'ALL'
        ? 'All Five Jurisdictions'
        : `${SUPPORTED_STATES[stateAbbr]?.name || stateAbbr} Jurisdiction`;
    }
  }

  static destroyCharts() {
    ['chart1', 'chart2', 'chart3', 'chart4', 'weekdayWeekendChart'].forEach(k => {
      if (AppState.charts[k]) {
        AppState.charts[k].destroy();
        AppState.charts[k] = null;
      }
    });
  }

  static renderCharts(stateAbbr, analytics = null, weekdayData = null) {
    const data = analytics || AppState.analyticsData || {
      state_stats: { total: 0, c1: 0, c2: 0, c3: 0, c4: 0 },
      by_state: {},
      timeline: [],
      weather_distribution: []
    };
    const stateStats = data.state_stats || { total: 0, c1: 0, c2: 0, c3: 0, c4: 0 };

    const chartsGrid = document.getElementById('state-charts-grid');
    const emptyCard = document.getElementById('state-empty-state');
    const emptyTitle = document.getElementById('state-empty-title');
    const emptyDesc = document.getElementById('state-empty-desc');

    const tag1 = document.getElementById('chart-tag-1');
    const title1 = document.getElementById('chart-title-1');
    const tag2 = document.getElementById('chart-tag-2');
    const title2 = document.getElementById('chart-title-2');
    const tag3 = document.getElementById('chart-tag-3');
    const title3 = document.getElementById('chart-title-3');
    const tag4 = document.getElementById('chart-tag-4');
    const title4 = document.getElementById('chart-title-4');

    this.destroyCharts();

    if (!stateStats.total || stateStats.total === 0) {
      if (chartsGrid) chartsGrid.classList.add('hidden');
      if (emptyCard) emptyCard.classList.remove('hidden');
      if (emptyTitle) {
        emptyTitle.textContent = stateAbbr === 'ALL'
          ? 'No Prediction Records Available Yet'
          : `No Predictions Recorded for ${SUPPORTED_STATES[stateAbbr]?.name || stateAbbr}`;
      }
      if (emptyDesc) {
        emptyDesc.textContent = stateAbbr === 'ALL'
          ? 'Complete an accident severity prediction on the Dashboard to populate real-time analytics across jurisdictions.'
          : `There are currently no saved prediction records for ${SUPPORTED_STATES[stateAbbr]?.name || stateAbbr}. Run an accident severity prediction on the Dashboard to populate state-wise charts.`;
      }
      this.renderWeekdayWeekendChart(weekdayData || AppState.weekdayAnalyticsData);
      return;
    }

    if (emptyCard) emptyCard.classList.add('hidden');
    if (chartsGrid) chartsGrid.classList.remove('hidden');

    // =========================================================================
    // CASE 1: ALL STATES COMPARISON VIEW (User Request: Comparison charts based on states)
    // =========================================================================
    if (stateAbbr === 'ALL') {
      if (tag1) tag1.textContent = 'State Comparison';
      if (title1) title1.textContent = 'Incident Volume by State';
      if (tag2) tag2.textContent = 'Cross-State Severity Breakdown';
      if (title2) title2.textContent = 'Severity Class Comparison by State';
      if (tag3) tag3.textContent = 'Overall Share';
      if (title3) title3.textContent = 'Overall Severity Distribution';
      if (tag4) tag4.textContent = 'Historical Timeline';
      if (title4) title4.textContent = 'Prediction Trends Over Time';

      // 1. Chart 1: State Comparison Bar Chart (Total predictions per state)
      const stateKeys = ['CA', 'FL', 'TX', 'SC', 'NY'];
      const stateLabels = stateKeys.map(k => `${k} – ${SUPPORTED_STATES[k].name}`);
      const byState = data.by_state || {};
      const stateTotals = stateKeys.map(k => byState[k]?.total || 0);
      const stateColors = ['#0284c7', '#0d9488', '#ea580c', '#8b5cf6', '#06b6d4'];

      const ctx1 = document.getElementById('chart-severity-doughnut')?.getContext('2d');
      if (ctx1) {
        AppState.charts.chart1 = new Chart(ctx1, {
          type: 'bar',
          data: {
            labels: stateLabels,
            datasets: [{
              label: 'Predictions',
              data: stateTotals,
              backgroundColor: stateColors,
              borderRadius: 6
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: { display: false }
            },
            scales: {
              y: { beginAtZero: true, ticks: { stepSize: 1, precision: 0 } },
              x: { grid: { display: false } }
            }
          }
        });
      }

      // 2. Chart 2: Stacked Bar Chart (Severity distribution comparison by state)
      const c1ByState = stateKeys.map(k => byState[k]?.c1 || 0);
      const c2ByState = stateKeys.map(k => byState[k]?.c2 || 0);
      const c3ByState = stateKeys.map(k => byState[k]?.c3 || 0);
      const c4ByState = stateKeys.map(k => byState[k]?.c4 || 0);

      const ctx2 = document.getElementById('chart-severity-bar')?.getContext('2d');
      if (ctx2) {
        AppState.charts.chart2 = new Chart(ctx2, {
          type: 'bar',
          data: {
            labels: stateKeys,
            datasets: [
              { label: 'Class 1 (Minor)', data: c1ByState, backgroundColor: '#10b981' },
              { label: 'Class 2 (Moderate)', data: c2ByState, backgroundColor: '#eab308' },
              { label: 'Class 3 (Serious)', data: c3ByState, backgroundColor: '#f97316' },
              { label: 'Class 4 (Severe)', data: c4ByState, backgroundColor: '#ef4444' }
            ]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: { position: 'bottom', labels: { boxWidth: 12, padding: 12 } }
            },
            scales: {
              x: { stacked: true, grid: { display: false } },
              y: { stacked: true, beginAtZero: true, ticks: { stepSize: 1, precision: 0 } }
            }
          }
        });
      }

      // 3. Chart 3: Overall Severity Distribution (Doughnut Chart)
      const totC1 = stateStats.c1 || 0;
      const totC2 = stateStats.c2 || 0;
      const totC3 = stateStats.c3 || 0;
      const totC4 = stateStats.c4 || 0;

      const ctx3 = document.getElementById('chart-trend-line')?.getContext('2d');
      if (ctx3) {
        AppState.charts.chart3 = new Chart(ctx3, {
          type: 'doughnut',
          data: {
            labels: ['Class 1 (Minor)', 'Class 2 (Moderate)', 'Class 3 (Serious)', 'Class 4 (Severe)'],
            datasets: [{
              data: [totC1, totC2, totC3, totC4],
              backgroundColor: ['#10b981', '#eab308', '#f97316', '#ef4444'],
              borderWidth: 2,
              borderColor: '#ffffff',
              hoverOffset: 6
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: { position: 'bottom', labels: { boxWidth: 12, padding: 12 } }
            },
            cutout: '62%'
          }
        });
      }

      // 4. Chart 4: Overall Timeline Trends
      const timeline = data.timeline || [];
      const sortedDates = timeline.map(t => t.date);
      const dateCounts = timeline.map(t => t.count);

      const ctx4 = document.getElementById('chart-weather-bar')?.getContext('2d');
      if (ctx4) {
        AppState.charts.chart4 = new Chart(ctx4, {
          type: 'line',
          data: {
            labels: sortedDates,
            datasets: [{
              label: 'Predictions',
              data: dateCounts,
              borderColor: '#0284c7',
              backgroundColor: 'rgba(2, 132, 199, 0.12)',
              fill: true,
              tension: 0.35,
              pointBackgroundColor: '#0284c7',
              pointBorderColor: '#ffffff',
              pointRadius: 5
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
              y: { beginAtZero: true, ticks: { stepSize: 1, precision: 0 } },
              x: { grid: { display: false } }
            }
          }
        });
      }

    } else {
      // =======================================================================
      // CASE 2: SINGLE STATE FOCUS VIEW
      // =======================================================================
      if (tag1) tag1.textContent = 'Severity Share';
      if (title1) title1.textContent = 'Severity Distribution';
      if (tag2) tag2.textContent = 'Class Comparison';
      if (title2) title2.textContent = 'Severity Comparison';
      if (tag3) tag3.textContent = 'Timeline Analysis';
      if (title3) title3.textContent = 'Prediction Trends Over Time';
      if (tag4) tag4.textContent = 'Environmental Correlation';
      if (title4) title4.textContent = 'Weather-Based Distribution';

      const c1 = stateStats.c1 || 0;
      const c2 = stateStats.c2 || 0;
      const c3 = stateStats.c3 || 0;
      const c4 = stateStats.c4 || 0;

      // Chart 1: Doughnut Chart
      const ctx1 = document.getElementById('chart-severity-doughnut')?.getContext('2d');
      if (ctx1) {
        AppState.charts.chart1 = new Chart(ctx1, {
          type: 'doughnut',
          data: {
            labels: ['Class 1 (Minor)', 'Class 2 (Moderate)', 'Class 3 (Serious)', 'Class 4 (Severe)'],
            datasets: [{
              data: [c1, c2, c3, c4],
              backgroundColor: ['#10b981', '#eab308', '#f97316', '#ef4444'],
              borderWidth: 2,
              borderColor: '#ffffff',
              hoverOffset: 6
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: { position: 'bottom', labels: { boxWidth: 12, padding: 12 } }
            },
            cutout: '62%'
          }
        });
      }

      // Chart 2: Bar Chart
      const ctx2 = document.getElementById('chart-severity-bar')?.getContext('2d');
      if (ctx2) {
        AppState.charts.chart2 = new Chart(ctx2, {
          type: 'bar',
          data: {
            labels: ['Class 1', 'Class 2', 'Class 3', 'Class 4'],
            datasets: [{
              label: 'Predictions',
              data: [c1, c2, c3, c4],
              backgroundColor: ['#10b981', '#eab308', '#f97316', '#ef4444'],
              borderRadius: 6
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
              y: { beginAtZero: true, ticks: { stepSize: 1, precision: 0 } },
              x: { grid: { display: false } }
            }
          }
        });
      }

      // Chart 3: Line Chart
      const timeline = data.timeline || [];
      const sortedDates = timeline.map(t => t.date);
      const dateCounts = timeline.map(t => t.count);
      const ctx3 = document.getElementById('chart-trend-line')?.getContext('2d');
      if (ctx3) {
        AppState.charts.chart3 = new Chart(ctx3, {
          type: 'line',
          data: {
            labels: sortedDates,
            datasets: [{
              label: 'Predictions',
              data: dateCounts,
              borderColor: '#0284c7',
              backgroundColor: 'rgba(2, 132, 199, 0.12)',
              fill: true,
              tension: 0.35,
              pointBackgroundColor: '#0284c7',
              pointBorderColor: '#ffffff',
              pointRadius: 5
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
              y: { beginAtZero: true, ticks: { stepSize: 1, precision: 0 } },
              x: { grid: { display: false } }
            }
          }
        });
      }

      // Chart 4: Weather Bar Chart
      const weatherList = data.weather_distribution || [];
      const weatherLabels = weatherList.map(w => w.weather);
      const weatherData = weatherList.map(w => w.count);
      const palette = ['#0d9488', '#0284c7', '#0ea5e9', '#14b8a6', '#38bdf8', '#2dd4bf', '#64748b'];
      const bgColors = weatherLabels.map((_, i) => palette[i % palette.length]);

      const ctx4 = document.getElementById('chart-weather-bar')?.getContext('2d');
      if (ctx4) {
        AppState.charts.chart4 = new Chart(ctx4, {
          type: 'bar',
          data: {
            labels: weatherLabels,
            datasets: [{
              label: 'Predictions',
              data: weatherData,
              backgroundColor: bgColors,
              borderRadius: 6
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
              y: { beginAtZero: true, ticks: { stepSize: 1, precision: 0 } },
              x: { grid: { display: false } }
            }
          }
        });
      }
    }

    // Render the additional Weekday vs Weekend Accident Severity Analysis graph
    this.renderWeekdayWeekendChart(weekdayData || AppState.weekdayAnalyticsData);
  }

  static renderWeekdayWeekendChart(weekdayData) {
    const emptyEl = document.getElementById('weekday-weekend-empty');
    const bodyEl = document.getElementById('weekday-weekend-body');
    const insightEl = document.getElementById('weekday-weekend-insight');

    if (AppState.charts.weekdayWeekendChart) {
      AppState.charts.weekdayWeekendChart.destroy();
      AppState.charts.weekdayWeekendChart = null;
    }

    if (!weekdayData || !weekdayData.has_sufficient_data || weekdayData.total_records === 0) {
      if (bodyEl) bodyEl.classList.add('hidden');
      if (emptyEl) emptyEl.classList.remove('hidden');
      return;
    }

    if (emptyEl) emptyEl.classList.add('hidden');
    if (bodyEl) bodyEl.classList.remove('hidden');
    if (insightEl) {
      insightEl.textContent = weekdayData.insight || '';
    }

    const wd = weekdayData.weekdays || { '1': 0, '2': 0, '3': 0, '4': 0 };
    const we = weekdayData.weekends || { '1': 0, '2': 0, '3': 0, '4': 0 };

    const ctx = document.getElementById('chart-weekday-weekend')?.getContext('2d');
    if (ctx && window.Chart) {
      AppState.charts.weekdayWeekendChart = new Chart(ctx, {
        type: 'bar',
        data: {
          labels: ['Weekdays (Mon–Fri)', 'Weekends (Sat–Sun)'],
          datasets: [
            {
              label: 'Class 1 (Minor)',
              data: [wd['1'] || 0, we['1'] || 0],
              backgroundColor: '#10b981',
              borderRadius: 5
            },
            {
              label: 'Class 2 (Moderate)',
              data: [wd['2'] || 0, we['2'] || 0],
              backgroundColor: '#eab308',
              borderRadius: 5
            },
            {
              label: 'Class 3 (Serious)',
              data: [wd['3'] || 0, we['3'] || 0],
              backgroundColor: '#f97316',
              borderRadius: 5
            },
            {
              label: 'Class 4 (Severe)',
              data: [wd['4'] || 0, we['4'] || 0],
              backgroundColor: '#ef4444',
              borderRadius: 5
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            title: {
              display: true,
              text: 'Weekday vs Weekend Accident Severity Analysis',
              font: { size: 14, weight: '700', family: 'Outfit' },
              color: '#0f172a',
              padding: { bottom: 12 }
            },
            legend: {
              position: 'bottom',
              labels: { boxWidth: 12, padding: 14 }
            }
          },
          scales: {
            x: {
              title: {
                display: true,
                text: 'Day Category',
                font: { size: 12, weight: '600' },
                color: '#475569'
              },
              grid: { display: false }
            },
            y: {
              title: {
                display: true,
                text: 'Number of Predictions',
                font: { size: 12, weight: '600' },
                color: '#475569'
              },
              beginAtZero: true,
              ticks: { stepSize: 1, precision: 0 }
            }
          }
        }
      });
    }
  }

  static setHistoryArchiveMode(mode) {
    AppState.historyArchiveMode = mode === 'archived' ? 'archived' : 'active';
    const activeTabBtn = document.getElementById('history-tab-active');
    const archivedTabBtn = document.getElementById('history-tab-archived');
    const isArchived = AppState.historyArchiveMode === 'archived';

    activeTabBtn?.classList.toggle('active', !isArchived);
    activeTabBtn?.setAttribute('aria-selected', String(!isArchived));
    archivedTabBtn?.classList.toggle('active', isArchived);
    archivedTabBtn?.setAttribute('aria-selected', String(isArchived));

    this.fetchAndRenderHistory(AppState.analysisState);
  }

  static showHistoryFeedback(message, isError = false) {
    const el = document.getElementById('history-action-feedback');
    const textEl = document.getElementById('history-action-feedback-text');
    if (!el || !textEl) return;
    el.className = `alert ${isError ? 'alert-danger' : 'alert-success'}`;
    textEl.textContent = message;
    el.classList.remove('hidden');
  }

  static async handleArchiveToggle(dbPredictionId, action, btnEl = null) {
    if (!dbPredictionId) return;
    if (action === 'archive') {
      const ok = confirm(
        'Archive this prediction record?\n\n' +
        'It will be moved to Archived Predictions and excluded from active dashboard statistics. You can restore it anytime.'
      );
      if (!ok) return;
    }

    if (btnEl) btnEl.disabled = true;
    const loadingBanner = document.getElementById('history-loading-banner');
    loadingBanner?.classList.remove('hidden');

    try {
      const res = await fetch(`${API_CONFIG.BASE_URL}/predictions/${dbPredictionId}/${action}`, {
        method: 'PATCH',
        headers: AuthService.getAuthHeaders()
      });

      if (res.status === 401) {
        AuthService.logout();
        window.location.reload();
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Failed to ${action} prediction record.`);
      }

      this.showHistoryFeedback(
        data.message || `Prediction ${action === 'archive' ? 'archived' : 'restored'} successfully.`
      );
      await this.refresh();
    } catch (err) {
      this.showHistoryFeedback(err.message || `Unable to ${action} prediction record.`, true);
      if (btnEl) btnEl.disabled = false;
    } finally {
      loadingBanner?.classList.add('hidden');
    }
  }

  static async fetchAndRenderHistory(stateAbbr) {
    if (AppState.analysisViewMode === 'history') {
      this.renderStateImage(stateAbbr);
    }
    if (!AuthService.isAuthenticated()) return;

    const loadingBanner = document.getElementById('history-loading-banner');
    loadingBanner?.classList.remove('hidden');

    const searchVal = (document.getElementById('history-search')?.value || '').trim();
    const sevVal = document.getElementById('history-severity-filter')?.value || 'ALL';
    const dateVal = document.getElementById('history-date-filter')?.value || '';
    const sortVal = document.getElementById('history-sort')?.value || 'newest';

    const params = new URLSearchParams({
      state: stateAbbr || 'ALL',
      severity: sevVal,
      sort: sortVal,
      archived: AppState.historyArchiveMode === 'archived' ? 'true' : 'false'
    });
    if (dateVal) params.set('accident_date', dateVal);
    if (searchVal) params.set('search', searchVal);

    try {
      const res = await fetch(`${API_CONFIG.BASE_URL}/predictions/history?${params.toString()}`, {
        headers: AuthService.getAuthHeaders()
      });
      if (res.status === 401) {
        AuthService.logout();
        window.location.reload();
        return;
      }
      if (res.ok) {
        const data = await res.json();
        AppState.historyRecords = (data.records || []).map(r => ({
          ...r,
          prediction_id: r.display_id || `RW-${r.prediction_id}`,
          db_prediction_id: r.prediction_id
        }));
      }
    } catch (err) {
      console.warn('Failed to fetch prediction history from MySQL:', err);
      this.showHistoryFeedback('Unable to load prediction records.', true);
    } finally {
      loadingBanner?.classList.add('hidden');
    }

    this.renderStateHistoryTable(stateAbbr);
  }

  static renderStateHistoryTable(stateAbbr) {
    const tbody = document.getElementById('history-table-body');
    const table = document.getElementById('history-table');
    const emptyState = document.getElementById('history-empty-state');
    const emptyMsg = document.getElementById('empty-state-msg');
    const emptyTitle = document.getElementById('history-empty-state-title');
    if (!tbody) return;

    const isArchivedView = AppState.historyArchiveMode === 'archived';
    const list = [...AppState.historyRecords];
    tbody.innerHTML = '';

    if (list.length === 0) {
      table.style.display = 'none';
      emptyState.classList.remove('hidden');
      if (emptyTitle) {
        if (isArchivedView) {
          emptyTitle.textContent = stateAbbr === 'ALL'
            ? 'No Archived Predictions'
            : `No Archived Predictions for ${SUPPORTED_STATES[stateAbbr]?.name || stateAbbr}`;
        } else {
          emptyTitle.textContent = stateAbbr === 'ALL'
            ? 'No Prediction Records Found'
            : `No Prediction Records Found for ${SUPPORTED_STATES[stateAbbr]?.name || stateAbbr}`;
        }
      }
      if (emptyMsg) {
        emptyMsg.textContent = isArchivedView
          ? 'Predictions you archive will appear here and can be restored at any time.'
          : 'No accident severity predictions match the current filters.';
      }
      return;
    }

    table.style.display = 'table';
    emptyState.classList.add('hidden');

    list.forEach(rec => {
      const sevInfo = SEVERITY_INFO[rec.predicted_severity] || SEVERITY_INFO[2];
      const timeStr = rec.accident_time
        ? rec.accident_time
        : (rec.timestamp
          ? new Date(rec.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : '--:--');
      const locStr = (rec.latitude && rec.longitude)
        ? `${Number(rec.latitude).toFixed(4)}, ${Number(rec.longitude).toFixed(4)}`
        : 'N/A';

      const archiveOrRestoreBtn = isArchivedView
        ? `<button type="button" class="btn btn-sm btn-restore-record restore-record-btn" data-db-id="${rec.db_prediction_id}" title="Restore to active history">Restore</button>`
        : `<button type="button" class="btn btn-sm btn-archive-icon archive-record-btn" data-db-id="${rec.db_prediction_id}" title="Archive prediction" aria-label="Archive prediction">
             <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="15" height="15">
               <polyline points="21 8 21 21 3 21 3 8"></polyline>
               <rect x="1" y="3" width="22" height="5"></rect>
               <line x1="10" y1="12" x2="14" y2="12"></line>
             </svg>
           </button>`;

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><span class="id-badge">${rec.prediction_id}</span></td>
        <td>${rec.accident_date}</td>
        <td><span style="font-size:0.78rem; color:#64748b;">${timeStr}</span></td>
        <td><strong>${rec.officer_name || `Officer #${rec.officer_id}`}</strong></td>
        <td><strong>${rec.state}</strong></td>
        <td>${rec.weather_condition}</td>
        <td>${rec.additional_road_feature}</td>
        <td><span class="badge-sev ${sevInfo.badgeClass}">${sevInfo.classText}</span></td>
        <td><span style="font-family:monospace; font-size:0.78rem;">${locStr}</span></td>
        <td class="history-actions-cell">
          <button type="button" class="btn btn-sm btn-outline view-detail-btn" data-id="${rec.prediction_id}">
            Inspect
          </button>
          ${archiveOrRestoreBtn}
        </td>
      `;
      tbody.appendChild(tr);
    });

    tbody.querySelectorAll('.view-detail-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.getAttribute('data-id');
        UI.showDetailModal(id);
      });
    });

    tbody.querySelectorAll('.archive-record-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const dbId = e.currentTarget.getAttribute('data-db-id');
        this.handleArchiveToggle(dbId, 'archive', e.currentTarget);
      });
    });

    tbody.querySelectorAll('.restore-record-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const dbId = e.currentTarget.getAttribute('data-db-id');
        this.handleArchiveToggle(dbId, 'restore', e.currentTarget);
      });
    });
  }

  static async refresh() {
    if (!AuthService.isAuthenticated()) return;
    const stateAbbr = AppState.analysisState || 'ALL';

    try {
      const [analyticsRes, weekdayRes] = await Promise.all([
        fetch(`${API_CONFIG.BASE_URL}/predictions/analytics?state=${encodeURIComponent(stateAbbr)}`, {
          headers: AuthService.getAuthHeaders()
        }),
        fetch(`${API_CONFIG.BASE_URL}/predictions/analytics/weekdays?state=${encodeURIComponent(stateAbbr)}`, {
          headers: AuthService.getAuthHeaders()
        })
      ]);

      if (analyticsRes.status === 401 || weekdayRes.status === 401) {
        AuthService.logout();
        window.location.reload();
        return;
      }

      if (analyticsRes.ok) {
        AppState.analyticsData = await analyticsRes.json();
        RecordRepository.updateStats(AppState.analyticsData.dashboard_stats);
        this.renderMetrics(stateAbbr, AppState.analyticsData.state_stats);
      }

      if (weekdayRes.ok) {
        AppState.weekdayAnalyticsData = await weekdayRes.json();
      }
    } catch (err) {
      console.warn('Failed to fetch analytics from MySQL:', err);
    }

    if (AppState.analysisViewMode === 'charts') {
      this.renderCharts(stateAbbr, AppState.analyticsData, AppState.weekdayAnalyticsData);
    } else {
      await this.fetchAndRenderHistory(stateAbbr);
    }
  }

  static exportStateHistoryToCsv(stateAbbr) {
    let records;
    if (stateAbbr === 'ALL') {
      records = [...AppState.historyRecords];
    } else {
      records = AppState.historyRecords.filter(r => r.state === stateAbbr);
    }

    if (!records || records.length === 0) {
      alert('No records available to export.');
      return;
    }

    const headers = [
      'Prediction_ID',
      'Prediction_Date',
      'Prediction_Time',
      'Officer_ID',
      'State',
      'Weather_Condition',
      'Additional_Road_Feature',
      'Predicted_Severity',
      'Severity_Title',
      'Latitude',
      'Longitude'
    ];

    const rows = records.map(r => {
      const timeStr = r.accident_time
        ? r.accident_time
        : (r.timestamp
          ? new Date(r.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : '');
      return [
        `"${r.prediction_id}"`,
        `"${r.accident_date}"`,
        `"${timeStr}"`,
        `"${r.officer_id}"`,
        `"${r.state}"`,
        `"${r.weather_condition}"`,
        `"${r.additional_road_feature}"`,
        r.predicted_severity,
        `"${SEVERITY_INFO[r.predicted_severity]?.title || ''}"`,
        r.latitude,
        r.longitude
      ];
    });

    const csvContent = [headers.join(','), ...rows.map(e => e.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `roadwise_ai_${stateAbbr.toLowerCase()}_history_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }
}

// =============================================================================
// 10. UI RENDERING & EVENT CONTROLLERS
// =============================================================================

class UI {
  static init() {
    this.bindAuthEvents();
    this.bindNavigationEvents();
    this.bindFormEvents();
    StateAnalysisManager.init();
    this.checkInitialSession();
    this.updateHeaderDate();
    this.checkApiHealth();
  }

  static updateHeaderDate() {
    const el = document.getElementById('current-date-display');
    if (el) {
      const options = { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' };
      el.textContent = new Date().toLocaleDateString('en-US', options);
    }
  }

  static async checkApiHealth() {
    const light = document.getElementById('api-status-light');
    const text = document.getElementById('api-status-text');
    try {
      const res = await fetch(API_CONFIG.BASE_URL + '/', { method: 'GET' });
      if (res.ok) {
        if (light) light.className = 'status-indicator-light';
        if (text) text.textContent = 'Active (Render)';
      } else {
        if (light) light.className = 'status-indicator-light warming';
        if (text) text.textContent = 'Cold Start / Warming';
      }
    } catch (e) {
      if (light) light.className = 'status-indicator-light warming';
      if (text) text.textContent = 'Warming Up';
    }
  }

  static async checkInitialSession() {
    const session = await AuthService.verifySession();
    const loginScreen = document.getElementById('login-screen');
    const appWorkspace = document.getElementById('app-workspace');

    if (session) {
      loginScreen.classList.add('hidden');
      appWorkspace.classList.remove('hidden');
      this.populateOfficerProfile(session);
      MapManager.init();
      await RecordRepository.load();
    } else {
      loginScreen.classList.remove('hidden');
      appWorkspace.classList.add('hidden');
    }
  }

  static populateOfficerProfile(session) {
    const nameEl = document.getElementById('header-officer-greeting');
    const deptEl = document.getElementById('header-department');
    const sNameEl = document.getElementById('sidebar-officer-name');
    const sBadgeEl = document.getElementById('sidebar-officer-badge');
    const avatarEl = document.getElementById('officer-avatar-initials');

    if (nameEl) nameEl.textContent = session.officerName || session.email;
    if (deptEl) deptEl.textContent = session.assignedState ? `Assigned State: ${session.assignedState}` : 'Highway Patrol';
    if (sNameEl) sNameEl.textContent = session.officerName || session.email;
    if (sBadgeEl) sBadgeEl.textContent = session.assignedState ? `State: ${session.assignedState}` : `Officer #${session.officerId}`;
    if (avatarEl) {
      const initials = (session.officerName || 'PO')
        .split(' ')
        .filter(Boolean)
        .map(n => n[0])
        .join('')
        .slice(-2)
        .toUpperCase();
      avatarEl.textContent = initials;
    }
  }

  static bindAuthEvents() {
    const loginForm = document.getElementById('login-form');
    const loginAlert = document.getElementById('login-alert');
    const loginAlertMsg = document.getElementById('login-alert-msg');
    const togglePassBtn = document.getElementById('toggle-password-btn');
    const passInput = document.getElementById('officer-password-input');
    const idInput = document.getElementById('officer-id-input');
    const logoutBtn = document.getElementById('logout-btn');

    const forgotLink = document.getElementById('forgot-password-link');
    const forgotModal = document.getElementById('forgot-password-modal');
    const closeForgot = document.getElementById('close-forgot-modal');
    const ackForgot = document.getElementById('ack-forgot-modal');

    if (togglePassBtn) {
      togglePassBtn.addEventListener('click', () => {
        const isPass = passInput.getAttribute('type') === 'password';
        passInput.setAttribute('type', isPass ? 'text' : 'password');
      });
    }

    if (forgotLink) {
      forgotLink.addEventListener('click', () => forgotModal.classList.remove('hidden'));
    }
    if (closeForgot) {
      closeForgot.addEventListener('click', () => forgotModal.classList.add('hidden'));
    }
    if (ackForgot) {
      ackForgot.addEventListener('click', () => forgotModal.classList.add('hidden'));
    }

    if (loginForm) {
      loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        loginAlert.classList.add('hidden');

        try {
          const session = await AuthService.login(idInput.value, passInput.value);
          document.getElementById('login-screen').classList.add('hidden');
          document.getElementById('app-workspace').classList.remove('hidden');
          this.populateOfficerProfile(session);
          MapManager.init();
          await RecordRepository.load();
        } catch (err) {
          loginAlertMsg.textContent = err.message;
          loginAlert.classList.remove('hidden');
        }
      });
    }

    if (logoutBtn) {
      logoutBtn.addEventListener('click', () => {
        if (confirm('Are you sure you want to log out of the police prediction terminal?')) {
          AuthService.logout();
          window.location.reload();
        }
      });
    }
  }

  static bindNavigationEvents() {
    const navDashboard = document.getElementById('nav-dashboard');
    const navStateAnalysis = document.getElementById('nav-state-analysis');
    const navTimeDetector = document.getElementById('nav-time-detector');
    const secDashboard = document.getElementById('section-dashboard');
    const secStateAnalysis = document.getElementById('section-state-analysis');
    const secTimeDetector = document.getElementById('section-time-detector');
    const sidebar = document.getElementById('app-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    const mobileMenuBtn = document.getElementById('mobile-menu-toggle');

    const closeMobileSidebar = () => {
      sidebar?.classList.remove('sidebar-open');
      backdrop?.classList.add('hidden');
    };

    mobileMenuBtn?.addEventListener('click', () => {
      const isOpen = sidebar?.classList.toggle('sidebar-open');
      backdrop?.classList.toggle('hidden', !isOpen);
    });
    backdrop?.addEventListener('click', closeMobileSidebar);

    const activateTab = (tabName) => {
      navDashboard?.classList.toggle('active', tabName === 'dashboard');
      navStateAnalysis?.classList.toggle('active', tabName === 'state-analysis');
      navTimeDetector?.classList.toggle('active', tabName === 'time-detector');

      secDashboard?.classList.toggle('hidden', tabName !== 'dashboard');
      secStateAnalysis?.classList.toggle('hidden', tabName !== 'state-analysis');
      secTimeDetector?.classList.toggle('hidden', tabName !== 'time-detector');

      AppState.currentTab = tabName;
      closeMobileSidebar();
    };

    navDashboard?.addEventListener('click', () => {
      activateTab('dashboard');
      MapManager.forceResize();
    });

    navStateAnalysis?.addEventListener('click', () => {
      activateTab('state-analysis');
      StateAnalysisManager.refresh();
    });

    navTimeDetector?.addEventListener('click', () => {
      activateTab('time-detector');
      if (typeof TimeDetectorManager !== 'undefined') {
        TimeDetectorManager.onTabActivated();
      }
    });
  }

  static bindFormEvents() {
    const dateInput = document.getElementById('accident-date');
    const timeInput = document.getElementById('accident-time');
    const accidentStateSelect = document.getElementById('accident-state');
    const mapStateSelect = document.getElementById('map-state-select');
    const recenterBtn = document.getElementById('recenter-map-btn');
    const form = document.getElementById('prediction-form');
    const predictBtn = document.getElementById('predict-btn');
    const btnText = document.getElementById('predict-btn-text');
    const spinner = document.getElementById('predict-spinner');
    const valAlert = document.getElementById('form-validation-alert');
    const valText = document.getElementById('form-validation-text');

    // Default date to today and time to current HH:MM
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    if (dateInput) {
      dateInput.value = todayStr;
      dateInput.addEventListener('change', () => {
        this.checkFutureDateForNearbyBtn();
      });
    }
    if (timeInput) {
      const hh = String(now.getHours()).padStart(2, '0');
      const mm = String(now.getMinutes()).padStart(2, '0');
      timeInput.value = `${hh}:${mm}`;
    }

    // Two-way synchronization between Prediction Form state dropdown & Map state dropdown
    accidentStateSelect?.addEventListener('change', (e) => {
      AppState.selectedState = e.target.value;
      if (mapStateSelect) mapStateSelect.value = e.target.value;
      MapManager.updatePolygonStyles();
      MapManager.zoomToSelectedState();
      MapManager.setDefaultPinForState(AppState.selectedState);
    });

    mapStateSelect?.addEventListener('change', (e) => {
      AppState.selectedState = e.target.value;
      if (accidentStateSelect) accidentStateSelect.value = e.target.value;
      MapManager.updatePolygonStyles();
      MapManager.zoomToSelectedState();
      MapManager.setDefaultPinForState(AppState.selectedState);
    });

    recenterBtn?.addEventListener('click', () => {
      MapManager.zoomToSelectedState();
    });

    // Form submission
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      valAlert.classList.add('hidden');

      // Immediately clear previous emergency-service results and cancel any in-flight OSM request
      this.clearEmergencyResults();

      const formData = {
        date: dateInput.value,
        time: timeInput ? timeInput.value : '',
        state: accidentStateSelect ? accidentStateSelect.value : AppState.selectedState,
        weather: document.getElementById('accident-weather').value,
        roadFeature: document.getElementById('road-feature-select').value
      };

      predictBtn.disabled = true;
      btnText.textContent = 'Computing Severity...';
      spinner.classList.remove('hidden');

      try {
        const result = await PredictionEngine.executePrediction(formData);
        this.renderPredictionResult(result);
        MapManager.updateMarkerSeverity(result.predicted_severity);
      } catch (err) {
        valText.textContent = err.message;
        valAlert.classList.remove('hidden');
      } finally {
        predictBtn.disabled = false;
        btnText.textContent = 'Predict Severity';
        spinner.classList.add('hidden');
      }
    });

    // Nearby facilities handler
    const findNearbyBtn = document.getElementById('find-nearby-btn');
    const mapFindNearbyBtn = document.getElementById('map-find-nearby-btn');
    const closeNearbyBtn = document.getElementById('close-nearby-panel');

    findNearbyBtn?.addEventListener('click', () => {
      const pred = AppState.currentPredictionResult;
      const lat = pred?.latitude ?? AppState.selectedCoordinates?.lat;
      const lng = pred?.longitude ?? AppState.selectedCoordinates?.lng;
      const state = pred?.state ?? AppState.selectedState;

      if (lat == null || lng == null) {
        alert('Please complete a prediction or select an accident location on the map first.');
        return;
      }
      this.fetchAndRenderNearbyServices(lat, lng, state, {
        sourceBtn: findNearbyBtn,
        scrollMap: true
      });
    });

    mapFindNearbyBtn?.addEventListener('click', () => {
      const pred = AppState.currentPredictionResult;
      const lat = pred?.latitude ?? AppState.selectedCoordinates?.lat;
      const lng = pred?.longitude ?? AppState.selectedCoordinates?.lng;
      const state = pred?.state ?? AppState.selectedState;

      if (lat == null || lng == null) {
        alert('Please select an accident location on the map first.');
        return;
      }
      this.fetchAndRenderNearbyServices(lat, lng, state, {
        sourceBtn: mapFindNearbyBtn,
        scrollMap: true
      });
    });

    closeNearbyBtn?.addEventListener('click', () => {
      this.clearEmergencyResults();
    });

    // Detail modal close buttons
    document.getElementById('close-detail-modal')?.addEventListener('click', () => {
      document.getElementById('detail-modal').classList.add('hidden');
    });
    document.getElementById('dismiss-detail-modal')?.addEventListener('click', () => {
      document.getElementById('detail-modal').classList.add('hidden');
    });
  }

  static checkFutureDateForNearbyBtn() {
    const btn = document.getElementById('find-nearby-btn');
    const tooltip = document.getElementById('nearby-status-tooltip');
    if (!btn) return;

    if (AppState.selectedCoordinates) {
      btn.disabled = false;
      if (tooltip) tooltip.textContent = '✓ Displays verified police (👮), hospital (🏥), and ambulance (🚑) symbols on the map.';
      btn.classList.add('active-glow');
    } else {
      btn.disabled = true;
      if (tooltip) tooltip.textContent = 'Click on map to select an accident location first.';
      btn.classList.remove('active-glow');
    }
  }

  static renderPredictionResult(record) {
    const section = document.getElementById('result-section');
    const card = document.getElementById('result-card');
    const metaInfo = document.getElementById('result-meta-info');
    const classText = document.getElementById('result-class-text');
    const sevTitle = document.getElementById('result-severity-title');
    const sevMsg = document.getElementById('result-severity-message');
    const probList = document.getElementById('prob-bars-list');

    const sState = document.getElementById('summary-state');
    const sDate = document.getElementById('summary-date');
    const sTime = document.getElementById('summary-time');
    const sWeather = document.getElementById('summary-weather');
    const sFeature = document.getElementById('summary-feature');
    const sCoords = document.getElementById('summary-coords');

    const sevNum = Number(record.predicted_severity);
    const sevInfo = SEVERITY_INFO[sevNum] || SEVERITY_INFO[2];

    card.className = `card result-card ${sevInfo.cssClass}`;
    if (metaInfo) {
      metaInfo.textContent = `Prediction ID: ${record.prediction_id} • Timestamp: ${new Date(record.timestamp).toLocaleString()}`;
    }
    if (classText) classText.textContent = sevInfo.classText;
    if (sevTitle) sevTitle.textContent = sevInfo.title;
    if (sevMsg) sevMsg.textContent = record.severity_message;

    if (sState) sState.textContent = `${record.state} – ${SUPPORTED_STATES[record.state]?.name || ''}`;
    if (sDate) sDate.textContent = record.accident_date;
    if (sTime) sTime.textContent = record.accident_time || '--:--';
    if (sWeather) sWeather.textContent = record.weather_condition;
    if (sFeature) sFeature.textContent = record.additional_road_feature;
    if (sCoords) sCoords.textContent = `${Number(record.latitude).toFixed(4)}, ${Number(record.longitude).toFixed(4)}`;

    if (probList && record.class_probabilities) {
      probList.innerHTML = '';
      [1, 2, 3, 4].forEach(cls => {
        const rawProb = record.class_probabilities[String(cls)] || 0;
        const pct = (rawProb * 100).toFixed(1);
        const row = document.createElement('div');
        row.className = 'prob-row';
        row.innerHTML = `
          <div class="prob-label-wrap">
            <span style="color:#0f172a;">Class ${cls} (${SEVERITY_INFO[cls].title.split(' ')[0]})</span>
            <strong style="color:${SEVERITY_INFO[cls].color};">${pct}%</strong>
          </div>
          <div class="prob-track">
            <div class="prob-fill prob-fill-${cls}" style="width: ${pct}%;"></div>
          </div>
        `;
        probList.appendChild(row);
      });
    }

    section.classList.remove('hidden');
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });

    this.checkFutureDateForNearbyBtn();
    this.renderExplainableAI(record);
  }

  static renderExplainableAI(record) {
    const xaiCard = document.getElementById('xai-explanation-card');
    const xaiContent = document.getElementById('xai-content-wrap');
    const xaiUnavail = document.getElementById('xai-unavailable-msg');
    const xaiUnavailText = document.getElementById('xai-unavail-text');
    const badgeEl = document.getElementById('xai-target-class-badge');
    const narrativeEl = document.getElementById('xai-narrative-text');
    const listEl = document.getElementById('xai-factors-list');

    if (!xaiCard) return;

    // Destroy existing SHAP chart if present to prevent canvas overlap
    if (AppState.charts.shapChart) {
      AppState.charts.shapChart.destroy();
      AppState.charts.shapChart = null;
    }

    const explanation = record.explanation;

    // If explanation is missing or status is not success, display clear fallback
    if (!explanation || explanation.status !== 'success' || !Array.isArray(explanation.top_features)) {
      if (xaiContent) xaiContent.classList.add('hidden');
      if (xaiUnavail) {
        xaiUnavail.classList.remove('hidden');
        if (explanation && explanation.message) {
          xaiUnavailText.textContent = explanation.message;
        } else {
          xaiUnavailText.textContent = 'Explanation is temporarily unavailable. The severity prediction was completed successfully.';
        }
      }
      return;
    }

    // Explanation is present and valid
    if (xaiUnavail) xaiUnavail.classList.add('hidden');
    if (xaiContent) xaiContent.classList.remove('hidden');

    const sevNum = Number(record.predicted_severity);
    const sevInfo = SEVERITY_INFO[sevNum] || SEVERITY_INFO[2];

    if (badgeEl) {
      badgeEl.textContent = explanation.target_class_label || `Predicted: ${sevInfo.classText}`;
    }

    // C. Dynamic human-readable explanation narrative
    if (narrativeEl) {
      narrativeEl.textContent = explanation.summary_text ||
        `The model arrived at ${sevInfo.classText} based on the balance of geographical location, incident magnitude, and road conditions.`;
    }

    // A. Top Influencing Factors List
    if (listEl) {
      listEl.innerHTML = '';
      explanation.top_features.forEach((feat, index) => {
        const isTowards = feat.direction === 'towards';
        const sign = feat.contribution > 0 ? '+' : '';
        const pillClass = isTowards ? 'pill-towards' : 'pill-away';
        const badgeClass = isTowards ? 'badge-towards' : 'badge-away';
        const dirLabel = isTowards ? 'Towards Class' : 'Away from Class';
        const dirIcon = isTowards ? '▲' : '▼';

        const rawValDisplay = (feat.feature_value !== undefined && feat.feature_value !== null)
          ? `Input value: ${feat.feature_value}`
          : '';

        const row = document.createElement('div');
        row.className = 'xai-factor-row';
        row.innerHTML = `
          <div class="xai-factor-left">
            <span class="xai-rank-badge">#${index + 1}</span>
            <div class="xai-factor-info">
              <span class="xai-factor-name" title="${feat.display_name}">${feat.display_name}</span>
              ${rawValDisplay ? `<span class="xai-factor-val">${rawValDisplay}</span>` : ''}
            </div>
          </div>
          <div class="xai-factor-right">
            <span class="xai-contribution-pill ${pillClass}">${sign}${Number(feat.contribution).toFixed(4)}</span>
            <span class="xai-direction-badge ${badgeClass}">${dirIcon} ${dirLabel}</span>
          </div>
        `;
        listEl.appendChild(row);
      });
    }

    // B. SHAP Contribution Visualization (Horizontal Bar Chart)
    const ctx = document.getElementById('xai-shap-chart')?.getContext('2d');
    if (ctx && window.Chart) {
      // Sort features by absolute contribution descending
      const sorted = [...explanation.top_features].sort((a, b) => b.abs_contribution - a.abs_contribution);

      const labels = sorted.map(f => f.display_name.length > 28 ? f.display_name.slice(0, 27) + '…' : f.display_name);
      const values = sorted.map(f => f.contribution);
      const bgColors = sorted.map(f => f.contribution >= 0 ? '#0284c7' : '#ea580c');
      const hoverColors = sorted.map(f => f.contribution >= 0 ? '#0369a1' : '#c2410c');

      AppState.charts.shapChart = new Chart(ctx, {
        type: 'bar',
        data: {
          labels: labels,
          datasets: [{
            label: 'SHAP Contribution',
            data: values,
            backgroundColor: bgColors,
            hoverBackgroundColor: hoverColors,
            borderRadius: 5,
            borderSkipped: false
          }]
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                title: (items) => {
                  const idx = items[0].dataIndex;
                  return sorted[idx].display_name;
                },
                label: (item) => {
                  const val = item.raw;
                  const sign = val > 0 ? '+' : '';
                  const dir = val >= 0 ? 'Pushed towards predicted class' : 'Pushed away from predicted class';
                  return [` Contribution: ${sign}${Number(val).toFixed(4)}`, ` Direction: ${dir}`];
                }
              }
            }
          },
          scales: {
            x: {
              grid: { color: 'rgba(0, 0, 0, 0.06)' },
              ticks: {
                font: { size: 11, family: 'Inter' },
                callback: (v) => (v > 0 ? `+${v}` : `${v}`)
              }
            },
            y: {
              grid: { display: false },
              ticks: {
                font: { size: 11, family: 'Inter', weight: 600 },
                color: '#1e293b'
              }
            }
          }
        }
      });
    }
  }

  static clearEmergencyResults() {
    AppState.emergencyServicesVisible = false;
    if (AppState.nearbyAbortController) {
      AppState.nearbyAbortController.abort();
      AppState.nearbyAbortController = null;
    }
    AppState.nearbyRequestId += 1;

    MapManager.clearFacilityMarkers();

    const nearbyPanel = document.getElementById('nearby-results-panel');
    const listEl = document.getElementById('nearby-facility-list');
    if (listEl) listEl.innerHTML = '';
    if (nearbyPanel) nearbyPanel.classList.add('hidden');
    document.getElementById('map-loader')?.classList.add('hidden');
  }

  static async fetchAndRenderNearbyServices(lat, lon, stateAbbr, options = {}) {
    const { sourceBtn = null, scrollMap = false } = options;
    const nearbyPanel = document.getElementById('nearby-results-panel');
    const listEl = document.getElementById('nearby-facility-list');

    // Clear previous results & abort any in-flight OSM request
    this.clearEmergencyResults();
    AppState.emergencyServicesVisible = true;

    const requestId = AppState.nearbyRequestId;
    const controller = new AbortController();
    AppState.nearbyAbortController = controller;

    if (sourceBtn) {
      sourceBtn.disabled = true;
      sourceBtn.dataset.prevHtml = sourceBtn.innerHTML;
      sourceBtn.innerHTML = `<span>Searching Emergency Stations...</span>`;
    }
    document.getElementById('map-loader')?.classList.remove('hidden');

    try {
      const facilities = await EmergencyLocator.searchNearby(
        lat,
        lon,
        stateAbbr,
        controller.signal
      );

      // Ignore stale response if hidden or a newer prediction/search has started
      if (!AppState.emergencyServicesVisible || requestId !== AppState.nearbyRequestId || controller.signal.aborted) {
        return;
      }

      MapManager.clearFacilityMarkers();
      this.renderNearbyFacilities(facilities);
      if (facilities.length > 0) {
        MapManager.renderFacilityMarkers(facilities);
      }
      nearbyPanel?.classList.remove('hidden');

      if (scrollMap) {
        document.getElementById('accident-map')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } catch (err) {
      if (err.name === 'AbortError' || requestId !== AppState.nearbyRequestId) {
        return;
      }
      MapManager.clearFacilityMarkers();
      if (listEl) {
        listEl.innerHTML = `
          <div style="grid-column: 1 / -1; padding: 20px; text-align: center; color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px;">
            ${err.message || 'Failed to fetch nearby emergency services from OpenStreetMap.'}
          </div>
        `;
      }
      nearbyPanel?.classList.remove('hidden');
    } finally {
      if (sourceBtn) {
        sourceBtn.disabled = false;
        if (sourceBtn.dataset.prevHtml) sourceBtn.innerHTML = sourceBtn.dataset.prevHtml;
      }
      if (requestId === AppState.nearbyRequestId) {
        document.getElementById('map-loader')?.classList.add('hidden');
        if (AppState.nearbyAbortController === controller) {
          AppState.nearbyAbortController = null;
        }
      }
    }
  }

  static renderNearbyFacilities(facilities) {
    const listEl = document.getElementById('nearby-facility-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (facilities.length === 0) {
      listEl.innerHTML = `
        <div style="grid-column: 1 / -1; padding: 20px; text-align: center; color: #64748b;">
          No nearby emergency services found for this location.
        </div>
      `;
      return;
    }

    facilities.forEach(fac => {
      let pillClass = 'fac-police';
      let icon = '👮';
      let label = 'Police Department';
      if (fac.type === 'hospital') {
        pillClass = 'fac-hospital';
        icon = '🏥';
        label = 'Hospital / Medical';
      } else if (fac.type === 'ambulance') {
        pillClass = 'fac-ambulance';
        icon = '🚑';
        label = 'EMS Ambulance Service';
      }

      const card = document.createElement('div');
      card.className = 'facility-card';
      const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${fac.lat},${fac.lon}`;

      card.innerHTML = `
        <div class="fac-header">
          <span class="fac-type-pill ${pillClass}">${icon} ${label}</span>
          <span class="fac-dist">${fac.distanceMiles.toFixed(1)} mi (${(fac.distanceMiles * 1.609).toFixed(1)} km)</span>
        </div>
        <div class="fac-name">${fac.name}</div>
        <div class="fac-addr">${fac.address.slice(0, 95)}</div>
        <a href="${directionsUrl}" target="_blank" class="fac-directions-link">
          Directions on Map →
        </a>
      `;
      listEl.appendChild(card);
    });
  }

  static showDetailModal(predictionId) {
    const record = AppState.historyRecords.find(r => r.prediction_id === predictionId);
    if (!record) return;

    const modal = document.getElementById('detail-modal');
    document.getElementById('modal-prediction-id').textContent = record.prediction_id;
    document.getElementById('modal-timestamp').textContent = `Recorded: ${new Date(record.timestamp).toLocaleString()}`;
    document.getElementById('modal-officer').textContent = `${record.officer_id} (${record.officer_name || 'Officer'})`;
    document.getElementById('modal-date').textContent = record.accident_date;
    const modalAccTime = document.getElementById('modal-accident-time');
    if (modalAccTime) modalAccTime.textContent = record.accident_time || '--:--';
    document.getElementById('modal-state').textContent = `${record.state} – ${SUPPORTED_STATES[record.state]?.name || ''}`;
    document.getElementById('modal-weather').textContent = record.weather_condition;
    document.getElementById('modal-feature').textContent = record.additional_road_feature;
    document.getElementById('modal-coords').textContent = `${Number(record.latitude).toFixed(4)}, ${Number(record.longitude).toFixed(4)}`;

    const sevNum = Number(record.predicted_severity);
    const sevInfo = SEVERITY_INFO[sevNum] || SEVERITY_INFO[2];
    const badge = document.getElementById('modal-severity-badge');
    const title = document.getElementById('modal-severity-title');
    const desc = document.getElementById('modal-severity-desc');

    if (badge) {
      badge.textContent = sevInfo.classText;
      badge.className = `severity-badge-modal ${sevInfo.badgeClass}`;
    }
    if (title) title.textContent = sevInfo.title;
    if (desc) desc.textContent = record.severity_message;

    const probList = document.getElementById('modal-prob-list');
    if (probList && record.class_probabilities) {
      probList.innerHTML = '';
      [1, 2, 3, 4].forEach(c => {
        const p = (record.class_probabilities[String(c)] || 0) * 100;
        const div = document.createElement('div');
        div.className = 'prob-row';
        div.innerHTML = `
          <div class="prob-label-wrap">
            <span>Class ${c}</span>
            <strong style="color:${SEVERITY_INFO[c].color}">${p.toFixed(1)}%</strong>
          </div>
          <div class="prob-track">
            <div class="prob-fill prob-fill-${c}" style="width:${p}%"></div>
          </div>
        `;
        probList.appendChild(div);
      });
    }

    modal.classList.remove('hidden');

    setTimeout(() => {
      const container = document.getElementById('modal-mini-map');
      if (AppState.modalMiniMap) {
        AppState.modalMiniMap.remove();
        AppState.modalMiniMap = null;
      }
      AppState.modalMiniMap = L.map(container, {
        zoomControl: false,
        attributionControl: false
      }).setView([record.latitude, record.longitude], 12);

      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18 }).addTo(AppState.modalMiniMap);
      L.marker([record.latitude, record.longitude]).addTo(AppState.modalMiniMap)
        .bindPopup(`<strong>${record.prediction_id}</strong><br>Severity: Class ${record.predicted_severity}`).openPopup();
    }, 200);
  }
}

// =============================================================================
// 11. ACCIDENT-PRONE TIME DETECTOR MODULE (Historical Analytics)
// =============================================================================
// Independent historical analytics module using FastAPI /time-detector endpoints.
// Supports only the 5 RoadWise AI states (CA, FL, TX, SC, NY) and historical years.
// Uses historical Us_Accidents.csv records only (no ML predictions).
class TimeDetectorManager {
  static initialized = false;
  static optionsLoaded = false;
  static hourlyChart = null;

  static init() {
    if (this.initialized) return;
    this.initialized = true;

    const stateEl = document.getElementById('td-state-select');
    const yearEl = document.getElementById('td-year-select');
    const dayTypeEl = document.getElementById('td-day-type');
    const resetBtn = document.getElementById('td-reset-btn');

    stateEl?.addEventListener('change', async () => {
      await this.loadYearsForState(stateEl.value);
      await this.fetchAndRenderAnalysis();
    });

    yearEl?.addEventListener('change', () => this.fetchAndRenderAnalysis());
    dayTypeEl?.addEventListener('change', () => this.fetchAndRenderAnalysis());

    resetBtn?.addEventListener('click', async () => {
      if (stateEl) stateEl.value = 'CA';
      if (dayTypeEl) dayTypeEl.value = 'all';
      await this.loadYearsForState('CA');
      if (yearEl) yearEl.value = 'ALL';
      await this.fetchAndRenderAnalysis();
    });
  }

  static async onTabActivated() {
    this.init();
    if (!AuthService.isAuthenticated()) return;
    if (!this.optionsLoaded) {
      await this.loadInitialOptions();
    }
    await this.fetchAndRenderAnalysis();
  }

  static setLoading(isLoading) {
    const loadingEl = document.getElementById('td-loading-banner');
    if (loadingEl) {
      loadingEl.classList.toggle('hidden', !isLoading);
    }
  }

  static setError(message) {
    const errorEl = document.getElementById('td-error-banner');
    const errorText = document.getElementById('td-error-text');
    if (!errorEl || !errorText) return;
    if (message) {
      errorText.textContent = message;
      errorEl.classList.remove('hidden');
    } else {
      errorText.textContent = '';
      errorEl.classList.add('hidden');
    }
  }

  static async loadInitialOptions() {
    const stateEl = document.getElementById('td-state-select');
    this.setLoading(true);
    this.setError('');

    try {
      const res = await fetch(`${API_CONFIG.BASE_URL}/time-detector/options?state=CA`, {
        headers: AuthService.getAuthHeaders(),
      });
      if (res.status === 401) {
        AuthService.logout();
        window.location.reload();
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to load state and year options.');
      }

      const data = await res.json();
      if (stateEl) {
        stateEl.innerHTML = '';
        (data.states || []).forEach((s) => {
          const opt = document.createElement('option');
          opt.value = s.code;
          opt.textContent = `${s.code} – ${s.name}`;
          stateEl.appendChild(opt);
        });
        stateEl.value = 'CA';
      }

      this.populateYearDropdown(data.years || []);
      this.optionsLoaded = true;
    } catch (err) {
      this.setError(err.message || 'Unable to load Accident-Prone Time Detector options.');
    } finally {
      this.setLoading(false);
    }
  }

  static async loadYearsForState(stateCode) {
    const yearEl = document.getElementById('td-year-select');
    const prevYear = yearEl?.value || 'ALL';

    try {
      const res = await fetch(
        `${API_CONFIG.BASE_URL}/time-detector/options?state=${encodeURIComponent(stateCode)}`,
        { headers: AuthService.getAuthHeaders() }
      );
      if (res.ok) {
        const data = await res.json();
        this.populateYearDropdown(data.years || [], prevYear);
      }
    } catch (err) {
      console.warn('Failed to load years for state:', err);
      this.populateYearDropdown([]);
    }
  }

  static populateYearDropdown(years, preferredYear = 'ALL') {
    const yearEl = document.getElementById('td-year-select');
    if (!yearEl) return;

    yearEl.innerHTML = '<option value="ALL">All Years</option>';
    years.forEach((y) => {
      const opt = document.createElement('option');
      opt.value = String(y.year);
      opt.textContent = `${y.year}`;
      yearEl.appendChild(opt);
    });

    const hasPreferred = years.some((y) => String(y.year) === String(preferredYear));
    yearEl.value = hasPreferred ? String(preferredYear) : 'ALL';
  }

  static async fetchAndRenderAnalysis() {
    if (!AuthService.isAuthenticated()) return;

    const stateVal = document.getElementById('td-state-select')?.value || 'CA';
    const yearVal = document.getElementById('td-year-select')?.value || 'ALL';
    const dayTypeVal = document.getElementById('td-day-type')?.value || 'all';

    this.setError('');
    this.setLoading(true);

    const params = new URLSearchParams({
      state: stateVal,
      year: yearVal,
      day_type: dayTypeVal,
    });

    try {
      const res = await fetch(`${API_CONFIG.BASE_URL}/time-detector/analysis?${params.toString()}`, {
        headers: AuthService.getAuthHeaders(),
      });
      if (res.status === 401) {
        AuthService.logout();
        window.location.reload();
        return;
      }
      const parsed = await safeParseJson(res);
      if (!res.ok) {
        throw new Error(parsed.data?.detail || `Failed to analyze historical accident times (HTTP ${res.status}).`);
      }

      if (parsed.isEmpty || parsed.isInvalidJson || !parsed.data || typeof parsed.data !== 'object') {
        throw new Error('The server returned an empty or invalid response from Time Analysis. Please try again.');
      }

      const data = parsed.data;

      this.renderDashboard(data);
    } catch (err) {
      this.setError(err.message || 'Unable to fetch historical time analysis.');
    } finally {
      this.setLoading(false);
    }
  }

  static renderDashboard(data) {
    this.renderSummaryCards(data.summary);
    this.renderHourlyChart(data.hourly_frequency || [], data.summary?.peak_hour?.hour);
    this.renderHeatmap(data.heatmap || { rows: [], max_cell_count: 0, peak_cell: null });
    this.renderWeatherAndLighting(data.peak_hours_analysis || {});
    this.renderInsights(data.insights || []);
    this.renderRecommendations(data.recommendations || []);
  }

  static renderSummaryCards(summary = {}) {
    const totalEl = document.getElementById('td-stat-total');
    const peakHourEl = document.getElementById('td-stat-peak-hour');
    const peakHourSubEl = document.getElementById('td-stat-peak-hour-sub');
    const peakDayEl = document.getElementById('td-stat-peak-day');
    const peakDaySubEl = document.getElementById('td-stat-peak-day-sub');
    const peakIntervalEl = document.getElementById('td-stat-peak-interval');
    const peakIntervalSubEl = document.getElementById('td-stat-peak-interval-sub');

    const total = Number(summary.total_accidents || 0);
    if (totalEl) totalEl.textContent = total.toLocaleString();

    const ph = summary.peak_hour || {};
    if (peakHourEl) peakHourEl.textContent = ph.range_label || 'N/A';
    if (peakHourSubEl) {
      peakHourSubEl.textContent = total > 0 ? 'Highest hourly frequency' : 'No matching records';
    }

    const pd = summary.peak_day || {};
    if (peakDayEl) peakDayEl.textContent = pd.day || 'N/A';
    if (peakDaySubEl) {
      peakDaySubEl.textContent = total > 0 ? 'Highest daily frequency' : 'No matching records';
    }

    const pi = summary.peak_interval || {};
    if (peakIntervalEl) peakIntervalEl.textContent = pi.label || 'N/A';
    if (peakIntervalSubEl) {
      peakIntervalSubEl.textContent = total > 0 ? 'Highest frequency time window' : 'No matching records';
    }
  }

  static renderHourlyChart(hourlyData, peakHour) {
    const canvas = document.getElementById('td-hourly-chart');
    if (!canvas || typeof Chart === 'undefined') return;

    if (this.hourlyChart) {
      this.hourlyChart.destroy();
    }

    const labels = hourlyData.map((d) => d.label);
    const counts = hourlyData.map((d) => d.count);
    const colors = hourlyData.map((d) =>
      d.hour === peakHour && d.count > 0 ? '#e11d48' : '#0284c7'
    );

    this.hourlyChart = new Chart(canvas.getContext('2d'), {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: 'Historical Accidents',
            data: counts,
            backgroundColor: colors,
            borderRadius: 5,
            maxBarThickness: 28,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#0f172a',
            padding: 10,
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                return hourlyData[idx]?.range_label || items[0]?.label || '';
              },
              label: (ctx) => ` ${Number(ctx.parsed.y).toLocaleString()} historical accidents`,
            },
          },
        },
        scales: {
          x: {
            title: { display: true, text: 'Hour of Day' },
            grid: { display: false },
            ticks: { maxRotation: 45, minRotation: 0, font: { size: 11 } },
          },
          y: {
            beginAtZero: true,
            title: { display: true, text: 'Historical Accident Count' },
            ticks: { precision: 0 },
          },
        },
      },
    });
  }

  static renderHeatmap(heatmap) {
    const container = document.getElementById('td-heatmap-container');
    if (!container) return;

    const rows = heatmap.rows || [];
    const maxCount = Number(heatmap.max_cell_count || 0);
    const peakCell = heatmap.peak_cell || {};

    let html = '<table class="td-heatmap-table"><thead><tr><th>Day \\ Hour</th>';
    for (let h = 0; h < 24; h++) {
      html += `<th>${String(h).padStart(2, '0')}</th>`;
    }
    html += '</tr></thead><tbody>';

    rows.forEach((row) => {
      html += `<tr><td class="td-heatmap-day-label">${row.day}</td>`;
      (row.hours || []).forEach((cnt, hr) => {
        const level = this.getHeatLevel(cnt, maxCount);
        const isPeak =
          maxCount > 0 &&
          row.day_index === peakCell.day_index &&
          hr === peakCell.hour;
        const peakClass = isPeak ? ' td-heat-peak' : '';
        const hrLabel = this.formatHourRange(hr);
        const tooltipText = `${row.day} • ${hrLabel}: ${Number(cnt).toLocaleString()} historical accidents${isPeak ? ' (Highest)' : ''}`;

        html += `<td class="td-heat-cell td-heat-${level}${peakClass}" data-tip="${this.escapeHtml(tooltipText)}" title="${this.escapeHtml(tooltipText)}">${cnt > 0 ? this.formatCompact(cnt) : '0'}</td>`;
      });
      html += '</tr>';
    });

    html += '</tbody></table>';
    container.innerHTML = html;
    this.bindHeatmapTooltips(container);
  }

  static bindHeatmapTooltips(container) {
    let tipEl = document.getElementById('td-heatmap-tooltip');
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.id = 'td-heatmap-tooltip';
      tipEl.className = 'td-heatmap-tooltip hidden';
      document.body.appendChild(tipEl);
    }

    container.querySelectorAll('.td-heat-cell').forEach((cell) => {
      cell.addEventListener('mouseenter', (e) => {
        const text = e.currentTarget.getAttribute('data-tip');
        if (!text) return;
        tipEl.textContent = text;
        tipEl.classList.remove('hidden');
      });
      cell.addEventListener('mousemove', (e) => {
        tipEl.style.left = `${e.clientX + 12}px`;
        tipEl.style.top = `${e.clientY - 36}px`;
      });
      cell.addEventListener('mouseleave', () => {
        tipEl.classList.add('hidden');
      });
    });
  }

  static formatHourRange(h) {
    const start12 = h === 0 ? '12 AM' : h < 12 ? `${h} AM` : h === 12 ? '12 PM' : `${h - 12} PM`;
    return `${start12} (${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59)`;
  }

  static getHeatLevel(count, maxCount) {
    if (!count || count <= 0 || !maxCount) return 0;
    const ratio = count / maxCount;
    if (ratio <= 0.15) return 1;
    if (ratio <= 0.35) return 2;
    if (ratio <= 0.60) return 3;
    if (ratio <= 0.85) return 4;
    return 5;
  }

  static formatCompact(n) {
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
  }

  static renderWeatherAndLighting(peakAnalysis) {
    const subEl = document.getElementById('td-peak-conditions-sub');
    if (subEl) {
      const labels = peakAnalysis.peak_hours_labels || [];
      subEl.textContent = labels.length
        ? `Peak hours analyzed: ${labels.join(', ')}`
        : 'No peak-hour records available for the current filters';
    }

    this.renderBreakdown('td-weather-breakdown', peakAnalysis.weather_conditions || [], false);
    this.renderBreakdown('td-lighting-breakdown', peakAnalysis.lighting_conditions || [], true);
  }

  static renderBreakdown(elementId, items, isLighting) {
    const el = document.getElementById(elementId);
    if (!el) return;

    if (!items.length) {
      el.innerHTML = '<p class="td-empty-note">No historical records available for the selected filters.</p>';
      return;
    }

    el.innerHTML = items
      .map((item) => `
        <div class="td-breakdown-item">
          <div class="td-breakdown-meta">
            <span>${this.escapeHtml(item.condition)}</span>
            <span class="td-breakdown-count">${item.percentage}%</span>
          </div>
          <div class="td-progress-track">
            <div class="td-progress-fill ${isLighting ? 'lighting' : ''}" style="width: ${Math.min(100, Math.max(2, item.percentage))}%"></div>
          </div>
        </div>
      `)
      .join('');
  }

  static renderInsights(items) {
    const el = document.getElementById('td-insights-list');
    if (!el) return;
    if (!items.length) {
      el.innerHTML = '<li class="td-insight-item td-insight-0">No insights available for the selected filters.</li>';
      return;
    }
    el.innerHTML = items
      .map((txt, idx) => `
        <li class="td-insight-item td-insight-${idx % 5}">
          <span class="td-insight-dot"></span>
          <span>${this.escapeHtml(txt)}</span>
        </li>
      `)
      .join('');
  }

  static renderRecommendations(items) {
    const el = document.getElementById('td-recommendations-list');
    if (!el) return;
    if (!items.length) {
      el.innerHTML = '<li class="td-rec-item">No recommendations available for the selected filters.</li>';
      return;
    }
    el.innerHTML = items
      .map((txt, idx) => `
        <li class="td-rec-item">
          <span class="td-rec-badge">${String(idx + 1).padStart(2, '0')}</span>
          <span class="td-rec-text">${this.escapeHtml(txt)}</span>
        </li>
      `)
      .join('');
  }

  static escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

// =============================================================================
// 12. DOM READY INITIALIZATION
// =============================================================================
document.addEventListener('DOMContentLoaded', () => {
  UI.init();
});
