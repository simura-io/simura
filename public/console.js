/* SimuRa browser controller. Server APIs are normalized here so the UI can
 * operate against both the persistent simulator API and the earlier single-session API. */
(() => {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const state = {
        activeId: '',
        simulations: [],
        devices: [],
        gateways: [],
        scenarios: [],
        scenario: null,
        events: [],
        eventFilter: 'all',
        selectedDevices: new Set(),
        config: {},
        regions: [],
        status: {},
        networkServers: [],
        setupMode: 'first',
        socket: null,
        socketId: '',
        view: 'operations',
        setupStep: 1,
        requestEpoch: 0,
        lastEventTimestamp: ''
    };
    const viewCopy = {
        simulations: ['Simulations', 'Manage each saved run and its network server.'],
        operations: ['Operations', 'Observe packets and direct a simulation run.'],
        devices: ['End devices', 'Manage a simulation’s device inventory and state.'],
        gateways: ['Gateway bench', 'Configure packet forwarders and their radio conditions.'],
        scenarios: ['Traffic scenario', 'Describe repeatable traffic before running the simulation.'],
        tools: ['Uplink', 'Issue a single LoRaWAN command without changing a scenario.'],
        settings: ['Account settings', 'Manage the local account and password.'],
        setup: ['Configure a new simulation', 'Set up one network connection, gateway, and device.']
    };
    const scenarioCopy = {
        periodic: 'Sends one uplink from each target at a fixed interval.',
        random: 'Picks an interval between the minimum and maximum for each target.',
        burst: 'Sends a burst of uplinks, then waits for the configured interval.',
        'join-storm': 'Schedules joins with jitter to exercise network-server admission behavior.'
    };

    function headers(extra = {}) {
        return {
            'Content-Type': 'application/json',
            ...(state.socketId ? { 'x-socket-id': state.socketId } : {}),
            ...extra
        };
    }

    async function request(path, options = {}) {
        const response = await fetch(path, { credentials: 'same-origin', ...options, headers: headers(options.headers) });
        const text = await response.text();
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = { message: text }; }
        if (!response.ok) {
            if (response.status === 401) { window.location.replace('/'); throw new Error('Sign in required'); }
            const error = new Error(body?.error || body?.message || response.statusText || 'Request failed');
            error.status = response.status;
            throw error;
        }
        return body;
    }

    async function requestAny(paths, options = {}) {
        let lastError;
        for (const path of paths) {
            try { return await request(path, options); }
            catch (error) {
                lastError = error;
                if (![404, 405, 501].includes(error.status)) throw error;
            }
        }
        throw lastError || new Error('No compatible endpoint is available');
    }

    function toast(message, isError = false) {
        const item = document.createElement('div');
        item.className = `toast${isError ? ' error' : ''}`;
        item.textContent = message;
        $('toastRegion').append(item);
        window.setTimeout(() => item.remove(), 5600);
    }

    function setConnection(connected, message) {
        $('connectionLamp').classList.toggle('online', connected);
        $('connectionLabel').textContent = message;
    }

    function normaliseSimulation(item, index = 0) {
        const data = item || {};
        return {
            id: String(data.id || data.simulationId || data.name || `legacy-${index}`),
            name: data.name || data.title || `Simulation ${index + 1}`,
            status: data.status || (data.running ? 'running' : 'stopped'),
            ...data
        };
    }

    function activeSimulation() {
        return state.simulations.find((simulation) => simulation.id === state.activeId) || null;
    }

    function currentPath(path) {
        return `/api/simulations/${encodeURIComponent(state.activeId)}${path}`;
    }

    function showView(name, focus = false) {
        state.view = name;
        document.querySelectorAll('[data-view]').forEach((section) => { section.hidden = section.dataset.view !== name; });
        document.querySelectorAll('[data-view-button]').forEach((button) => {
            button.setAttribute('aria-current', button.dataset.viewButton === name ? 'page' : 'false');
        });
        const copy = name === 'setup' && state.setupMode === 'edit'
            ? ['Edit simulation configuration', 'Update the selected simulation and its first gateway and device.']
            : viewCopy[name] || viewCopy.operations;
        $('commandTitle').textContent = copy[0];
        $('commandSubtitle').textContent = copy[1];
        if (focus) $('workspace').focus();
        if (name === 'devices') renderDevices();
        if (name === 'gateways') { renderGateways(); renderNetworkServers(); }
        if (name === 'scenarios') renderScenario();
        if (name === 'simulations') renderSimulationList();
        if (name !== 'setup') history.replaceState(null, '', `#${name}`);
    }

    function renderSimulationPicker() {
        const picker = $('simulationSelect');
        const previous = picker.value;
        picker.replaceChildren();
        if (!state.simulations.length) {
            picker.add(new Option('No simulation configured', ''));
            picker.disabled = true;
        } else {
            state.simulations.forEach((simulation) => picker.add(new Option(simulation.name, simulation.id)));
            picker.disabled = false;
            picker.value = state.activeId || previous || state.simulations[0].id;
        }
        const hasSimulation = Boolean(activeSimulation());
        ['renameSimulation', 'runSimulation', 'pauseSimulation', 'stopSimulation', 'deleteSimulation'].forEach((id) => { $(id).disabled = !hasSimulation; });
        $('renameSimulation').disabled = !hasSimulation || activeSimulation().status !== 'stopped';
        $('deleteSimulation').disabled = !hasSimulation || ['default', 'legacy-default'].includes(state.activeId);
        setRunState();
        renderSimulationList();
    }

    function renderSimulationList() {
        const rows = $('simulationRows');
        rows.replaceChildren();
        $('simulationEmpty').hidden = state.simulations.length > 0;
        for (const simulation of state.simulations) {
            const row = document.createElement('tr');
            const gateway = simulation.gateways?.[0] || {};
            const endpoint = gateway.config || gateway;
            const registered = state.networkServers.find((item) => item.id === endpoint.networkServerId);
            const status = simulation.status || 'stopped';
            const action = status === 'paused' ? 'resume' : status === 'running' ? 'pause' : 'start';
            row.innerHTML = `<td>${escapeHtml(simulation.name)}</td><td>${escapeHtml(registered?.host || endpoint.networkHost || '—')}:${escapeHtml(String(registered?.port || endpoint.networkPort || '—'))}</td><td>${simulation.gateways?.length || 0} gateways · ${simulation.devices?.length || 0} devices</td><td><span class="row-status ${status === 'running' ? 'online' : ''}">${escapeHtml(status)}</span></td><td><div class="inline-actions"><button type="button" class="button button-small" data-simulation-action="${action}" data-id="${escapeAttribute(simulation.id)}">${action}</button><button type="button" class="button-quiet button-small" data-simulation-action="select" data-id="${escapeAttribute(simulation.id)}">Open</button><button type="button" class="button-quiet button-small" data-simulation-action="edit" data-id="${escapeAttribute(simulation.id)}" ${status !== 'stopped' ? 'disabled' : ''}>Edit</button><button type="button" class="button-quiet button-small" data-simulation-action="stop" data-id="${escapeAttribute(simulation.id)}" ${status === 'stopped' ? 'disabled' : ''}>Stop</button><button type="button" class="button-danger button-small" data-simulation-action="delete" data-id="${escapeAttribute(simulation.id)}" ${['default', 'legacy-default'].includes(simulation.id) ? 'disabled' : ''}>Delete</button></div></td>`;
            rows.append(row);
        }
    }

    function renderNetworkServers() {
        const rows = $('networkServerRows');
        rows.replaceChildren();
        $('networkServerEmpty').hidden = state.networkServers.length > 0;
        for (const server of state.networkServers) {
            const linked = state.simulations.reduce((n, simulation) => n + (simulation.gateways || []).filter((gateway) =>
                gateway.networkServerId === server.id).length, 0);
            const row = document.createElement('tr');
            row.innerHTML = `<td>${escapeHtml(server.name)}</td><td>${escapeHtml(server.host)}:${escapeHtml(String(server.port))}</td><td>${linked}</td><td><div class="inline-actions"><button type="button" class="button-quiet button-small" data-server-action="edit" data-id="${escapeAttribute(server.id)}">Edit</button><button type="button" class="button-danger button-small" data-server-action="delete" data-id="${escapeAttribute(server.id)}" ${linked ? 'disabled' : ''}>Delete</button></div></td>`;
            rows.append(row);
        }
    }

    function openNetworkServerDialog(server = null) {
        $('networkServerDialogTitle').textContent = server ? 'Edit network server' : 'Add network server';
        $('networkServerId').value = server?.id || '';
        $('networkServerName').value = server?.name || '';
        $('networkServerHost').value = server?.host || '';
        $('networkServerPort').value = server?.port || 1700;
        $('networkServerDialog').showModal();
        $('networkServerName').focus();
    }

    async function reloadNetworkServers() {
        state.networkServers = (await request('/api/network-servers')).network_servers || [];
        renderNetworkServers();
        renderGateways();
        renderSimulationList();
    }

    function setRunState(status = state.status) {
        const simulation = activeSimulation();
        const raw = status.status || simulation?.status || (status.gatewayRunning ? 'running' : 'stopped');
        const isRunning = raw === 'running' || raw === 'resumed' || Boolean(status.gatewayRunning);
        const isPaused = raw === 'paused';
        $('runState').textContent = isPaused ? 'Paused' : isRunning ? 'Running' : 'Stopped';
        $('runState').className = `state-tag${isRunning ? ' running' : status.error ? ' error' : ''}`;
        $('runSimulation').textContent = isPaused ? 'Resume' : 'Start';
        $('runSimulation').disabled = !activeSimulation() || isRunning;
        $('pauseSimulation').disabled = !isRunning;
        $('stopSimulation').disabled = !isRunning && !isPaused;
    }

    function secretText(device) {
        if (device.activation === 'ABP') return device.hasNwkSKey && device.hasAppSKey ? 'ABP session keys configured' : 'ABP session keys missing';
        return device.hasAppKey && (device.version !== '1.1' || device.hasNwkKey) ? 'OTAA root keys configured' : 'OTAA root keys incomplete';
    }

    function deviceStatus(device) {
        const status = device.startupError ? 'error' : device.active || device.joined ? 'joined' : device.joining ? 'pending' : device.joinError ? 'error' : 'idle';
        return ['joined', 'pending', 'error'].includes(status) ? status : 'idle';
    }

    function renderDevices() {
        const query = $('deviceSearch').value.trim().toLowerCase();
        const filter = $('deviceStatusFilter').value;
        const visible = state.devices.filter((device) => {
            const matchesText = !query || [device.name, device.devEui, device.id, device.tag].filter(Boolean).join(' ').toLowerCase().includes(query);
            return matchesText && (filter === 'all' || deviceStatus(device) === filter);
        });
        const rows = $('deviceRows');
        rows.replaceChildren();
        $('deviceEmpty').hidden = visible.length > 0;
        visible.forEach((device) => {
            const row = document.createElement('tr');
            const status = deviceStatus(device);
            const statusLabel = device.activation === 'ABP'
                ? status === 'joined' ? 'ABP active' : status === 'error' ? device.startupError ? 'First uplink failed' : 'Activation failed' : 'ABP ready'
                : status === 'idle' ? 'Not joined' : status === 'pending' ? 'Joining' : status === 'error' ? 'Join failed' : 'Joined';
            row.innerHTML = `<td><input type="checkbox" data-select-device="${escapeAttribute(device.id)}" aria-label="Select ${escapeHtml(device.name || device.devEui || 'device')}"></td><td>${escapeHtml(device.name || 'Unnamed device')}</td><td class="secret">${escapeHtml(device.devEui || '—')}</td><td class="secret" data-secret-cell="${escapeAttribute(device.id)}">${escapeHtml(secretText(device))}</td><td><span class="row-status ${status}">${escapeHtml(statusLabel)}</span>${device.joinError || device.startupError ? `<small class="field-help">${escapeHtml(device.startupError || device.joinError)}</small>` : ''}</td><td>${Number(device.fCntUp || device.frames || 0)}</td><td><div class="inline-actions"><button type="button" class="button-quiet button-small" data-device-action="edit" data-id="${escapeAttribute(device.id)}">Edit</button><button type="button" class="button-danger button-small" data-device-action="delete" data-id="${escapeAttribute(device.id)}">Delete</button></div></td>`;
            rows.append(row);
            row.querySelector('[data-select-device]').checked = state.selectedDevices.has(device.id);
        });
        $('selectAllDevices').checked = visible.length > 0 && visible.every((device) => state.selectedDevices.has(device.id));
        updateDeviceOptions();
    }

    function renderGateways() {
        const rows = $('gatewayRows');
        rows.replaceChildren();
        $('gatewayEmpty').hidden = state.gateways.length > 0;
        state.gateways.forEach((gateway) => {
            const row = document.createElement('tr');
            const radio = gateway.radio || gateway.metadata || {};
            const status = gateway.status || (gateway.running || gateway.connected ? 'online' : 'offline');
            const registered = state.networkServers.find((item) => item.id === gateway.networkServerId);
            row.innerHTML = `<td>${escapeHtml(gateway.name || 'Gateway')}</td><td class="secret">${escapeHtml(gateway.eui || gateway.gatewayEui || '—')}</td><td>${escapeHtml(registered?.host || gateway.networkHost || gateway.host || state.config.networkHost || '—')}:${escapeHtml(String(registered?.port || gateway.networkPort || gateway.port || state.config.networkPort || '—'))}</td><td>${escapeHtml(gateway.region || state.config.region || 'EU868')}</td><td>${escapeHtml(`${radio.rssi ?? gateway.rssi ?? '—'} dBm / ${radio.snr ?? gateway.snr ?? '—'} dB · loss ${radio.packetLoss ?? 0} · CRC ${radio.crcErrorRate ?? 0} · ${radio.latencyMs ?? 0} ms · drift ${radio.clockDriftPpm ?? 0} ppm`)}</td><td><span class="row-status ${status === 'online' ? 'online' : ''}">${escapeHtml(status)}</span></td><td><div class="inline-actions"><button type="button" class="button-quiet button-small" data-gateway-action="diagnose" data-id="${escapeAttribute(gateway.id)}">Check DNS</button><button type="button" class="button-quiet button-small" data-gateway-action="edit" data-id="${escapeAttribute(gateway.id)}">Edit</button><button type="button" class="button-danger button-small" data-gateway-action="delete" data-id="${escapeAttribute(gateway.id)}">Delete</button></div></td>`;
            rows.append(row);
        });
    }

    function renderScenarioStatus() {
        const scenario = state.scenario || {};
        const running = Boolean(scenario.id && scenario.enabled !== false && activeSimulation()?.status === 'running');
        $('scenarioStatus').textContent = !scenario.id ? 'Not saved' : scenario.enabled === false ? 'Disabled' : running ? 'Running' : 'Ready';
        $('scenarioStatus').className = `state-tag${running ? ' running' : ''}`;
    }

    function renderScenario() {
        ensureScenarioPicker();
        const scenario = state.scenario || {};
        const picker = $('scenarioSelect');
        picker.replaceChildren();
        if (!state.scenarios.length) picker.add(new Option('No saved scenarios', ''));
        else state.scenarios.forEach((item) => picker.add(new Option(item.name || 'Unnamed scenario', item.id)));
        picker.value = scenario.id || '';
        $('scenarioName').value = scenario.name || '';
        $('scenarioType').value = scenario.profile || scenario.type || 'periodic';
        $('scenarioInterval').value = scenario.interval ?? scenario.minInterval ?? (scenario.intervalMs ? scenario.intervalMs / 1000 : 60);
        $('scenarioMaximum').value = scenario.maximum ?? scenario.maxInterval ?? (scenario.maxIntervalMs ? scenario.maxIntervalMs / 1000 : undefined) ?? scenario.burst ?? 120;
        $('scenarioJitter').value = scenario.jitter ?? (scenario.jitterMs ? scenario.jitterMs / 1000 : 5);
        $('scenarioSeed').value = scenario.seed || 'simura-demo';
        $('scenarioPayload').value = scenario.payloadTemplate || (scenario.payload ? 'Telemetry payload' : '{"temperature": 21.4, "sequence": "{{counter}}"}');
        $('scenarioDescription').textContent = scenarioCopy[$('scenarioType').value];
        $('scenarioEnabled').checked = scenario.enabled !== false;
        renderScenarioStatus();
        updateDeviceOptions(scenario.deviceIds || scenario.targets || []);
        $('clearScenario').textContent = scenario.id ? 'Delete scenario' : 'Reset form';
        renderScenarioList();
    }

    function renderScenarioList() {
        const rows = $('scenarioRows');
        rows.replaceChildren();
        $('scenarioEmpty').hidden = state.scenarios.length > 0;
        for (const scenario of state.scenarios) {
            const row = document.createElement('tr');
            const status = scenario.enabled === false ? 'Disabled' : activeSimulation()?.status === 'running' ? 'Running' : 'Ready';
            row.innerHTML = `<td>${escapeHtml(scenario.name || 'Unnamed scenario')}</td><td>${escapeHtml(scenario.profile || 'periodic')}</td><td>${scenario.deviceIds?.length || 'All'}</td><td><span class="row-status ${status === 'Running' ? 'online' : ''}">${status}</span></td><td><div class="inline-actions"><button type="button" class="button-quiet button-small" data-scenario-action="edit" data-id="${escapeAttribute(scenario.id)}">Edit</button><button type="button" class="button-quiet button-small" data-scenario-action="toggle" data-id="${escapeAttribute(scenario.id)}">${scenario.enabled === false ? 'Start' : 'Stop'}</button><button type="button" class="button-danger button-small" data-scenario-action="delete" data-id="${escapeAttribute(scenario.id)}">Delete</button></div></td>`;
            rows.append(row);
        }
    }

    function ensureScenarioPicker() {
        if ($('scenarioSelect')) return;
        const head = $('scenarioForm').querySelector('.instrument-head');
        const controls = document.createElement('div');
        controls.className = 'inline-actions';
        controls.innerHTML = '<label class="visually-hidden" for="scenarioSelect">Saved scenario</label><select id="scenarioSelect" aria-label="Saved scenario"></select><button type="button" class="button-quiet button-small" id="newScenario">New scenario</button>';
        head.append(controls);
    }

    function updateDeviceOptions(selectedIds = []) {
        const select = $('scenarioTargets');
        const manual = $('manualDevice');
        const selected = new Set(selectedIds.map(String));
        const manualValue = manual.value;
        select.replaceChildren();
        manual.replaceChildren();
        if (!state.devices.length) {
            manual.add(new Option('No device configured', ''));
            renderManualJoinStatus();
            return;
        }
        state.devices.forEach((device) => {
            const label = `${device.name || 'Unnamed'} · ${device.devEui || device.id}`;
            const option = new Option(label, device.id);
            option.selected = selected.has(String(device.id));
            select.add(option);
            manual.add(new Option(label, device.id));
        });
        manual.value = manualValue && state.devices.some((device) => device.id === manualValue) ? manualValue : state.devices[0].id;
        renderManualJoinStatus();
    }

    function renderManualJoinStatus() {
        const device = state.devices.find((item) => item.id === $('manualDevice').value);
        const status = $('manualJoinStatus');
        if (!device) { status.textContent = 'Select a device to see its join status.'; return; }
        $('manualJoin').textContent = device.activation === 'ABP' ? 'Activate selected ABP device' : 'Join selected device';
        const label = device.startupError ? `ABP active · first uplink failed: ${device.startupError}`
            : device.active ? (device.activation === 'ABP' ? 'ABP active' : 'Joined')
            : device.joining ? `Join pending · attempt ${device.joinAttempts || 1}`
            : device.joinError ? `${device.activation === 'ABP' ? 'Activation' : 'Join'} failed · ${device.joinError}`
            : device.activation === 'ABP' ? 'Ready to activate' : 'Not joined';
        status.textContent = `${device.name || device.devEui}: ${label}`;
        status.className = `state-tag${device.active ? ' running' : device.joinError ? ' error' : ''}`;
    }

    function renderMetrics() {
        const metrics = state.status.metrics || state.status;
        $('metricDevices').textContent = metrics.deviceCount ?? state.devices.length;
        $('metricGateways').textContent = metrics.gatewayCount ?? state.status.gateways?.filter((gateway) => gateway.running).length ?? state.gateways.filter((gateway) => gateway.connected || gateway.status === 'online').length;
        const throughput = Number(Number(metrics.uplinksPerMinute ?? (Number(metrics.throughput?.uplinksPerSecond || 0) * 60) ?? metrics.throughput ?? 0).toFixed(3));
        $('metricThroughput').textContent = `${throughput}/min`;
        const success = metrics.successRate ?? metrics.uplinkSuccessRate ?? (metrics.uplinks ? 1 : undefined);
        $('metricSuccess').textContent = success === undefined || success === null ? '—' : `${Math.round(Number(success) * (Number(success) <= 1 ? 100 : 1))}%`;
        const points = metrics.throughputHistory || [3, 7, 4, 9, 7, 11, 8, 10, 13, 8, 12, Math.max(2, Number(throughput) || 2)];
        $('throughputSpark').replaceChildren(...points.slice(-12).map((point) => {
            const bar = document.createElement('i');
            bar.style.height = `${Math.max(10, Math.min(100, Number(point) * 7))}%`;
            return bar;
        }));
    }

    function classifyEvent(event) {
        const content = `${event.type || ''} ${event.level || ''} ${event.message || ''} ${event.details?.message || ''}`.toLowerCase();
        if (content.includes('error') || event.level === 'error') return 'error';
        if (content.includes('downlink')) return 'downlink';
        if (content.includes('join')) return 'join';
        if (content.includes('uplink') || content.includes('packet')) return 'uplink';
        return 'status';
    }

    function eventMessage(event) {
        const message = event.message || event.details?.message || event.type || 'Packet event';
        return String(message).replaceAll('_', ' ');
    }

    function renderEvents() {
        const timeline = $('eventTimeline');
        timeline.replaceChildren();
        const filtered = state.events.map((event, index) => ({ event, index })).filter(({ event }) => state.eventFilter === 'all' || classifyEvent(event) === state.eventFilter).slice(-250).reverse();
        if (!filtered.length) {
            timeline.innerHTML = '<div class="empty-state">Waiting for radio activity. Start a run or send a manual uplink.</div>';
            return;
        }
        filtered.forEach(({ event, index }) => {
            const type = classifyEvent(event);
            const node = document.createElement('div');
            node.className = 'event';
            const time = new Date(event.timestamp || Date.now()).toLocaleTimeString();
            node.innerHTML = `<time>${escapeHtml(time)}</time><span class="event-type ${type}">${type}</span><span class="event-message">${escapeHtml(eventMessage(event))}</span><button type="button" data-event-index="${index}">Inspect</button>`;
            timeline.append(node);
        });
    }

    function showEvent(event) {
        $('packetSummary').textContent = eventMessage(event);
        $('packetDetails').hidden = false;
        const safeDetails = { ...event };
        ['appKey', 'nwkKey', 'appSKey', 'nwkSKey', 'token'].forEach((key) => { if (key in safeDetails) safeDetails[key] = '[redacted]'; });
        $('packetDetails').textContent = JSON.stringify(safeDetails, null, 2);
    }

    function addEvent(event) {
        if (event.simulationId && event.simulationId !== state.activeId) return;
        if (event.id && state.events.some((known) => known.id === event.id)) return;
        state.events.push({ ...event, timestamp: event.timestamp || new Date().toISOString() });
        if (event.id && event.simulationId) state.lastEventTimestamp = event.timestamp;
        if (state.events.length > 500) state.events.splice(0, state.events.length - 500);
        renderEvents();
        renderMetrics();
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]));
    }
    function escapeAttribute(value) { return escapeHtml(value); }
    function isHex(value, length) { return new RegExp(`^[0-9a-f]{${length}}$`, 'i').test(String(value || '')); }

    function populateRegions() {
        if (!state.regions.length) return;
        for (const id of ['setupRegion', 'gatewayRegion']) {
            const select = $(id);
            const selected = select.value;
            select.replaceChildren(...state.regions.map((region) => new Option(region.id, region.id)));
            if (state.regions.some((region) => region.id === selected)) select.value = selected;
        }
    }

    function applyRegionDefaults(regionId, channelsId) {
        const region = state.regions.find((item) => item.id === regionId);
        if (region) $(channelsId).value = region.defaultChannels.join(', ');
    }

    async function loadConfig() {
        try {
            const regionData = await request('/api/regions');
            state.regions = regionData.regions || [];
            populateRegions();
        } catch (error) {
            toast(`Regional configuration could not be loaded: ${error.message}`, true);
        }
    }

    async function loadAccount() {
        const account = await request('/api/account/overview');
        $('accountEmail').textContent = account.email;
        return account;
    }

    async function loadSimulations() {
        const epoch = ++state.requestEpoch;
        try {
            const data = await request('/api/simulations');
            if (epoch !== state.requestEpoch) return;
            const rows = Array.isArray(data) ? data : (data.simulations || data.items || []);
            state.simulations = rows.map(normaliseSimulation);
            const preferredId = sessionStorage.getItem('simura.activeSimulation');
            const candidates = [data.activeId, data.activeSimulationId, state.activeId, preferredId];
            state.activeId = String(candidates.find((id) => state.simulations.some((item) => item.id === id))
                || state.simulations[0]?.id || '');
        } catch (error) {
            if (error.status !== 404) throw error;
            state.simulations = [normaliseSimulation({ id: 'legacy-default', name: 'Default simulation' })];
            state.activeId = 'legacy-default';
        }
        renderSimulationPicker();
    }

    function normaliseDevice(device, index = 0) {
        const data = device || {};
        return { id: String(data.id || data.deviceId || data.devEui || `device-${index}`), name: data.name || data.label || `Device ${index + 1}`, ...data };
    }

    function normaliseGateway(gateway, index = 0) {
        const data = gateway || {};
        return { id: String(data.id || data.gatewayId || data.gatewayEui || `gateway-${index}`), name: data.name || data.label || `Gateway ${index + 1}`, ...data };
    }

    async function loadActiveData() {
        const loadedId = state.activeId;
        if (!loadedId) {
            state.devices = []; state.gateways = []; state.scenarios = []; state.scenario = null; state.status = {};
            renderDevices(); renderGateways(); renderScenario(); renderMetrics(); setRunState();
            return;
        }
        const isLegacy = loadedId === 'legacy-default';
        const [devices, gateways, scenarios, status] = await Promise.all([
            requestAny(isLegacy ? ['/api/config/device'] : [currentPath('/devices'), '/api/devices']).then((data) => Array.isArray(data) ? data : (data.devices || [data])).catch(() => []),
            requestAny(isLegacy ? ['/api/config'] : [currentPath('/gateways'), '/api/gateways']).then((data) => Array.isArray(data) ? data : (data.gateways || [data])).catch(() => []),
            requestAny(isLegacy ? ['/api/scenario'] : [currentPath('/scenarios'), '/api/scenarios']).catch(() => null),
            requestAny(isLegacy ? ['/api/status'] : [currentPath('/status'), '/api/status']).catch(() => ({}))
        ]);
        if (loadedId !== state.activeId) return;
        state.devices = devices.filter(Boolean).map(normaliseDevice);
        state.gateways = gateways.filter((gateway) => gateway && (gateway.gatewayEui || gateway.eui || !isLegacy)).map(normaliseGateway);
        const scenarioValues = Array.isArray(scenarios) ? scenarios : (scenarios?.scenarios || []);
        state.scenarios = scenarioValues.length ? scenarioValues : (status?.scenarios || []);
        state.scenario = state.scenarios.find((scenario) => scenario.id === state.scenario?.id) || state.scenarios[0] || null;
        state.status = status || {};
        const firstGateway = state.gateways[0];
        state.config = firstGateway ? { ...firstGateway.config, ...firstGateway } : {};
        const server = state.networkServers.find((item) => item.id === state.config.networkServerId);
        if (server) Object.assign(state.config, { networkHost: server.host, networkPort: server.port });
        $('networkHost').value = state.config.networkHost || '';
        $('networkPort').value = state.config.networkPort || '';
        renderDevices(); renderGateways(); renderScenario(); renderMetrics(); setRunState(); renderSimulationList();
    }

    async function refreshAll() {
        try {
            await loadConfig();
            await loadSimulations();
            await reloadNetworkServers();
            await loadActiveData();
            $('newSimulation').disabled = false;
            setConnection(true, 'Control plane connected');
            return true;
        } catch (error) {
            $('simulationSelect').disabled = true;
            ['newSimulation', 'renameSimulation', 'runSimulation', 'pauseSimulation', 'stopSimulation', 'deleteSimulation']
                .forEach((id) => { $(id).disabled = true; });
            setConnection(false, `Control plane unavailable: ${error.message}`);
            toast(`Could not load simulator: ${error.message}`, true);
            return false;
        }
    }

    async function changeSimulation() {
        const nextId = $('simulationSelect').value;
        if (!nextId || nextId === state.activeId) return;
        state.activeId = nextId;
        sessionStorage.setItem('simura.activeSimulation', nextId);
        if (state.socket?.connected) state.socket.emit('subscribe_simulation', nextId);
        state.events = [];
        state.lastEventTimestamp = '';
        renderEvents();
        await loadActiveData();
    }

    async function selectSimulation(id) {
        $('simulationSelect').value = id;
        await changeSimulation();
    }

    async function deleteSimulation(id) {
        if (['default', 'legacy-default'].includes(id)) throw new Error('The default simulation cannot be deleted.');
        await request(`/api/simulations/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const wasSelected = state.activeId === id;
        state.simulations = state.simulations.filter((item) => item.id !== id);
        if (wasSelected) {
            state.activeId = state.simulations[0]?.id || '';
            state.events = []; state.lastEventTimestamp = ''; renderEvents();
            sessionStorage.setItem('simura.activeSimulation', state.activeId);
            if (state.activeId && state.socket?.connected) state.socket.emit('subscribe_simulation', state.activeId);
            await loadActiveData();
        }
        renderSimulationPicker();
    }

    function formDataDevice(prefix = 'device') {
        const has = (name) => $(prefix + name);
        return {
            id: $('editDeviceId').value || undefined,
            name: has('Name')?.value.trim(),
            activation: has('Activation')?.value || 'OTAA',
            devEui: has('DevEui')?.value.trim(),
            joinEui: has('JoinEui')?.value.trim(),
            appKey: has('AppKey')?.value.trim(),
            nwkKey: has('NwkKey')?.value.trim(),
            version: has('Version')?.value,
            devAddr: has('DevAddr')?.value.trim(), nwkSKey: has('NwkSKey')?.value.trim(), appSKey: has('AppSKey')?.value.trim()
        };
    }

    async function saveDevice(device) {
        const otaa = device.activation !== 'ABP';
        const existing = device.id ? state.devices.find((item) => item.id === device.id) : null;
        const sameActivation = existing && existing.activation === device.activation;
        const canKeep = (field, flag) => Boolean(sameActivation && !device[field] && existing[flag]);
        const valid = (value, length) => isHex(value, length);
        if (!device.name || !valid(device.devEui, 16) || (otaa && !valid(device.joinEui, 16) && !sameActivation) || (otaa && !valid(device.joinEui, 16) && !canKeep('joinEui', 'joinEui')) || (otaa && !valid(device.appKey, 32) && !canKeep('appKey', 'hasAppKey')) || (otaa && device.version === '1.1' && !valid(device.nwkKey, 32) && !canKeep('nwkKey', 'hasNwkKey')) || (otaa && device.appKey && !valid(device.appKey, 32)) || (otaa && device.nwkKey && !valid(device.nwkKey, 32)) || (!otaa && (!valid(device.devAddr, 8) || (!valid(device.nwkSKey, 32) && !canKeep('nwkSKey', 'hasNwkSKey')) || (!valid(device.appSKey, 32) && !canKeep('appSKey', 'hasAppSKey'))))) {
            throw new Error(otaa ? 'OTAA needs a valid DevEUI, JoinEUI, AppKey, and (for 1.1) NwkKey.' : 'ABP needs a valid DevEUI, DevAddr, NwkSKey, and AppSKey.');
        }
        if (device.id && !device.appKey) delete device.appKey;
        if (device.id && !device.nwkKey) delete device.nwkKey;
        if (device.id && !device.nwkSKey) delete device.nwkSKey;
        if (device.id && !device.appSKey) delete device.appSKey;
        const legacy = state.activeId === 'legacy-default';
        const endpoint = device.id ? currentPath(`/devices/${encodeURIComponent(device.id)}`) : currentPath('/devices');
        const options = { method: device.id ? 'PUT' : 'POST', body: JSON.stringify(device) };
        const saved = await requestAny(legacy ? ['/api/config/device'] : [endpoint, '/api/devices'], legacy ? { method: 'PUT', body: JSON.stringify(device) } : options);
        const normalised = normaliseDevice(saved.device || saved, state.devices.length);
        const index = state.devices.findIndex((item) => item.id === normalised.id);
        if (index >= 0) state.devices[index] = { ...state.devices[index], ...normalised };
        else state.devices.push(normalised);
        renderDevices();
        return normalised;
    }

    async function deleteDevice(id) {
        const legacy = state.activeId === 'legacy-default';
        if (legacy) throw new Error('The compatibility API supports one device. Replace it instead of deleting it.');
        await requestAny([currentPath(`/devices/${encodeURIComponent(id)}`), `/api/devices/${encodeURIComponent(id)}`], { method: 'DELETE' });
        state.devices = state.devices.filter((device) => device.id !== id);
        state.selectedDevices.delete(id);
        renderDevices();
    }

    function gatewayPayload() {
        return {
            id: $('editGatewayId').value || undefined,
            name: $('gatewayName').value.trim(), gatewayEui: $('gatewayEui').value.trim(),
            networkHost: $('gatewayHost').value.trim(), networkPort: Number($('gatewayPort').value),
            networkServerId: $('gatewayServer').value || null, region: $('gatewayRegion').value,
            channels: $('gatewayChannels').value.split(',').map((value) => Number(value.trim())).filter(Number.isFinite),
            joinTimeout: Number($('gatewayJoinInterval').value) * 1000,
            maxJoinAttempts: Number($('gatewayJoinAttempts').value),
            radio: { rssi: Number($('gatewayRssi').value), snr: Number($('gatewaySnr').value), packetLoss: Number($('gatewayPacketLoss')?.value || 0), crcErrorRate: Number($('gatewayCrcErrorRate')?.value || 0), latencyMs: Number($('gatewayLatencyMs')?.value || 0), clockDriftPpm: Number($('gatewayClockDriftPpm')?.value || 0) }
        };
    }

    async function saveGateway(gateway) {
        const radio = gateway.radio;
        const radioFinite = Object.values(radio).every(Number.isFinite);
        if (!gateway.name || !isHex(gateway.gatewayEui, 16) || !gateway.networkHost || !Number.isInteger(gateway.networkPort) || gateway.networkPort < 1 || gateway.networkPort > 65535 || !gateway.channels.length || !Number.isInteger(gateway.joinTimeout) || gateway.joinTimeout < 1000 || gateway.joinTimeout > 300000 || !Number.isInteger(gateway.maxJoinAttempts) || gateway.maxJoinAttempts < 1 || gateway.maxJoinAttempts > 10 || !radioFinite || radio.rssi < -200 || radio.rssi > 20 || radio.snr < -50 || radio.snr > 50 || radio.packetLoss < 0 || radio.packetLoss > 1 || radio.crcErrorRate < 0 || radio.crcErrorRate > 1 || radio.latencyMs < 0 || radio.latencyMs > 300000 || Math.abs(radio.clockDriftPpm) > 100000) throw new Error('Check gateway identity, endpoint, channels, join interval (1–300 seconds), maximum join packets (1–10), and radio values.');
        const legacy = state.activeId === 'legacy-default';
        const endpoint = gateway.id ? currentPath(`/gateways/${encodeURIComponent(gateway.id)}`) : currentPath('/gateways');
        const options = { method: gateway.id ? 'PUT' : 'POST', body: JSON.stringify(gateway) };
        const saved = await requestAny(legacy ? ['/api/config/gateway'] : [endpoint, '/api/gateways'], legacy ? { method: 'PUT', body: JSON.stringify(gateway) } : options);
        const normalised = normaliseGateway(saved.gateway || saved, state.gateways.length);
        const index = state.gateways.findIndex((item) => item.id === normalised.id);
        if (index >= 0) state.gateways[index] = { ...state.gateways[index], ...normalised };
        else state.gateways.push(normalised);
        renderGateways();
    }

    async function deleteGateway(id) {
        if (state.activeId === 'legacy-default') throw new Error('The compatibility API supports one gateway. Edit its configuration instead.');
        await requestAny([currentPath(`/gateways/${encodeURIComponent(id)}`), `/api/gateways/${encodeURIComponent(id)}`], { method: 'DELETE' });
        state.gateways = state.gateways.filter((gateway) => gateway.id !== id);
        renderGateways();
    }

    async function createSimulation(name) {
        const saved = await request('/api/simulations', { method: 'POST', body: JSON.stringify({ name }) });
        const simulation = normaliseSimulation(saved.simulation || saved, state.simulations.length);
        state.simulations.push(simulation); state.activeId = simulation.id;
        sessionStorage.setItem('simura.activeSimulation', simulation.id);
        state.events = []; state.lastEventTimestamp = ''; renderEvents();
        if (state.socket?.connected) state.socket.emit('subscribe_simulation', simulation.id);
        renderSimulationPicker(); await loadActiveData();
    }

    async function renameSimulation(name) {
        if (state.activeId === 'legacy-default') throw new Error('The compatibility API has a single default simulation and cannot rename it.');
        const saved = await request(currentPath(''), { method: 'PUT', body: JSON.stringify({ name }) });
        const index = state.simulations.findIndex((simulation) => simulation.id === state.activeId);
        if (index >= 0) state.simulations[index] = normaliseSimulation(saved.simulation || saved, index);
        renderSimulationPicker();
    }

    async function simulationAction(action) {
        const legacy = state.activeId === 'legacy-default';
        const target = action === 'start' ? 'start' : action;
        const candidates = legacy ? [`/api/simulation/${target}`, action === 'start' ? '/api/gateway/start' : `/api/gateway/${target}`] : [currentPath(`/${target}`), `/api/simulations/${encodeURIComponent(state.activeId)}/${target}`];
        const result = await requestAny(candidates, { method: 'POST' });
        state.status = result && typeof result === 'object' ? result : { status: result };
        const simulation = activeSimulation();
        if (simulation) simulation.status = action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'running';
        await loadActiveData();
        await loadSimulations();
        const actionMessages = { start: 'Simulation started', resume: 'Simulation resumed', pause: 'Simulation paused', stop: 'Simulation stopped' };
        setRunState(); addEvent({ type: action, message: actionMessages[action] || `Simulation ${action}` });
    }

    async function pollActiveSimulation() {
        const simulationId = state.activeId;
        if (!simulationId || simulationId === 'legacy-default' || document.hidden) return;
        try {
            const [status, events] = await Promise.all([
                request(currentPath('/status')),
                request(`${currentPath('/events')}${state.lastEventTimestamp ? `?since=${encodeURIComponent(state.lastEventTimestamp)}` : ''}`)
            ]);
            if (simulationId !== state.activeId) return;
            state.status = status;
            if (Array.isArray(status.devices)) {
                state.devices = status.devices.map(normaliseDevice);
                if (state.view === 'devices') renderDevices();
                renderManualJoinStatus();
            }
            if (Array.isArray(status.scenarios)) {
                state.scenarios = status.scenarios;
                state.scenario = state.scenarios.find((item) => item.id === state.scenario?.id) || state.scenarios[0] || null;
                if (state.view === 'scenarios') renderScenarioStatus();
            }
            const simulation = activeSimulation();
            if (simulation) simulation.status = status.status;
            renderSimulationList();
            if (state.view === 'scenarios') renderScenarioList();
            const received = Array.isArray(events) ? events : (events.events || []);
            received.forEach((event) => {
                if (!state.events.some((known) => known.id && known.id === event.id)) addEvent(event);
            });
            setRunState(); renderMetrics();
        } catch {
            // A background refresh should not replace a useful UI error with repeated toasts.
        }
    }

    async function saveScenario() {
        const selected = Array.from($('scenarioTargets').selectedOptions).map((option) => option.value);
        const textPayload = $('scenarioPayload').value;
        const profile = $('scenarioType').value;
        const maximum = Number($('scenarioMaximum').value);
        const payload = {
            name: $('scenarioName').value.trim(),
            profile,
            intervalMs: Number($('scenarioInterval').value) * 1000,
            maxIntervalMs: profile === 'random' ? maximum * 1000 : undefined,
            burst: ['burst', 'join-storm'].includes(profile) ? maximum : 1,
            jitterMs: Number($('scenarioJitter').value) * 1000,
            seed: $('scenarioSeed').value.trim(),
            enabled: $('scenarioEnabled').checked,
            payload: Array.from(new TextEncoder().encode(textPayload), (byte) => byte.toString(16).padStart(2, '0')).join(''),
            payloadTemplate: textPayload,
            deviceIds: selected
        };
        if (!payload.name || payload.intervalMs < 1000 || payload.burst < 1 || payload.jitterMs < 0 || !textPayload.trim()) throw new Error('Add a name, valid timing values, and a payload template.');
        const legacy = state.activeId === 'legacy-default';
        const endpoint = state.scenario?.id ? currentPath(`/scenarios/${encodeURIComponent(state.scenario.id)}`) : currentPath('/scenarios');
        const saved = await requestAny(legacy ? ['/api/scenario'] : [endpoint, '/api/scenarios'], { method: state.scenario?.id ? 'PUT' : 'POST', body: JSON.stringify(payload) });
        state.scenario = saved.scenario || saved || payload;
        const scenarioIndex = state.scenarios.findIndex((scenario) => scenario.id === state.scenario.id);
        if (scenarioIndex >= 0) state.scenarios[scenarioIndex] = state.scenario; else state.scenarios.push(state.scenario);
        renderScenario(); toast('Scenario saved');
    }

    async function manualJoin() {
        const device = state.devices.find((item) => item.id === $('manualDevice').value);
        if (!device) throw new Error('Add a device before joining.');
        const body = { deviceId: device.id, devEui: device.devEui, joinEui: device.joinEui, appKey: device.appKey, nwkKey: device.nwkKey, version: device.version };
        const result = await requestAny(state.activeId === 'legacy-default' ? ['/api/lora/join'] : [currentPath(`/devices/${encodeURIComponent(device.id)}/join`), '/api/lora/join'], { method: 'POST', body: JSON.stringify(body) });
        if (state.activeId !== 'legacy-default') await loadActiveData();
        $('manualNotice').textContent = device.activation === 'ABP'
            ? 'ABP session activated.' : 'Join request sent through the gateway. Waiting for the network server join-accept.';
        renderManualJoinStatus();
        toast($('manualNotice').textContent);
        addEvent({ type: 'join', message: $('manualNotice').textContent, details: { deviceId: device.id } });
    }

    async function manualSend() {
        const raw = $('manualPayload').value;
        const isText = $('manualEncoding').value === 'text';
        const payload = isText ? Array.from(new TextEncoder().encode(raw), (byte) => byte.toString(16).padStart(2, '0')).join('') : raw.replace(/\s/g, '');
        if (!raw || !isHex(payload, payload.length) || payload.length % 2) throw new Error('Enter a non-empty text payload or an even number of hexadecimal characters.');
        const deviceId = $('manualDevice').value;
        const body = { deviceId, payload, port: Number($('manualPort').value), frequency: Number($('manualFrequency').value), spreadingFactor: Number($('manualSf').value), bandwidth: Number($('manualBandwidth').value), confirmed: $('manualConfirmed').checked };
        if (!Number.isInteger(body.port) || body.port < 1 || body.port > 223 || !body.frequency) throw new Error('Use FPort 1–223 and a valid frequency.');
        const result = await requestAny(state.activeId === 'legacy-default' ? ['/api/lora/send'] : [currentPath(`/devices/${encodeURIComponent(deviceId)}/uplinks`), '/api/lora/send'], { method: 'POST', body: JSON.stringify(body) });
        $('manualNotice').textContent = 'Uplink packet sent through the gateway to the configured LoRaWAN server. Check the timeline for any response.';
        toast($('manualNotice').textContent);
        addEvent({ type: 'uplink', message: 'Manual uplink sent', details: result });
    }

    async function saveSettings(host = $('networkHost').value.trim(), port = Number($('networkPort').value)) {
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a network hostname and UDP port from 1 to 65535.');
        const gateway = state.gateways[0];
        if (!gateway) throw new Error('Configure a gateway for this simulation first.');
        if (gateway.networkServerId) {
            const server = state.networkServers.find((item) => item.id === gateway.networkServerId);
            if (!server) throw new Error('Registered network server is missing.');
            const savedServer = await request(`/api/network-servers/${encodeURIComponent(server.id)}`,
                { method: 'PUT', body: JSON.stringify({ host, port }) });
            Object.assign(server, savedServer);
            await reloadNetworkServers();
            return savedServer;
        }
        const saved = await request(currentPath(`/gateways/${encodeURIComponent(gateway.id)}`),
            { method: 'PUT', body: JSON.stringify({ networkHost: host, networkPort: port }) });
        state.config = { ...state.config, ...saved };
        $('networkHost').value = state.config.networkHost || host; $('networkPort').value = state.config.networkPort || port;
        return saved;
    }

    function dialogConfirm(title, message, action) {
        const dialog = $('confirmDialog');
        $('confirmDialogTitle').textContent = title; $('confirmDialogMessage').textContent = message;
        const close = () => { dialog.close(); $('confirmAccept').onclick = null; };
        $('confirmCancel').onclick = close;
        $('confirmAccept').onclick = async () => { close(); try { await action(); } catch (error) { toast(error.message, true); } };
        dialog.showModal(); $('confirmCancel').focus();
    }

    function openDeviceDialog(device = null) {
        $('deviceDialogTitle').textContent = device ? 'Edit device' : 'Add device';
        $('editDeviceId').value = device?.id || '';
        $('deviceName').value = device?.name || ''; $('deviceDevEui').value = device?.devEui || ''; $('deviceJoinEui').value = device?.joinEui || '';
        $('deviceActivation').value = device?.activation || 'OTAA'; $('deviceVersion').value = device?.version || '1.0.2'; $('deviceAppKey').value = ''; $('deviceNwkKey').value = '';
        $('deviceDevAddr').value = device?.devAddr || ''; $('deviceNwkSKey').value = ''; $('deviceAppSKey').value = '';
        $('deviceDialogNote').textContent = device ? 'Leave keys empty to retain them. Enter new values only when rotating credentials.' : 'Credentials are stored by the simulator; fields remain masked in the device table.';
        toggleActivationFields('device');
        $('deviceDialog').showModal(); $('deviceName').focus();
    }

    function toggleActivationFields(prefix) {
        const activation = $(`${prefix}Activation`)?.value || 'OTAA';
        const root = $(`${prefix}Activation`)?.closest('form') || document;
        root.querySelectorAll('[data-otaa-field]').forEach((field) => { field.hidden = activation === 'ABP'; });
        root.querySelectorAll('[data-abp-field]').forEach((field) => { field.hidden = activation !== 'ABP'; });
        const editing = prefix === 'setup' ? state.setupMode === 'edit' && Boolean(state.devices[0]) : Boolean($('editDeviceId')?.value);
        const nwk = $(`${prefix}NwkKey`); if (nwk) nwk.required = activation !== 'ABP' && $(`${prefix}Version`)?.value === '1.1' && !editing;
    }

    function ensureGatewayFaultFields() {
        const grid = $('gatewayForm')?.querySelector('.field-grid'); if (!grid || $('gatewayPacketLoss')) return;
        [['gatewayPacketLoss','Packet loss (0–1)','0','0','1'],['gatewayCrcErrorRate','CRC error rate (0–1)','0','0','1'],['gatewayLatencyMs','Latency (ms)','0','0','300000'],['gatewayClockDriftPpm','Clock drift (ppm)','0','-100000','100000']].forEach(([id,label,value,min,max]) => { const field = document.createElement('div'); field.className = 'field'; field.innerHTML = `<label for="${id}">${label}</label><input id="${id}" type="number" value="${value}" min="${min}" max="${max}" step="0.01">`; grid.append(field); });
    }

    function openGatewayDialog(gateway = null) {
        ensureGatewayFaultFields();
        const serverPicker = $('gatewayServer');
        serverPicker.replaceChildren(new Option('Direct endpoint', ''));
        for (const server of state.networkServers) serverPicker.add(new Option(server.name, server.id));
        serverPicker.value = gateway?.networkServerId || '';
        const registered = state.networkServers.find((item) => item.id === gateway?.networkServerId);
        $('gatewayDialogTitle').textContent = gateway ? 'Edit gateway' : 'Add gateway';
        $('editGatewayId').value = gateway?.id || ''; $('gatewayName').value = gateway?.name || ''; $('gatewayEui').value = gateway?.gatewayEui || gateway?.eui || '';
        $('gatewayHost').value = registered?.host || gateway?.networkHost || gateway?.host || state.config.networkHost || ''; $('gatewayPort').value = registered?.port || gateway?.networkPort || gateway?.port || state.config.networkPort || '';
        $('gatewayRegion').value = gateway?.region || state.config.region || 'EU868'; $('gatewayChannels').value = (gateway?.channels || state.config.channels || [868.1, 868.3, 868.5]).join(', ');
        $('gatewayJoinInterval').value = (gateway?.joinTimeout ?? 60000) / 1000;
        $('gatewayJoinAttempts').value = gateway?.maxJoinAttempts ?? 3;
        $('gatewayRssi').value = gateway?.radio?.rssi ?? gateway?.rssi ?? -72; $('gatewaySnr').value = gateway?.radio?.snr ?? gateway?.snr ?? 7.5;
        $('gatewayPacketLoss').value = gateway?.radio?.packetLoss ?? 0; $('gatewayCrcErrorRate').value = gateway?.radio?.crcErrorRate ?? 0; $('gatewayLatencyMs').value = gateway?.radio?.latencyMs ?? 0; $('gatewayClockDriftPpm').value = gateway?.radio?.clockDriftPpm ?? 0;
        $('gatewayDialog').showModal(); $('gatewayName').focus();
    }

    function parseImport(text, filename) {
        if (filename.toLowerCase().endsWith('.json')) {
            const data = JSON.parse(text); return Array.isArray(data) ? data : (data.devices || []);
        }
        const rows = [];
        let row = [], cell = '', quoted = false;
        const source = String(text || '').replace(/^\uFEFF/, '');
        for (let index = 0; index < source.length; index += 1) {
            const character = source[index];
            if (quoted) {
                if (character === '"' && source[index + 1] === '"') { cell += '"'; index += 1; }
                else if (character === '"') quoted = false;
                else cell += character;
            } else if (character === '"' && cell === '') quoted = true;
            else if (character === ',') { row.push(cell); cell = ''; }
            else if (character === '\n') { row.push(cell.replace(/\r$/, '')); if (row.some((value) => value !== '')) rows.push(row); row = []; cell = ''; }
            else cell += character;
        }
        if (quoted) throw new Error('CSV contains an unterminated quoted field.');
        row.push(cell.replace(/\r$/, ''));
        if (row.some((value) => value !== '')) rows.push(row);
        if (!rows.length) return [];
        const fields = rows.shift().map((field) => field.trim());
        if (fields.some((field) => !field)) throw new Error('CSV headers cannot be empty.');
        return rows.map((values) => Object.fromEntries(fields.map((field, index) => [field, values[index] ?? ''])));
    }

    function download(name, content, type) {
        const url = URL.createObjectURL(new Blob([content], { type }));
        const link = document.createElement('a'); link.href = url; link.download = name; link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function openSetup(mode) {
        const simulation = activeSimulation();
        if (mode === 'edit' && (!simulation || simulation.status !== 'stopped'))
            throw new Error('Stop the simulation before editing its configuration.');
        state.setupMode = mode;
        state.setupStep = 1;
        const gateway = mode === 'edit' ? state.gateways[0] : null;
        const device = mode === 'edit' ? state.devices[0] : null;
        $('setupTitle').textContent = mode === 'edit' ? 'Edit simulation configuration' : 'Configure a new simulation';
        $('setupSubmitButton').textContent = mode === 'edit' ? 'Save configuration' : 'Create simulation';
        $('setupName').value = mode === 'edit' ? simulation.name : '';
        $('setupNetworkHost').value = gateway?.networkHost || state.config.networkHost || 'host.docker.internal';
        $('setupNetworkPort').value = gateway?.networkPort || state.config.networkPort || 1700;
        $('setupRegion').value = gateway?.region || 'EU868';
        $('setupVersion').value = device?.version || '1.0.2';
        $('setupGatewayEui').value = gateway?.gatewayEui || '';
        $('setupChannels').value = (gateway?.channels || state.regions.find((item) => item.id === $('setupRegion').value)?.defaultChannels || [868.1, 868.3, 868.5]).join(', ');
        $('setupJoinInterval').value = (gateway?.joinTimeout ?? 60000) / 1000;
        $('setupJoinAttempts').value = gateway?.maxJoinAttempts ?? 3;
        $('setupRssi').value = gateway?.radio?.rssi ?? -72;
        $('setupSnr').value = gateway?.radio?.snr ?? 7.5;
        $('setupPacketLoss').value = gateway?.radio?.packetLoss ?? 0;
        $('setupCrcErrorRate').value = gateway?.radio?.crcErrorRate ?? 0;
        $('setupLatencyMs').value = gateway?.radio?.latencyMs ?? 0;
        $('setupClockDriftPpm').value = gateway?.radio?.clockDriftPpm ?? 0;
        $('setupDeviceName').value = device?.name || '';
        $('setupActivation').value = device?.activation || 'OTAA';
        $('setupDevEui').value = device?.devEui || '';
        $('setupJoinEui').value = device?.joinEui || '';
        $('setupAppKey').value = '';
        $('setupNwkKey').value = '';
        $('setupDevAddr').value = device?.devAddr || '';
        $('setupNwkSKey').value = '';
        $('setupAppSKey').value = '';
        toggleActivationFields('setup');
        renderSetupStep();
        showView('setup', true);
    }

    async function setupSubmit() {
        const name = $('setupName').value.trim();
        if (!name) throw new Error('Enter a simulation name.');
        const activation = $('setupActivation').value; const device = { name: $('setupDeviceName').value.trim(), activation, devEui: $('setupDevEui').value.trim(), joinEui: $('setupJoinEui').value.trim(), appKey: $('setupAppKey').value.trim(), nwkKey: $('setupNwkKey').value.trim(), devAddr: $('setupDevAddr').value.trim(), nwkSKey: $('setupNwkSKey').value.trim(), appSKey: $('setupAppSKey').value.trim(), version: $('setupVersion').value };
        const gateway = { name: 'First gateway', gatewayEui: $('setupGatewayEui').value.trim(), networkHost: $('setupNetworkHost').value.trim(), networkPort: Number($('setupNetworkPort').value), region: $('setupRegion').value, channels: $('setupChannels').value.split(',').map((value) => Number(value.trim())).filter(Number.isFinite), joinTimeout: Number($('setupJoinInterval').value) * 1000, maxJoinAttempts: Number($('setupJoinAttempts').value), radio: { rssi: Number($('setupRssi').value), snr: Number($('setupSnr').value), packetLoss: Number($('setupPacketLoss')?.value || 0), crcErrorRate: Number($('setupCrcErrorRate')?.value || 0), latencyMs: Number($('setupLatencyMs')?.value || 0), clockDriftPpm: Number($('setupClockDriftPpm')?.value || 0) } };
        if (state.setupMode !== 'edit') {
            await createSimulation(name);
            state.setupMode = 'edit';
        }
        if (state.gateways[0]) gateway.id = state.gateways[0].id;
        if (state.devices[0]) device.id = state.devices[0].id;
        await saveGateway(gateway);
        await saveDevice(device);
        if (activeSimulation()?.name !== name) await renameSimulation(name);
        await loadActiveData(); showView('operations', true); toast('Simulation configuration saved');
    }

    function connectSocket() {
        if (typeof window.io !== 'function') { setConnection(false, 'Live socket unavailable'); return; }
        state.socket = window.io({ autoConnect: false });
        state.socket.on('connect', () => { state.socketId = state.socket.id; setConnection(true, 'Live control plane connected'); if (state.activeId) state.socket.emit('subscribe_simulation', state.activeId); if (state.activeId) request(currentPath('/status')).then((status) => { state.status = status; setRunState(); }).catch(() => {}); });
        state.socket.on('disconnect', () => { state.socketId = ''; setConnection(false, 'Live connection lost; reconnecting'); });
        state.socket.on('connect_error', (error) => { setConnection(false, `Connection blocked: ${error.message}`); });
        state.socket.on('simulation_event', addEvent); state.socket.on('event', addEvent); state.socket.on('packet', addEvent); state.socket.on('downlink', (data) => addEvent({ type: 'downlink', message: 'Downlink received', details: data }));
        state.socket.on('join_status', (status) => { state.status = status; setRunState(status); if (status.error || status.joined === true) addEvent({ type: status.error ? 'error' : 'join', message: status.error || 'Device joined network', details: status }); });
        state.socket.on('simulation_updated', async () => { await loadSimulations(); await loadActiveData(); });
        state.socket.on('devices_updated', async () => { await loadActiveData(); }); state.socket.on('gateways_updated', async () => { await loadActiveData(); });
        state.socket.connect();
        window.setInterval(() => { if (state.socket.connected) state.socket.emit('heartbeat'); }, 30000);
    }

    function bindEvents() {
        $('manualPort').max = '223';
        $('devicesTitle').nextElementSibling.textContent = 'Manage device identities and run state. Credential values stay redacted; the table shows only whether the required keys are configured.';
        document.querySelectorAll('dialog form button[value="cancel"]').forEach((button) => button.addEventListener('click', (event) => {
            event.preventDefault();
            button.closest('dialog').close('cancel');
        }));
        document.querySelectorAll('[data-view-button]').forEach((button) => button.addEventListener('click', () => showView(button.dataset.viewButton, true)));
        $('simulationSelect').addEventListener('change', () => changeSimulation().catch((error) => toast(error.message, true)));
        $('newSimulation').addEventListener('click', () => openSetup('new'));
        $('listNewSimulation').addEventListener('click', () => openSetup('new'));
        $('renameSimulation').addEventListener('click', () => {
            if (activeSimulation()?.status !== 'stopped') return toast('Stop this simulation before editing its network server.', true);
            if (!state.gateways.length) return toast('Add a gateway first.', true);
            $('networkHost').value = state.config.networkHost || '';
            $('networkPort').value = state.config.networkPort || '';
            $('networkDialog').showModal();
        });
        $('setupCancel').addEventListener('click', () => showView('operations', true));
        $('runSimulation').addEventListener('click', () => simulationAction($('runState').textContent === 'Paused' ? 'resume' : 'start').catch((error) => toast(error.message, true)));
        $('pauseSimulation').addEventListener('click', () => simulationAction('pause').catch((error) => toast(error.message, true)));
        $('stopSimulation').addEventListener('click', () => simulationAction('stop').catch((error) => toast(error.message, true)));
        $('deleteSimulation').addEventListener('click', () => { const simulation = activeSimulation(); if (simulation) dialogConfirm('Delete simulation?', `Delete “${simulation.name}” and its saved inventory? This cannot be undone.`, () => deleteSimulation(simulation.id)); });
        $('simulationRows').addEventListener('click', async (event) => {
            const button = event.target.closest('[data-simulation-action]');
            if (!button) return;
            const id = button.dataset.id, action = button.dataset.simulationAction;
            const simulation = state.simulations.find((item) => item.id === id);
            if (!simulation) return;
            try {
                if (action === 'delete') return dialogConfirm('Delete simulation?', `Delete “${simulation.name}” and its saved inventory? This cannot be undone.`, () => deleteSimulation(id));
                await selectSimulation(id);
                if (action === 'edit') return openSetup('edit');
                if (action === 'select') return showView('operations', true);
                await simulationAction(action);
            } catch (error) { toast(error.message, true); }
        });
        $('deviceSearch').addEventListener('input', renderDevices); $('deviceStatusFilter').addEventListener('change', renderDevices);
        $('selectAllDevices').addEventListener('change', (event) => { document.querySelectorAll('[data-select-device]').forEach((input) => { if (event.target.checked) state.selectedDevices.add(input.dataset.selectDevice); else state.selectedDevices.delete(input.dataset.selectDevice); }); renderDevices(); });
        $('deviceRows').addEventListener('change', (event) => { const id = event.target.dataset.selectDevice; if (!id) return; if (event.target.checked) state.selectedDevices.add(id); else state.selectedDevices.delete(id); });
        $('deviceRows').addEventListener('click', (event) => { const button = event.target.closest('[data-device-action]'); if (!button) return; const device = state.devices.find((item) => item.id === button.dataset.id); if (!device) return; if (button.dataset.deviceAction === 'edit') openDeviceDialog(device); else dialogConfirm('Delete device?', `Delete “${device.name}” from this simulation?`, () => deleteDevice(device.id)); });
        $('addDevice').addEventListener('click', () => openDeviceDialog());
        $('deviceForm').addEventListener('submit', async (event) => { event.preventDefault(); try { await saveDevice(formDataDevice()); $('deviceDialog').close(); toast('Device saved'); } catch (error) { toast(error.message, true); } });
        $('deviceActivation').addEventListener('change', () => toggleActivationFields('device')); $('deviceVersion').addEventListener('change', () => toggleActivationFields('device')); $('setupActivation').addEventListener('change', () => toggleActivationFields('setup')); $('setupVersion').addEventListener('change', () => toggleActivationFields('setup'));
        $('bulkJoin').addEventListener('click', async () => { const ids = [...state.selectedDevices]; if (!ids.length) return toast('Select one or more devices to activate.', true); for (const id of ids) { $('manualDevice').value = id; await manualJoin(); } toast(`${ids.length} device${ids.length === 1 ? '' : 's'} activated or joining`); });
        $('importDevices').addEventListener('click', () => $('deviceImportFile').click());
        $('deviceImportFile').addEventListener('change', async (event) => { const file = event.target.files[0]; if (!file) return; try { const rows = parseImport(await file.text(), file.name); if (!rows.length) throw new Error('The import file contains no devices.'); if (state.activeId !== 'legacy-default') { await request(currentPath('/devices/import'), { method: 'POST', body: JSON.stringify({ devices: rows }) }); await loadActiveData(); } else { for (const row of rows) await saveDevice({ ...row, name: row.name || row.label || row.devEui }); } toast(`${rows.length} device${rows.length === 1 ? '' : 's'} imported`); } catch (error) { toast(`Import failed: ${error.message}`, true); } finally { event.target.value = ''; } });
        $('exportDevices').addEventListener('click', () => { const secretFields = new Set(['appKey','nwkKey','nwkSKey','appSKey','session','state','pendingJoin']); const safe = state.devices.map((device) => Object.fromEntries(Object.entries(device).filter(([key]) => !secretFields.has(key)))); download('loraforge-devices.json', JSON.stringify(safe, null, 2), 'application/json'); });
        $('addGateway').addEventListener('click', () => openGatewayDialog());
        $('gatewayRows').addEventListener('click', async (event) => {
            const button = event.target.closest('[data-gateway-action]');
            if (!button) return;
            const gateway = state.gateways.find((item) => item.id === button.dataset.id);
            if (!gateway) return;
            switch (button.dataset.gatewayAction) {
                case 'edit':
                    openGatewayDialog(gateway);
                    break;
                case 'delete':
                    dialogConfirm('Delete gateway?', `Delete “${gateway.name}” from this simulation?`, () => deleteGateway(gateway.id));
                    break;
                case 'diagnose':
                    button.disabled = true;
                    try {
                        const path = currentPath(`/connection-diagnostic?gatewayId=${encodeURIComponent(gateway.id)}`);
                        const { host, port, addresses } = await request(path);
                        toast(`${host}:${port} resolved to ${addresses.join(', ')}. UDP response was not checked.`);
                    } catch (error) {
                        toast(`${gateway.name || 'Gateway'}: ${error.message}`, true);
                    } finally {
                        button.disabled = false;
                    }
                    break;
            }
        });
        $('gatewayForm').addEventListener('submit', async (event) => { event.preventDefault(); try { await saveGateway(gatewayPayload()); $('gatewayDialog').close(); toast('Gateway saved'); } catch (error) { toast(error.message, true); } });
        $('gatewayServer').addEventListener('change', () => {
            const server = state.networkServers.find((item) => item.id === $('gatewayServer').value);
            if (server) { $('gatewayHost').value = server.host; $('gatewayPort').value = server.port; }
        });
        $('addNetworkServer').addEventListener('click', () => openNetworkServerDialog());
        $('networkServerRows').addEventListener('click', (event) => {
            const button = event.target.closest('[data-server-action]');
            if (!button) return;
            const server = state.networkServers.find((item) => item.id === button.dataset.id);
            if (!server) return;
            if (button.dataset.serverAction === 'edit') return openNetworkServerDialog(server);
            dialogConfirm('Delete network server?', `Delete “${server.name}”? Gateways using it must be reassigned first.`, async () => {
                await request(`/api/network-servers/${encodeURIComponent(server.id)}`, { method: 'DELETE' });
                await reloadNetworkServers();
            });
        });
        $('networkServerForm').addEventListener('submit', async (event) => {
            event.preventDefault();
            try {
                const id = $('networkServerId').value;
                await request(id ? `/api/network-servers/${encodeURIComponent(id)}` : '/api/network-servers', {
                    method: id ? 'PUT' : 'POST', body: JSON.stringify({ name: $('networkServerName').value.trim(),
                        host: $('networkServerHost').value.trim(), port: Number($('networkServerPort').value) })
                });
                $('networkServerDialog').close();
                await reloadNetworkServers();
                toast('Network server saved');
            } catch (error) { toast(error.message, true); }
        });
        $('setupRegion').addEventListener('change', () => applyRegionDefaults($('setupRegion').value, 'setupChannels'));
        $('gatewayRegion').addEventListener('change', () => applyRegionDefaults($('gatewayRegion').value, 'gatewayChannels'));
        $('scenarioType').addEventListener('change', () => { $('scenarioDescription').textContent = scenarioCopy[$('scenarioType').value]; });
        ensureScenarioPicker();
        $('scenarioSelect').addEventListener('change', () => { state.scenario = state.scenarios.find((scenario) => scenario.id === $('scenarioSelect').value) || null; renderScenario(); });
        $('newScenario').addEventListener('click', () => { state.scenario = null; renderScenario(); $('scenarioName').focus(); });
        $('listNewScenario').addEventListener('click', () => { state.scenario = null; renderScenario(); $('scenarioName').focus(); });
        $('scenarioRows').addEventListener('click', async (event) => {
            const button = event.target.closest('[data-scenario-action]');
            if (!button) return;
            const scenario = state.scenarios.find((item) => item.id === button.dataset.id);
            if (!scenario) return;
            const action = button.dataset.scenarioAction;
            if (action === 'delete') return dialogConfirm('Delete scenario?', `Remove “${scenario.name}” from this simulation?`, async () => {
                await request(currentPath(`/scenarios/${encodeURIComponent(scenario.id)}`), { method: 'DELETE' });
                state.scenarios = state.scenarios.filter((item) => item.id !== scenario.id);
                state.scenario = state.scenarios[0] || null; renderScenario();
            });
            if (action === 'edit') { state.scenario = scenario; renderScenario(); $('scenarioName').focus(); return; }
            try {
                const updated = await request(currentPath(`/scenarios/${encodeURIComponent(scenario.id)}`),
                    { method: 'PUT', body: JSON.stringify({ enabled: scenario.enabled === false }) });
                Object.assign(scenario, updated);
                if (state.scenario?.id === scenario.id) state.scenario = scenario;
                renderScenario();
                toast(scenario.enabled === false ? 'Scenario stopped' : 'Scenario enabled for this simulation');
            } catch (error) { toast(error.message, true); }
        });
        $('scenarioForm').addEventListener('submit', (event) => { event.preventDefault(); saveScenario().catch((error) => toast(error.message, true)); });
        $('clearScenario').addEventListener('click', () => { if (!state.scenario?.id || state.activeId === 'legacy-default') { state.scenario = null; renderScenario(); return; } const removed = state.scenario; dialogConfirm('Delete scenario?', `Remove “${removed.name}” from the active simulation?`, async () => { await request(currentPath(`/scenarios/${encodeURIComponent(removed.id)}`), { method: 'DELETE' }); state.scenarios = state.scenarios.filter((scenario) => scenario.id !== removed.id); state.scenario = state.scenarios[0] || null; renderScenario(); }); });
        $('manualDevice').addEventListener('change', renderManualJoinStatus);
        $('manualJoin').addEventListener('click', () => manualJoin().catch((error) => { $('manualNotice').textContent = `${error.message} Fix the device configuration, start the gateway, then try again.`; toast(error.message, true); renderManualJoinStatus(); }));
        $('manualForm').addEventListener('submit', (event) => { event.preventDefault(); manualSend().catch((error) => { $('manualNotice').textContent = `${error.message} Check the selected device, payload, and radio settings.`; toast(error.message, true); }); });
        $('networkForm').addEventListener('submit', async (event) => { event.preventDefault(); try { await saveSettings(); await loadActiveData(); $('networkDialog').close(); toast('Network server saved'); } catch (error) { toast(error.message, true); } });
        $('passwordForm').addEventListener('submit', async (event) => {
            event.preventDefault();
            try {
                await request('/auth/password', { method: 'POST', body: JSON.stringify({ currentPassword: $('currentPassword').value, newPassword: $('newPassword').value }) });
                event.target.reset(); toast('Password changed. Other sessions were signed out.');
            } catch (error) { toast(error.message, true); }
        });
        $('accountSignOut').addEventListener('click', async () => {
            await fetch('/auth/logout', { method: 'POST' });
            window.location.assign('/');
        });
        document.querySelectorAll('[data-event-filter]').forEach((button) => button.addEventListener('click', () => { state.eventFilter = button.dataset.eventFilter; document.querySelectorAll('[data-event-filter]').forEach((item) => item.setAttribute('aria-pressed', String(item === button))); renderEvents(); }));
        $('eventTimeline').addEventListener('click', (event) => { const button = event.target.closest('[data-event-index]'); if (button) showEvent(state.events[Number(button.dataset.eventIndex)]); });
        document.querySelectorAll('[data-wizard-next]').forEach((button) => button.addEventListener('click', () => { const section = button.closest('[data-step]'); const fields = [...section.querySelectorAll('[required]')]; if (!fields.every((field) => field.reportValidity())) return; state.setupStep = Math.min(5, state.setupStep + 1); renderSetupStep(); }));
        document.querySelectorAll('[data-wizard-back]').forEach((button) => button.addEventListener('click', () => { state.setupStep = Math.max(1, state.setupStep - 1); renderSetupStep(); }));
        $('setupForm').addEventListener('submit', (event) => { event.preventDefault(); setupSubmit().catch((error) => toast(error.message, true)); });
    }

    function renderSetupStep() {
        document.querySelectorAll('.wizard-step').forEach((section) => { section.hidden = Number(section.dataset.step) !== state.setupStep; });
        document.querySelectorAll('[data-step-marker]').forEach((marker) => { const number = Number(marker.dataset.stepMarker); marker.classList.toggle('active', number === state.setupStep); marker.classList.toggle('complete', number < state.setupStep); });
        if (state.setupStep === 5) $('diagnosticMessage').textContent =
            `${$('setupName').value.trim() || 'Simulation'} · ${$('setupNetworkHost').value.trim()}:${$('setupNetworkPort').value} · gateway ${$('setupGatewayEui').value.trim() || 'not set'} · device ${$('setupDevEui').value.trim() || 'not set'}.`;
        document.querySelector(`.wizard-step[data-step="${state.setupStep}"] input, .wizard-step[data-step="${state.setupStep}"] select`)?.focus();
    }

    async function init() {
        const me = await fetch('/auth/me', { credentials: 'same-origin', cache: 'no-store' });
        if (!me.ok) { window.location.replace('/'); return; }
        bindEvents(); connectSocket(); const ready = await refreshAll(); renderEvents();
        if (ready && state.activeId && state.socket?.connected) state.socket.emit('subscribe_simulation', state.activeId);
        let account;
        try { account = await loadAccount(); }
        catch (error) { toast(`Account details could not be loaded: ${error.message}`, true); }
        const requestedView = window.location.hash.slice(1);
        if (requestedView && viewCopy[requestedView] && requestedView !== 'setup') showView(requestedView);
        window.setInterval(() => { pollActiveSimulation(); }, 3000);
        window.setInterval(() => { if (!document.hidden && state.view === 'simulations') loadSimulations().catch(() => {}); }, 5000);
        let lastActivitySent = 0;
        const recordActivity = () => {
            const current = Date.now();
            if (current - lastActivitySent < 60_000) return;
            lastActivitySent = current;
            request('/auth/activity', { method: 'POST' }).catch(() => {});
        };
        for (const event of ['pointerdown', 'keydown', 'input'])
            document.addEventListener(event, (detail) => { if (detail.isTrusted) recordActivity(); }, { passive: true });
        if (ready && account && !account.onboardingSeenAt) {
            try {
                await request('/api/account/onboarding-seen', { method: 'POST' });
                openSetup('first');
            } catch (error) { toast(`First-run state could not be saved: ${error.message}`, true); }
        }
    }

    init().catch((error) => { toast(error.message, true); });
})();
