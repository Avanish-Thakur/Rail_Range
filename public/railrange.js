(() => {
  const style = document.createElement("style");
  style.textContent = `
    #railrange { display:none; margin:30px auto; }
    #railrange .rw-panel { background:#fff; border:1px solid #e3eaf2; border-radius:14px; padding:20px; margin-bottom:16px; }
    #railrange .rw-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:14px; }
    #railrange .rw-stat { background:#f3f6fb; border-radius:12px; padding:18px; }
    #railrange .rw-stat strong { display:block; font-size:30px; margin-top:8px; }
    #railrange input { padding:11px; border:1px solid #cbd5e1; border-radius:7px; max-width:100%; }
    #railrange button { cursor:pointer; padding:10px 15px; border:0; border-radius:7px; background:#1769aa; color:white; font-weight:600; }
    #railrange button.secondary { background:#64748b; }
    #railrange button.resolve { background:#16804a; }
    #railrange table { width:100%; border-collapse:collapse; min-width:650px; }
    #railrange th,#railrange td { text-align:left; padding:12px; border-bottom:1px solid #e3eaf2; font-size:13px; }
    #railrange th { background:#f3f6fb; }
    #railrange .rw-table-wrap { overflow-x:auto; }
    #railrange .rw-muted { color:#64748b; font-size:13px; }
    #railrange .rw-status { display:inline-block; padding:4px 8px; border-radius:20px; background:#fee2e2; color:#991b1b; font-size:11px; font-weight:bold; }
    #railrange .rw-status.resolved { background:#dcfce7; color:#166534; }
    #railrange .rw-error { color:#b91c1c; margin-top:10px; }
    #railrange pre { white-space:pre-wrap; overflow-wrap:anywhere; background:#f3f6fb; padding:12px; border-radius:8px; }
    @media(max-width:600px) { #railrange .rw-panel { padding:14px; } }
  `;
  document.head.appendChild(style);

  const dashboard = document.getElementById("railrange");
  if (!dashboard) return;

  let adminToken = "";
  let refreshTimer = null;

  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, c => ({
      "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
    })[c]);

  async function api(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: {
        "Authorization": `Bearer ${adminToken}`,
        ...(options.headers || {})
      }
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(data.error || `Request failed (${response.status})`);
    }
    return data;
  }

  function showMessage(message, isError = false) {
    const content = document.getElementById("rwContent");
    const isDashboardVisible = content.style.display !== "none";
    const element = document.getElementById(
      isDashboardVisible ? "rwContentMessage" : "rwLoginMessage"
    );

    if (!element) return;

    element.textContent = message;
    element.className = isError ? "rw-error" : "rw-muted";
  }

  function renderStats(data) {
    const values = [
      ["Total incidents", data.total],
      ["Open incidents", data.open],
      ["Acknowledged", data.acknowledged],
      ["Resolved", data.resolved],
      ["Last 24 hours", data.last_24_hours]
    ];

    document.getElementById("rwStats").innerHTML = values.map(([label, value]) => `
      <div class="rw-stat">
        <span class="rw-muted">${escapeHtml(label)}</span>
        <strong>${Number(value || 0)}</strong>
      </div>
    `).join("");

    document.getElementById("rwSeverity").innerHTML =
      (data.bySeverity || []).length
        ? data.bySeverity.map(item =>
            `<span>${escapeHtml(item.severity)}: <b>${Number(item.count)}</b></span>`
          ).join(" &nbsp; | &nbsp; ")
        : "No severity data";
  }

  function renderIncidents(incidents) {
    const body = document.getElementById("rwIncidentRows");

    if (!incidents.length) {
      body.innerHTML = '<tr><td colspan="6">No incidents recorded.</td></tr>';
      return;
    }

    body.innerHTML = incidents.map(item => `
      <tr>
        <td>${escapeHtml(item.title)}</td>
        <td>${escapeHtml(item.severity)}</td>
        <td><span class="rw-status ${item.status === "RESOLVED" ? "resolved" : ""}">${escapeHtml(item.status)}</span></td>
        <td>${escapeHtml(item.instance || "-")}</td>
        <td>${escapeHtml(item.started_at ? new Date(item.started_at).toLocaleString() : "-")}</td>
        <td>
          <button class="secondary" data-view="${escapeHtml(item.incident_id)}">Details</button>
          ${item.status !== "RESOLVED"
            ? `<button class="resolve" data-resolve="${escapeHtml(item.incident_id)}">Resolve</button>`
            : ""}
        </td>
      </tr>
    `).join("");

    body.querySelectorAll("[data-view]").forEach(button => {
      button.addEventListener("click", () => viewIncident(button.dataset.view));
    });

    body.querySelectorAll("[data-resolve]").forEach(button => {
      button.addEventListener("click", () => resolveIncident(button.dataset.resolve));
    });
  }

  async function viewIncident(id) {
    try {
      const data = await api("/api/admin/incidents/" + encodeURIComponent(id));
      const incident = data.incident;
      const traceId = incident.trace_id || "";
      const grafanaHost = window.location.hostname.replace(/-8080(?=\.|$)/, "-3001");
      const grafanaPane = {
        fo5: {
          datasource: "tempo",
          queries: [{
            refId: "A",
            datasource: { type: "tempo", uid: "tempo" },
            queryType: "traceql",
            limit: 20,
            tableType: "traces",
            filters: [{ id: "75108239", operator: "=", scope: "span" }],
            query: traceId
          }],
          range: { from: "now-1h", to: "now" }
        }
      };

      const grafanaUrl = window.location.protocol + "//" + grafanaHost +
        (grafanaHost === "localhost" ? ":3001" : "") +
        "/explore?schemaVersion=1&panes=" +
        encodeURIComponent(JSON.stringify(grafanaPane)) + "&orgId=1";

      document.getElementById("rwDetails").innerHTML =
        `<h3>Incident details</h3>
         ${traceId ? `
           <div style="margin:12px 0;padding:12px;border:1px solid var(--border,#ccc);border-radius:8px;">
             <strong>OpenTelemetry Trace ID</strong>
             <p style="overflow-wrap:anywhere;margin:8px 0;">${escapeHtml(traceId)}</p>
             <a href="${escapeHtml(grafanaUrl)}" target="_blank" rel="noopener noreferrer">
               View in Grafana Explore ↗
             </a>
           </div>
         ` : '<p>No OpenTelemetry trace ID is available for this incident.</p>'}
         <pre>${escapeHtml(JSON.stringify(incident, null, 2))}</pre>`;
    } catch (error) {
      showMessage(error.message, true);
    }
  }

  async function resolveIncident(id) {
    if (!confirm("Mark this incident as resolved?")) return;

    try {
      await api("/api/admin/incidents/" + encodeURIComponent(id) + "/resolve", {
        method: "PATCH"
      });
      showMessage("Incident successfully resolved.");
      await refreshDashboard();
    } catch (error) {
      showMessage(error.message, true);
    }
  }

  async function refreshDashboard() {
    try {
      const [stats, incidents] = await Promise.all([
        api("/api/admin/incident-stats"),
        api("/api/admin/incidents?limit=50")
      ]);

      renderStats(stats);
      renderIncidents(incidents.incidents || []);
      document.getElementById("rwLastUpdated").textContent =
        "Last updated: " + new Date().toLocaleTimeString();
    } catch (error) {
      showMessage(error.message, true);
      throw error;
    }
  }

  document.getElementById("rwLogin").addEventListener("click", async () => {
    const token = document.getElementById("rwToken").value.trim();
    if (!token) {
      showMessage("Enter your RailRange admin token.", true);
      return;
    }

    adminToken = token;

    try {
      await refreshDashboard();

      document.getElementById("rwLoginPanel").style.display = "none";
      document.getElementById("rwContent").style.display = "block";
      document.getElementById("rwToken").value = "";

      clearInterval(refreshTimer);
      refreshTimer = setInterval(refreshDashboard, 30000);
      showMessage("Authenticated. Dashboard connected.");
    } catch (error) {
      adminToken = "";
      showMessage(error.message, true);
    }
  });

  document.getElementById("rwRefresh").addEventListener("click", refreshDashboard);

  document.getElementById("rwLogout").addEventListener("click", () => {
    adminToken = "";
    clearInterval(refreshTimer);
    document.getElementById("rwContent").style.display = "none";
    document.getElementById("rwLoginPanel").style.display = "block";
    showMessage("Logged out.");
  });

  document.getElementById("rwToggle").addEventListener("click", () => {
    const visible = dashboard.style.display !== "none";
    dashboard.style.display = visible ? "none" : "block";

    if (!visible) {
      dashboard.scrollIntoView({ behavior: "smooth" });
    }
  });
})();
