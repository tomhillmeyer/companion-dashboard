const { contextBridge, ipcRenderer } = require('electron');

// Extract window ID from command line arguments
const windowIdArg = process.argv.find(arg => arg.startsWith('--window-id='));
const windowId = windowIdArg ? windowIdArg.split('=')[1] : '1';

// Check for kiosk mode flag
const isKioskMode = process.argv.includes('--kiosk-mode');

contextBridge.exposeInMainWorld('electronAPI', {
    windowId: windowId,
    isKioskMode: isKioskMode,
    platform: process.platform, // 'darwin', 'win32', 'linux', etc.
    webServer: {
        start: (port, hostname) => ipcRenderer.invoke('web-server-start', port, hostname),
        stop: () => ipcRenderer.invoke('web-server-stop'),
        getStatus: (pages) => ipcRenderer.invoke('web-server-status', pages),
        updateState: (state) => ipcRenderer.invoke('web-server-update-state', state),
        updateVariables: (variableValues, variableHtmlValues) => ipcRenderer.invoke('web-server-update-variables', variableValues, variableHtmlValues),
        sendWebRTCSignal: (data) => ipcRenderer.invoke('web-server-send-webrtc-signal', data)
    },
    license: {
        save:               (key) => ipcRenderer.invoke('license-save', key),
        load:               ()    => ipcRenderer.invoke('license-load'),
        clear:              ()    => ipcRenderer.invoke('license-clear'),
        onLicenseActivated: (cb)  => ipcRenderer.on('license-activated-from-web', (_event, key) => cb(key)),
    },
    onSyncStateFromBrowser: (callback) => {
        ipcRenderer.on('sync-state-from-browser', (event, stateData) => callback(stateData));
    },
    onWebRTCSignaling: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('webrtc-signaling', handler);
        return handler;
    },
    offWebRTCSignaling: (handler) => {
        if (handler) ipcRenderer.removeListener('webrtc-signaling', handler);
    },
    onWebRTCClientDisconnected: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on('webrtc-client-disconnected', handler);
        return handler;
    },
    offWebRTCClientDisconnected: (handler) => {
        if (handler) ipcRenderer.removeListener('webrtc-client-disconnected', handler);
    },
    onRequestVideoDevices: (callback) => {
        const handler = () => callback();
        ipcRenderer.on('request-video-devices-from-browser', handler);
        return handler;
    },
    offRequestVideoDevices: (handler) => {
        if (handler) ipcRenderer.removeListener('request-video-devices-from-browser', handler);
    },
    onCompanionButtonPress: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('companion-button-press', handler);
        return handler;
    },
    offCompanionButtonPress: (handler) => {
        if (handler) ipcRenderer.removeListener('companion-button-press', handler);
    },
    ndi: {
        getStatus: () => ipcRenderer.invoke('ndi-status'),
        listSources: (waitMs) => ipcRenderer.invoke('ndi-list-sources', waitMs),
        subscribe: (sourceName) => ipcRenderer.invoke('ndi-subscribe', sourceName),
        unsubscribe: (sourceName) => ipcRenderer.invoke('ndi-unsubscribe', sourceName),
        syncOutputs: (outputs) => ipcRenderer.invoke('ndi-sync-outputs', outputs),
        onFrame: (callback) => {
            const handler = (_event, frame) => callback(frame);
            ipcRenderer.on('ndi-frame', handler);
            return () => ipcRenderer.removeListener('ndi-frame', handler);
        },
        onInputStatus: (callback) => {
            const handler = (_event, status) => callback(status);
            ipcRenderer.on('ndi-input-status', handler);
            return () => ipcRenderer.removeListener('ndi-input-status', handler);
        },
        onOutputStatus: (callback) => {
            const handler = (_event, status) => callback(status);
            ipcRenderer.on('ndi-output-status', handler);
            return () => ipcRenderer.removeListener('ndi-output-status', handler);
        },
        onOutputError: (callback) => {
            const handler = (_event, status) => callback(status);
            ipcRenderer.on('ndi-output-error', handler);
            return () => ipcRenderer.removeListener('ndi-output-error', handler);
        },
    },
    onMDNSStatusChanged: (callback) => {
        ipcRenderer.on('mdns-status-changed', () => callback());
    },
    openExternal: (url) => ipcRenderer.invoke('open-external', url),
    getSystemFonts: () => ipcRenderer.invoke('get-system-fonts')
});