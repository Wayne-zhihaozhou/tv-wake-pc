// ===== COLD-START PROBE (diagnostic logging) =====
// Two-write strategy so an early-crashing boot is still observable:
//   path A: console.log -> webOS logsvc -> /var/log/legacy-log  (needs stdout capture alive)
//   path B: appendFileSync -> /var/log/wol_coldstart_probe.log  (survives if stdout routing broke)
var _PROBE_PATH = '/var/log/wol_coldstart_probe.log';
// Firmware 43.22.38 turned /tmp/var/log read-only (dr-xr-xr-x), so the primary
// probe path can fail. Fall back to the service's own directory, which is
// writable by the service and readable by prisoner over SSH.
var _PROBE_PATHS = [_PROBE_PATH, __dirname + '/wol_coldstart_probe.log'];
var _PROBE_ACTIVE = null;
// Hard cap so the probe file can never grow unbounded on the TV:
// once it exceeds this size it is truncated before the next append.
var _PROBE_MAX_BYTES = 256 * 1024;
var _PROBE_FS = null;

// Shared path-B writer: append one line to the first writable probe path,
// with a hard size cap. The active path is cached but re-probed on failure.
function probeAppend(line) {
    try {
        if (!_PROBE_FS) { try { _PROBE_FS = require('fs'); } catch (e) {} }
        if (!_PROBE_FS) { return; }
        var candidates = _PROBE_ACTIVE ? [_PROBE_ACTIVE].concat(_PROBE_PATHS) : _PROBE_PATHS;
        for (var i = 0; i < candidates.length; i++) {
            var p = candidates[i];
            if (candidates.indexOf(p) !== i) { continue; }
            try {
                try {
                    var st = _PROBE_FS.statSync(p);
                    if (st.size > _PROBE_MAX_BYTES) { _PROBE_FS.writeFileSync(p, ''); }
                } catch (e) {}
                _PROBE_FS.appendFileSync(p, line + '\n');
                if (_PROBE_ACTIVE !== p) {
                    _PROBE_ACTIVE = p;
                    if (p !== _PROBE_PATHS[0]) {
                        ringPush('warn', 'probe fallback path in use', { path: p, primary: _PROBE_PATHS[0] });
                        try { console.log('[wakepc][warn] probe fallback path in use ' + p); } catch (e) {}
                    }
                }
                return;
            } catch (e) { /* this path unwritable: try next candidate */ }
        }
    } catch (e) {}
}

// ===== In-memory log ring =====
// Kept so logs can be queried over Luna (getLogs) without SSH access.
var LOG_RING_MAX = 300;
var logRing = [];

function fmtExtra(extra) {
    if (extra === undefined || extra === null) { return ''; }
    try { return ' ' + JSON.stringify(extra); } catch (e) { return ' [unserializable]'; }
}

function ringPush(level, msg, extra) {
    try {
        var entry = { at: Date.now(), t: new Date().toISOString(), level: level, msg: String(msg) };
        if (extra !== undefined && extra !== null) { entry.extra = extra; }
        logRing.push(entry);
        if (logRing.length > LOG_RING_MAX) { logRing.shift(); }
    } catch (e) {}
}

// P(): cold-start probe, kept for compatibility with existing docs/scripts.
// Writes path B (probe file) + path A (stdout) and feeds the log ring.
function P(m, extra) {
    probeAppend(new Date().toISOString() + ' [probe] ' + m + fmtExtra(extra));
    ringPush('probe', m, extra);
    try { process.stdout.write('[coldstart] ' + m + fmtExtra(extra) + '\n'); } catch (e) {}
}

// LOG(): unified leveled logger for runtime events.
// info -> console only (path A); warn/error -> console + probe file (path B),
// so failures leave a trace even when stdout capture is broken.
function LOG(level, msg, extra) {
    ringPush(level, msg, extra);
    var text = '[wakepc][' + level + '] ' + msg + fmtExtra(extra);
    try {
        if (level === 'error') { console.error(text); } else { console.log(text); }
    } catch (e) {}
    if (level === 'warn' || level === 'error') {
        probeAppend(new Date().toISOString() + ' [' + level + '] ' + msg + fmtExtra(extra));
    }
}

// Crash forensics: an uncaught exception used to kill the service silently.
// Now it is always recorded (probe file + ring + syslog). We log and keep
// running: for an appliance-style wake service, staying alive beats exiting.
process.on('uncaughtException', function (err) {
    var info = {
        message: String(err && err.message || err),
        stack: err && err.stack ? String(err.stack).split('\n').slice(0, 6).join(' | ') : ''
    };
    P('UNCAUGHT EXCEPTION', info);
    LOG('error', 'uncaughtException', info);
});
process.on('unhandledRejection', function (reason) {
    LOG('error', 'unhandledRejection', { reason: String(reason && reason.message || reason) });
});
process.on('exit', function (code) {
    probeAppend(new Date().toISOString() + ' [probe] process exit code=' + code);
});

P('module load start');
var Service = require('webos-service');   P('require webos-service ok')
var dgram = require('dgram');             P('require dgram ok')
var os = require('os');                   P('require os ok')
var fs = require('fs');                   P('require fs ok')
var net = require('net');                 P('require net ok')

var SERVICE_NAME = 'com.woltv.wakepc.service';
var APP_ID = 'com.woltv.wakepc';
var DB_URI = 'luna://com.palm.db';
var KIND = 'com.woltv.wakepc:1';
var TVPOWER_URI = 'luna://com.webos.service.tvpower/power';
var ACTIVITY_URI = 'luna://com.palm.activitymanager';

var FLAGS = {
    broadcast: true
};

var DEFAULT_CONFIG = {
    mac: 'CC:28:AA:A7:B4:1F',
    ip: '255.255.255.255',
    port: 9,
    enableWake: true
};

// Runtime feature switch (configured through the config doc).
// When the feature is off, none of its code runs (no subscriptions, no timers),
// so consumption is kept to a minimum.
// FEATURE.wake holds the desired on/off state; wakeStarted tracks whether the
// corresponding subscriptions/timers are actually running.
var FEATURE = { wake: true };
var wakeStarted = false;

var service;
try { service = new Service(SERVICE_NAME); P('new Service ok'); }
catch (e) { P('new Service FAILED', e && e.message ? e.message : String(e)); throw e; }
var lastSend = { at: 0, ok: false, error: '', reason: '' };

var configCache = null;
var startedAt = Date.now();
var resident = { ok: false, at: 0, error: '', activityId: '' };

var POWER_TRIGGERS = [
    { method: 'registerPreparePowerOn', ack: 'responsePreparePowerOn', wake: true },
    { method: 'registerPrepareResume', ack: 'responsePrepareResume', wake: true }
];

var power = {
    eventCount: 0,
    lastEvent: null,
    events: [],
    triggers: {}
};

function nowIso() {
    return new Date().toISOString();
}

function rememberEvent(text) {
    power.events.push(text);
    if (power.events.length > 12) { power.events.shift(); }
}

function lunaCall(uri, method, parameters, cb, timeoutMs) {
    var called = false;
    var timer = setTimeout(function () {
        if (!called) {
            called = true;
            LOG('warn', 'luna timeout', { uri: uri, method: method, timeoutMs: timeoutMs || 5000 });
            cb({ returnValue: false, errorText: 'luna timeout' });
        }
    }, timeoutMs || 5000);
    try {
        service.call(uri + '/' + method, parameters, function (message) {
            if (!called) {
                called = true;
                clearTimeout(timer);
                var payload = message.payload || { returnValue: false };
                if (payload.returnValue === false && payload.errorText) {
                    LOG('warn', 'luna error response', { uri: uri, method: method, errorText: payload.errorText });
                }
                cb(payload);
            }
        });
    } catch (e) {
        if (!called) {
            called = true;
            clearTimeout(timer);
            LOG('error', 'luna call threw', { uri: uri, method: method, error: String(e && e.message || e) });
            cb({ returnValue: false, errorText: String(e && e.message || e) });
        }
    }
}

function dbCall(method, parameters, cb, timeoutMs) {
    lunaCall(DB_URI, method, parameters, cb, timeoutMs);
}

function ensureKind(cb) {
    dbCall('putKind', {
        id: KIND,
        owner: SERVICE_NAME,
        private: true,
        indexes: [{ name: 'default', props: [{ name: '_kind' }] }]
    }, function () {
        cb();
    });
}

function fullConfig(device) {
    var cfg = {
        broadcast: FLAGS.broadcast
    };
    cfg.mac = (device && device.mac) || DEFAULT_CONFIG.mac;
    cfg.ip = (device && device.ip) || DEFAULT_CONFIG.ip;
    cfg.port = (device && typeof device.port === 'number') ? device.port : DEFAULT_CONFIG.port;
    cfg.enableWake = (device && typeof device.enableWake === 'boolean') ? device.enableWake : DEFAULT_CONFIG.enableWake;
    cfg._id = device && device._id;
    return cfg;
}

function loadConfig(cb) {
    if (configCache) { P('loadConfig cache', { mac: fullConfig(configCache).mac }); cb(null, fullConfig(configCache)); return; }
    dbCall('find', { query: { from: KIND } }, function (res) {
        var raw = null;
        if (res && res.returnValue && res.results && res.results.length > 0) {
            raw = res.results[0];
        }
        if (!res || res.returnValue === false) {
            // Previously silent: a db failure looked identical to "no config yet".
            LOG('error', 'loadConfig db find failed, falling back to defaults', { errorText: (res && res.errorText) || 'no response' });
        }
        configCache = raw || {};
        var loaded = fullConfig(configCache);
        P('loadConfig db', { mac: loaded.mac, enableWake: loaded.enableWake });
        cb(null, loaded);
    });
}

function saveConfig(cfg, cb) {
    loadConfig(function (err, existing) {
        var obj = {};
        if (existing && existing._id) { obj._id = existing._id; }
        obj._kind = KIND;
        obj.mac = (cfg.mac || DEFAULT_CONFIG.mac).toString();
        obj.ip = (cfg.ip || DEFAULT_CONFIG.ip).toString();
        obj.port = typeof cfg.port === 'number' ? cfg.port : DEFAULT_CONFIG.port;
        obj.enableWake = typeof cfg.enableWake === 'boolean' ? cfg.enableWake : DEFAULT_CONFIG.enableWake;

        configCache = obj;
        P('saveConfig write', { mac: obj.mac, enableWake: obj.enableWake });

        function doPut() {
            dbCall('put', { objects: [obj] }, function (res) {
                if (res && res.returnValue) {
                    P('saveConfig ok');
                    cb(null, fullConfig(configCache));
                } else {
                    LOG('warn', 'saveConfig put failed, ensureKind + retry', { errorText: (res && res.errorText) || 'no response' });
                    ensureKind(function () {
                        dbCall('put', { objects: [obj] }, function (res2) {
                            if (res2 && res2.returnValue) {
                                P('saveConfig ok (after ensureKind)');
                                cb(null, fullConfig(configCache));
                            } else {
                                // Bug fix: the retry used to report "ok" even when it failed.
                                LOG('error', 'saveConfig failed after retry', { errorText: (res2 && res2.errorText) || 'no response' });
                                cb({ errorText: '保存配置失败: ' + ((res2 && res2.errorText) || 'db put failed') });
                            }
                        });
                    });
                }
            });
        }
        doPut();
    });
}

function getLocalIpv4() {
    try {
        var ifaces = os.networkInterfaces();
        for (var name in ifaces) {
            var arr = ifaces[name];
            if (!arr) { continue; }
            for (var i = 0; i < arr.length; i++) {
                var a = arr[i];
                var fam = a.family;
                var isIpv4 = (fam === 'IPv4' || fam === 4);
                if (isIpv4 && !a.internal) {
                    var p = String(a.address).split('.').map(Number);
                    if (p.length === 4 && p[0] === 169 && p[1] === 254) { continue; }
                    return a.address;
                }
            }
        }
    } catch (e) { }
    return null;
}

function parseArpTableText(text) {
    var out = [];
    var lines = String(text || '').split('\n');
    for (var i = 1; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) { continue; }
        var f = line.split(/\s+/);
        var ip = f[0] || '';
        var mac = f[3] || '';
        var dev = f[5] || '';
        if (ip && /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(mac) &&
            mac !== '00:00:00:00:00:00') {
            out.push({ ip: ip, mac: mac, device: dev });
        }
    }
    return out;
}

function readArpTable() {
    var devices = [];
    try {
        var text = fs.readFileSync('/proc/net/arp', 'utf8');
        devices = parseArpTableText(text);
    } catch (e) {
        devices = [];
    }
    return devices;
}

function tcpProbe(host, port, timeoutMs, cb) {
    var sock;
    try {
        sock = new net.Socket();
    } catch (e) {
        cb();
        return;
    }
    var done = false;
    function finish() {
        if (done) { return; }
        done = true;
        try { sock.destroy(); } catch (e) { }
        cb();
    }
    sock.setTimeout(timeoutMs);
    sock.once('connect', finish);
    sock.once('timeout', finish);
    sock.once('error', finish);
    sock.once('close', finish);
    try {
        sock.connect(port, host);
    } catch (e) {
        finish();
    }
}

function tcpSweep(cb) {
    var ip = getLocalIpv4();
    if (!ip) { P('tcpSweep skip: no local IPv4'); cb(); return; }
    var parts = ip.split('.').map(Number);
    var subnet = parts[0] + '.' + parts[1] + '.' + parts[2] + '.';
    var own = parts[3];
    var targets = [];
    for (var i = 1; i < 255; i++) {
        if (i !== own) { targets.push(subnet + i); }
    }
    var PORTS = [445];
    var total = targets.length * PORTS.length;
    var index = 0;
    var inflight = 0;
    var MAX = 50;
    function next() {
        while (inflight < MAX && index < total) {
            var ti = Math.floor(index / PORTS.length);
            var pi = index % PORTS.length;
            index++;
            inflight++;
            (function (host, port) {
                tcpProbe(host, port, 700, function () { inflight--; next(); });
            })(targets[ti], PORTS[pi]);
        }
        if (inflight === 0 && index >= total) { cb(); }
    }
    next();
}

function dedupe(list) {
    var seen = {};
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var d = list[i];
        var key = d.mac + '|' + d.ip;
        if (!seen[key]) { seen[key] = true; out.push(d); }
    }
    return out;
}

function scanDevices(cb) {
    var localIp = getLocalIpv4();
    var initial = readArpTable();
    var broadcast = null;
    if (localIp) {
        var parts = localIp.split('.').map(Number);
        broadcast = parts[0] + '.' + parts[1] + '.' + parts[2] + '.255';
    }
    tcpSweep(function () {
        var after = readArpTable();
        var merged = dedupe(initial.concat(after));
        merged.sort(function (a, b) { return a.ip.localeCompare(b.ip); });
        cb(null, { devices: merged, broadcast: broadcast, localIp: localIp });
    });
}

function buildMagicPacket(mac) {
    var hex = String(mac || '').replace(/[^0-9a-fA-F]/g, '');
    if (hex.length !== 12) {
        throw new Error('Invalid MAC address: ' + mac);
    }
    var macBuf = Buffer.from(hex, 'hex');
    var packet = Buffer.alloc(6 + 16 * 6);
    for (var i = 0; i < 6; i++) {
        packet[i] = 0xFF;
    }
    for (var j = 0; j < 16; j++) {
        macBuf.copy(packet, 6 + j * 6);
    }
    return packet;
}

// ===== Magic-packet send strategy (robust against deep-suspend resume) =====
// Field evidence (2026-12-03, OLED55G6PCA, WiFi wlan0): after a long off the TV
// drops into deep "Suspend" (NOT quick-start Active Standby). On resume the WiFi
// driver fully re-initializes, but connectionmanager still reports the STALE
// pre-suspend "connected" state. Measured timeline on the failing power-on:
//   11:21:38.130  service fired the magic packet (UDP callback "OK")
//   11:21:38.486  wpa_supplicant CTRL-EVENT-DISCONNECTED  (radio drops AFTER send)
//   11:21:39.66   CTRL-EVENT-CONNECTED (re-associated)
//   11:21:41.5+   DHCP / network actually usable
// So the single packet was queued ~3.5s before the network was truly up and was
// lost. A UDP send callback "OK" only means the packet was queued to the socket,
// NOT that it left the radio. The old logic gated on one (stale) "connected"
// report and stopped at the first locally-"successful" send -> exactly one lost
// packet. Short offs stay in Active Standby (WiFi stays associated) so the single
// send worked; long offs fall to Suspend and probabilistically failed.
//
// Fix: do NOT gate on a single possibly-stale "connected" report and do NOT stop
// at the first local "success". Fire a spread-out burst schedule from the trigger
// moment, front-loaded to cover the measured ~3-4s WiFi re-init window, with a
// sparse tail as insurance for slower (cold-boot) networking. Keep sending
// regardless of individual local results; once the NIC is truly up a later burst
// lands. Scheduling uses setTimeout (monotonic in libuv) so the NTP wall-clock
// jump after resume (clock was ~18h stale at the trigger) cannot break timing.
//
// Delays are ms from the trigger; each burst sends PACKETS_PER_BURST packets.
var SEND_BURST_DELAYS_MS = [0, 800, 1600, 2800, 4500, 7000, 11000, 18000, 30000, 50000, 75000, 100000];
var PACKETS_PER_BURST = 3;
var PACKET_GAP_MS = 150;

// Send the magic packet on a bounded burst schedule. The caller's callback is
// invoked after the FIRST burst so Luna callers / the UI get a prompt response,
// while the remaining insurance bursts continue in the background to guarantee
// actual delivery once the network is truly ready. Duplicate WOL packets are
// harmless: an already-awake PC simply ignores them.
function sendWOLWhenNetworkReady(cfg, cb) {
    var burstIndex = 0;
    var firstReported = false;
    LOG('info', 'wol burst schedule start', { mac: cfg && cfg.mac, ip: cfg && cfg.ip, bursts: SEND_BURST_DELAYS_MS.length });

    function reportFirst(err) {
        if (firstReported) { return; }
        firstReported = true;
        if (cb) { cb(err); }
    }

    function doBurst() {
        if (burstIndex >= SEND_BURST_DELAYS_MS.length) { return; }
        var remaining = PACKETS_PER_BURST;
        var burstOk = false;
        var burstErr = null;
        function one() {
            sendWOL(cfg, function (err) {
                if (err) { burstErr = err; } else { burstOk = true; }
                remaining--;
                if (remaining > 0) { setTimeout(one, PACKET_GAP_MS); return; }
                // Per-burst trace: essential for re-checking deep-suspend packet
                // loss (which burst landed, which failed and why).
                LOG(burstOk ? 'info' : 'warn', 'wol burst done', {
                    burst: burstIndex,
                    atMs: SEND_BURST_DELAYS_MS[burstIndex],
                    ok: burstOk,
                    error: burstErr ? String(burstErr.message || burstErr) : ''
                });
                // First burst decides the prompt callback result; later bursts
                // are fire-and-forget insurance and never re-invoke cb.
                if (burstIndex === 0) { reportFirst(burstOk ? null : burstErr); }
                burstIndex++;
                if (burstIndex < SEND_BURST_DELAYS_MS.length) {
                    var gap = SEND_BURST_DELAYS_MS[burstIndex] - SEND_BURST_DELAYS_MS[burstIndex - 1];
                    setTimeout(doBurst, Math.max(0, gap));
                }
            });
        }
        one();
    }
    doBurst();
}

function sendWOL(cfg, cb) {
    P('sendWOL start', { mac: (cfg && cfg.mac) || 'DEFAULT' });
    var packet;
    try {
        packet = buildMagicPacket(cfg.mac);
    } catch (e) {
        LOG('error', 'buildMagicPacket failed', { mac: cfg && cfg.mac, error: String(e && e.message || e) });
        cb(e);
        return;
    }

    var host = (cfg.ip || DEFAULT_CONFIG.ip).toString();
    var port = cfg.port || DEFAULT_CONFIG.port;
    var socket = dgram.createSocket('udp4');
    var done = false;

    function finish(err) {
        if (done) { return; }
        done = true;
        try { socket.close(); } catch (e) { }
        cb(err);
    }

    socket.on('error', function (err) {
        LOG('error', 'wol socket error', { host: host, port: port, error: String(err && err.message || err) });
    });
    socket.bind(function () {
        var broadcastOn = cfg.broadcast !== false;
        if (broadcastOn) {
            socket.setBroadcast(true);
        }
        P('sendWOL send', { host: host, port: port, broadcast: broadcastOn, len: packet.length });
        try {
            socket.send(packet, 0, packet.length, port, host, function (err) {
                if (err) {
                    LOG('error', 'wol send error', { host: host, port: port, error: String(err.message || err) });
                    finish(err);
                } else {
                    LOG('info', 'magic packet sent OK', { host: host, port: port });
                    finish(null);
                }
            });
        } catch (e) {
            LOG('error', 'wol send threw', { host: host, port: port, error: String(e && e.message || e) });
            finish(e);
        }
    });
}

// Recent send history (ring of 10) so a failure pattern is visible in
// getStatus/getLogs, not just the single most recent attempt.
var sendHistory = [];

function recordSend(ok, error, reason) {
    lastSend = { at: Date.now(), ok: ok, error: error || '', reason: reason || '' };
    sendHistory.push({ at: lastSend.at, ok: ok, error: error || '', reason: reason || '' });
    if (sendHistory.length > 10) { sendHistory.shift(); }
}

function sendMagicPacket(cfg, reason, cb) {
    if (!cfg) { cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); }
    sendWOLWhenNetworkReady(cfg, function (err) {
        recordSend(!err, err && err.message, reason);
        LOG(err ? 'error' : 'info', 'magic packet sent reason=' + reason + ' ok=' + !err, err ? { error: String(err.message || err) } : null);
        rememberEvent('发送魔术包 ' + (err ? '失败' : '成功'));
        if (cb) { cb(err); }
    });
}

function ackPowerPrepare(ackMethod, triggerMethod, timestamp) {
    lunaCall(TVPOWER_URI, ackMethod, {
        clientName: SERVICE_NAME,
        ack: true,
        timestamp: String(timestamp || Date.now())
    }, function (res) {
        LOG('info', 'ack ' + ackMethod + ' for ' + triggerMethod, { returnValue: res && res.returnValue, errorText: (res && res.errorText) || '' });
    }, 3000);
}

var lastTriggerAt = 0;

function triggerWake(reason, detail) {
    P('triggerWake', { reason: reason });
    if (!FEATURE.wake) { P('triggerWake skipped: feature off'); return; }
    var now = Date.now();
    if (now - lastTriggerAt < 30000) {
        LOG('info', 'power trigger ignored (duplicate)', { reason: reason, sinceLastMs: now - lastTriggerAt });
        return;
    }
    lastTriggerAt = now;
    power.eventCount++;
    power.lastEvent = { reason: reason, at: now, detail: detail || null };
    rememberEvent(reason + ' @ ' + nowIso());
    LOG('info', 'power trigger: ' + reason, { detail: detail || null });
    loadConfig(function (err, cfg) {
        P('triggerWake config loaded', { mac: cfg && cfg.mac, enableWake: cfg && cfg.enableWake });
        sendMagicPacket(cfg, reason, function () { });
    });
}

function registerPowerTrigger(trigger) {
    var state = power.triggers[trigger.method];
    if (state && state.subscribed) { return; }
    if (!state) {
        state = { subscribed: false, at: 0, events: 0, error: '', ack: trigger.ack, wake: trigger.wake };
        power.triggers[trigger.method] = state;
    }
    state.at = Date.now();
    var subscription;
    try {
        subscription = service.subscribe(TVPOWER_URI + '/' + trigger.method, {
            clientName: SERVICE_NAME,
            subscribe: true
        });
    } catch (e) {
        state.error = String(e && e.message || e);
        LOG('error', 'subscribe ' + trigger.method + ' failed', { error: state.error });
        return;
    }
    subscription.on('response', function (message) {
        var payload = (message && message.payload) || {};
        if (payload.subscribed === true && !state.subscribed) {
            state.subscribed = true;
            state.error = '';
            LOG('info', 'registered for ' + trigger.method);
            P('power trigger registered', { method: trigger.method });
            return;
        }
        state.events++;
        LOG('info', 'power event ' + trigger.method, payload);
        if (!trigger.wake) { return; }
        ackPowerPrepare(trigger.ack, trigger.method, payload.timestamp);
        rememberEvent('收到 ' + trigger.method);
        triggerWake(trigger.method === 'registerPrepareResume' ? 'resume' : 'powerOn', payload);
    });
    subscription.on('cancel', function () {
        state.subscribed = false;
        LOG('warn', 'subscription cancelled: ' + trigger.method);
        setTimeout(function () { P('power trigger resubscribe scheduled'); registerPowerTrigger(trigger); }, 5000);
    });
}

function registerPowerTriggers() {
    P('registerPowerTriggers', { count: POWER_TRIGGERS.length });
    for (var i = 0; i < POWER_TRIGGERS.length; i++) {
        registerPowerTrigger(POWER_TRIGGERS[i]);
    }
}

// tvpower 开机/恢复订阅由唤醒功能持有：
// 订阅断开后由 watchdog 每 60 秒自动补上。
var powerWatchdog = null;

function ensurePowerTriggers() {
    registerPowerTriggers();
    if (!powerWatchdog) {
        powerWatchdog = setInterval(function () {
            if (wakeStarted) { registerPowerTriggers(); }
        }, 60 * 1000);
        LOG('info', 'power watchdog started');
    }
}

function maybeStopPowerTriggers() {
    if (!wakeStarted && powerWatchdog) {
        clearInterval(powerWatchdog);
        powerWatchdog = null;
    }
}

function registerIncomingHooks() {
    var hooks = [
        { method: 'registerPreparePowerOn', ack: 'responsePreparePowerOn', wake: true },
        { method: 'preparePowerOn', ack: 'responsePreparePowerOn', wake: true },
        { method: 'registerPrepareResume', ack: 'responsePrepareResume', wake: true },
        { method: 'prepareResume', ack: 'responsePrepareResume', wake: true }
    ];
    hooks.forEach(function (hook) {
        service.register(hook.method, function (message) {
            var payload = (message && message.payload) || {};
            LOG('info', 'incoming ' + hook.method, payload);
            message.respond({ returnValue: true, received: hook.method });
            if (hook.wake) {
                ackPowerPrepare(hook.ack, hook.method, payload.timestamp);
                triggerWake(hook.method.indexOf('Resume') >= 0 ? 'resume' : 'powerOn', payload);
            }
        });
    });
}

var residentActivity = null;

function keepResident() {
    if (residentActivity) { P('keepResident skip: already exists'); return; }
    P('keepResident attempt start');
    try {
        residentActivity = service.activityManager.create('wol-resident', function (activity) {
            resident.ok = true;
            resident.at = Date.now();
            resident.error = '';
            resident.activityId = (activity && activity.activityId) || '';
            LOG('info', 'resident activity created', { activityId: resident.activityId });
            P('resident created', { activityId: resident.activityId });
        });
    } catch (e) {
        resident.ok = false;
        resident.error = String(e && e.message || e);
        LOG('error', 'resident activity failed', { error: resident.error });
    }
}

// Create one persist activity. Persist activities are rehydrated by the
// ActivityManager at boot and (re)started then; that boot-time dispatch is the
// only cold-boot trigger available to a dev app on this firmware. NOTE: on
// 43.22.38 AM never dispatches the callback at *creation* time for dev-created
// activities (verified with 10+ experiments, incl. whitelisted targets), so
// start:true here does not pop the app during normal service starts.
function createPersistActivity(suffix, callback) {
    lunaCall(ACTIVITY_URI, 'create', {
        activity: {
            name: SERVICE_NAME + '.' + suffix,
            description: 'Persistent watchdog to relaunch WOL service after cold boot',
            type: { persist: true, background: true },
            callback: callback
        },
        start: true,
        replace: true,
        subscribe: true
    }, function (res) {
        var p = res || {};
        P('persist callback ' + suffix, { returnValue: p.returnValue, subscribed: p.subscribed, errorText: p.errorText || '' });
        if (p.returnValue === false) {
            LOG('error', 'persist activity create failed', { suffix: suffix, errorText: p.errorText || '' });
        } else {
            LOG('info', 'persist activity created', { suffix: suffix });
            P('persist created ' + suffix, { activityId: p.activityId || '' });
        }
    }, 8000);
}

function ensurePersistActivity() {
    // Path 1: direct WOL callback. Works if boot-time dispatch uses AM's main
    // identity (unrestricted outbound). No app UI involved.
    createPersistActivity('persist', {
        method: 'luna://' + SERVICE_NAME + '/wake',
        params: { reason: 'boot' }
    });
    // Path 2: launch the app through the whitelisted applicationManager/launch
    // callback (present in activities.callbacks.compat.api.json). If boot-time
    // dispatch uses the restricted .client identity, only whitelisted targets
    // fire; launching the app lets it start the service and send the boot WOL,
    // then auto-close so the HDMI picture is not covered.
    createPersistActivity('persist.launch', {
        method: 'luna://com.webos.applicationManager/launch',
        params: { id: APP_ID, params: { bootWake: true } }
    });
}

// Cold-boot self-heal: if the service is starting within a few minutes of a
// kernel boot, the TV just cold-booted (quick-start snapshot was discarded) and
// no tvpower prepare/resume event will arrive for this boot. Send the boot WOL
// ourselves. getSystemUptime returns seconds since kernel boot. On a normal
// deploy (TV up for a long time) uptime is large, so this is a no-op; on a
// snapshot resume the service is already alive and never re-runs this path.
function checkBootWake() {
    lunaCall('luna://com.webos.service.systemservice', 'time/getSystemUptime', {}, function (res) {
        var up = res && res.uptime;
        var sec = typeof up === 'number' ? up : parseFloat(up);
        P('checkBootWake', { returnValue: res && res.returnValue, uptimeSec: isNaN(sec) ? null : sec });
        if (!isNaN(sec) && sec >= 0 && sec < 180) {
            LOG('info', 'fresh cold boot detected, sending boot WOL', { uptimeSec: sec });
            triggerWake('boot', { source: 'uptime', uptimeSec: sec });
        }
    }, 5000);
}

function startWakeFeature() {
    if (wakeStarted) { P('startWakeFeature skip: already started'); return; }
    P('startWakeFeature ENTER');
    wakeStarted = true;
    FEATURE.wake = true;
    keepResident();
    ensurePersistActivity();
    ensurePowerTriggers();
    checkBootWake();
    LOG('info', 'wake feature enabled');
    P('wake feature enabled');
}

function stopWakeFeature() {
    if (!wakeStarted) { return; }
    wakeStarted = false;
    FEATURE.wake = false;
    // Force re-subscription on next enable so a re-enabled switch starts fresh.
    for (var m in power.triggers) {
        if (Object.prototype.hasOwnProperty.call(power.triggers, m) && power.triggers[m]) {
            power.triggers[m].subscribed = false;
        }
    }
    maybeStopPowerTriggers();
    LOG('info', 'wake feature disabled');
    P('wake feature disabled');
}

// Read the feature switch from a config doc and start/stop accordingly.
function syncFeatures(cfg) {
    if (!cfg || cfg.enableWake !== false) { startWakeFeature(); } else { stopWakeFeature(); }
}
P('module entry: registering hooks + loading config');
LOG('info', 'service started', { pid: process.pid, node: process.version });
P('registerIncomingHooks done');
registerIncomingHooks();
loadConfig(function (err, cfg) {
    P('initial loadConfig done', { err: err && err.message, mac: cfg && cfg.mac, enableWake: cfg && cfg.enableWake });
    syncFeatures(cfg);
});

service.register('wake', function (message) {
    var p = message.payload || {};
    P('wake handler received', { reason: p.reason || 'boot', hasMac: !!p.mac });
    if (!FEATURE.wake) {
        LOG('warn', 'wake rejected: feature off', { reason: p.reason || 'boot' });
        message.respond({ returnValue: false, errorText: '魔术包唤醒功能已关闭', errorCode: -2 });
        return;
    }
    loadConfig(function (err, cfg) {
        if (p.mac) { cfg.mac = p.mac; }
        if (p.ip) { cfg.ip = p.ip; }
        if (p.port) { cfg.port = p.port; }

        function respond(sendErr) {
            if (sendErr) {
                message.respond({ returnValue: false, errorText: sendErr.message, errorCode: -1 });
            } else {
                message.respond({ returnValue: true, sent: true });
            }
        }

        sendMagicPacket(cfg, p.reason || 'boot', function (sendErr) {
            P('wake handler sendMagicPacket', { reason: p.reason || 'boot' });
            respond(sendErr);
        });
    });
});

service.register('getConfig', function (message) {
    loadConfig(function (err, cfg) {
        P('getConfig', { err: err && err.message, mac: (cfg && cfg.mac) || null, enableWake: (cfg && cfg.enableWake) });
        if (err) {
            message.respond({ returnValue: false, errorText: String(err.errorText || err) });
        } else {
            message.respond({ returnValue: true, config: cfg });
        }
    });
});

service.register('setConfig', function (message) {
    var p = message.payload || {};
    P('setConfig request', { mac: p.mac, enableWake: p.enableWake });
    try {
        if (!p.mac) {
            LOG('warn', 'setConfig rejected: mac is required');
            message.respond({ returnValue: false, errorText: 'mac is required' });
            return;
        }
        saveConfig(p, function (saveErr, saved) {
            if (saveErr) {
                message.respond({ returnValue: false, errorText: String(saveErr.errorText || saveErr) });
            } else {
                // Apply feature switches immediately so a change takes effect without a restart.
                syncFeatures(saved);
                message.respond({ returnValue: true, config: saved });
            }
        });
    } catch (e) {
        LOG('error', 'setConfig threw', { error: String(e && e.message || e) });
        message.respond({ returnValue: false, errorText: String(e && e.message || e) });
    }
});

service.register('getStatus', function (message) {
    message.respond({
        returnValue: true,
        lastSend: lastSend,
        sendHistory: sendHistory,
        startedAt: startedAt,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        resident: resident,
        power: power,
        features: { wake: FEATURE.wake }
    });
});

// Query the in-memory log ring over Luna — no SSH / ares-novacom needed.
// params: { limit?: number }  (default 50, capped at LOG_RING_MAX)
service.register('getLogs', function (message) {
    var p = message.payload || {};
    var limit = (typeof p.limit === 'number' && p.limit > 0) ? Math.min(p.limit, LOG_RING_MAX) : 50;
    message.respond({
        returnValue: true,
        count: logRing.length,
        logs: logRing.slice(-limit),
        probePath: _PROBE_ACTIVE || _PROBE_PATHS[0],
        probeCandidates: _PROBE_PATHS,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000)
    });
});

// App-side log forwarding: WebAppMgr does NOT capture web-app console.log into
// legacy-log (verified on firmware 43.22.38), so js/app.js forwards its events
// here. They are re-emitted through the service logger (syslog + ring + probe)
// with the "wakepc-app" keyword preserved for grep.
service.register('appLog', function (message) {
    var p = message.payload || {};
    var level = (p.level === 'error' || p.level === 'warn') ? p.level : 'info';
    var msg = 'wakepc-app ' + String(p.msg || '').slice(0, 500);
    LOG(level, msg, p.extra === undefined ? null : p.extra);
    message.respond({ returnValue: true });
});

service.register('scan', function (message) {
    LOG('info', 'scan start');
    var responded = false;
    var timer = setTimeout(function () {
        if (!responded) {
            responded = true;
            LOG('warn', 'scan timed out (45s)');
            message.respond({ returnValue: false, errorText: 'scan timed out' });
        }
    }, 45000);

    scanDevices(function (err, res) {
        if (responded) { return; }
        responded = true;
        clearTimeout(timer);
        if (err) {
            LOG('error', 'scan failed', { error: String(err.errorText || err) });
            message.respond({ returnValue: false, errorText: String(err.errorText || err) });
        } else {
            P('scan', { count: (res.devices && res.devices.length) || 0, localIp: res.localIp });
            message.respond({ returnValue: true, devices: res.devices, broadcast: res.broadcast });
        }
    });
});
