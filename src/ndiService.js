/**
 * NDI service (Electron main process).
 *
 * Two jobs:
 *  1. Bridge the renderer to the NDI utility process (discovery, NDI inputs).
 *  2. Publish one NDI output per enabled page by rendering that page in a
 *     hidden offscreen window and pushing its frames to the SDK.
 *
 * The renderer never touches the SDK directly; everything goes through IPC.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, utilityProcess } from 'electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FRAME_HEARTBEAT_MS = 1000;
const NDI_MIN_DIMENSION = 64;
const NDI_MAX_WIDTH = 7680;
const NDI_MAX_HEIGHT = 4320;

const clampEvenDimension = (value, min, max) => {
    const rounded = Number.isFinite(Number(value)) ? Math.round(Number(value)) : min;
    const clamped = Math.max(min, Math.min(max, rounded));
    if (clamped % 2 === 0) return clamped;
    return clamped < max ? clamped + 1 : clamped - 1;
};

export class NdiService {
    constructor({ ensureWebServer } = {}) {
        this.ensureWebServer = ensureWebServer || (async () => { throw new Error('Web server unavailable'); });
        this.worker = null;
        this.workerReady = false;
        this.pending = new Map();
        this.requestId = 0;
        this.subscribers = new Map(); // webContents.id -> { wc, sources: Set<string> }
        this.sourceSubscriberCounts = new Map(); // sourceName -> number
        this.outputsByWindow = new Map(); // windowId -> Map(pageId -> output)
        this.ownerByWindow = new Map(); // windowId -> webContents
        this.quitting = false;
    }

    // -----------------------------------------------------------------------
    // Worker lifecycle
    // -----------------------------------------------------------------------

    _ensureWorker() {
        if (this.worker) return this.worker;

        const worker = utilityProcess.fork(path.join(__dirname, 'ndiWorker.mjs'), [], {
            stdio: 'inherit',
            serviceName: 'Companion Dashboard NDI®',
        });
        this.worker = worker;

        worker.on('message', (message) => this._handleWorkerMessage(message));
        worker.once('exit', (code) => {
            console.warn('[NDI] utility process exited:', code);
            if (this.worker === worker) {
                this.worker = null;
                this.workerReady = false;
            }
            for (const request of this.pending.values()) {
                clearTimeout(request.timer);
                request.reject(new Error('NDI® process exited'));
            }
            this.pending.clear();
        });

        return worker;
    }

    _post(message) {
        if (this.quitting) return;
        try {
            this._ensureWorker().postMessage(message);
        } catch (error) {
            console.error('[NDI] Failed to post message to NDI process:', error);
        }
    }

    _request(message, timeoutMs = 8000) {
        const worker = this._ensureWorker();
        const id = ++this.requestId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('NDI® request timed out'));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            try {
                worker.postMessage({ ...message, id });
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(error);
            }
        });
    }

    _resolve(requestId, value) {
        const request = this.pending.get(requestId);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(requestId);
        request.resolve(value);
    }

    _reject(requestId, error) {
        const request = this.pending.get(requestId);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(requestId);
        request.reject(new Error(error || 'NDI® request failed'));
    }

    _handleWorkerMessage(message) {
        if (!message || typeof message !== 'object') return;

        if (message.id) {
            if (message.type === 'error') this._reject(message.id, message.error);
            else this._resolve(message.id, message.payload);
            return;
        }

        switch (message.type) {
            case 'frame':
                this._broadcastFrame(message.payload);
                break;

            case 'input-status':
                this._broadcast('ndi-input-status', message.payload);
                break;

            case 'output-status':
            case 'output-error': {
                const pageId = message.payload?.pageId;
                if (!pageId) break;
                const owner = this._findOutputOwner(pageId);
                if (owner && !owner.isDestroyed()) {
                    owner.send(message.type === 'output-status' ? 'ndi-output-status' : 'ndi-output-error', message.payload);
                }
                break;
            }

            default:
                break;
        }
    }

    async getStatus() {
        if (this.quitting) return { available: false, error: 'NDI® is shutting down' };
        try {
            if (!this.workerReady) {
                const result = await this._request({ type: 'list-sources', waitMs: 0 }, 10000);
                this.workerReady = true;
                return { available: true, sources: Array.isArray(result) ? result : [] };
            }
            return { available: true };
        } catch (error) {
            return { available: false, error: error instanceof Error ? error.message : String(error) };
        }
    }

    async listSources(waitMs = 1500) {
        return this._request({ type: 'list-sources', waitMs }, waitMs + 8000);
    }

    // -----------------------------------------------------------------------
    // NDI inputs
    // -----------------------------------------------------------------------

    subscribe(event, sourceName) {
        if (!sourceName) return;
        const wc = event.sender;
        let entry = this.subscribers.get(wc.id);
        if (!entry) {
            entry = { wc, sources: new Set() };
            this.subscribers.set(wc.id, entry);
            wc.once('destroyed', () => this._removeSubscriber(wc.id));
        }
        if (entry.sources.has(sourceName)) return;
        entry.sources.add(sourceName);

        const count = this.sourceSubscriberCounts.get(sourceName) || 0;
        this.sourceSubscriberCounts.set(sourceName, count + 1);
        if (count === 0) this._post({ type: 'subscribe', sourceName });
    }

    unsubscribe(event, sourceName) {
        this._releaseSource(event.sender.id, sourceName);
    }

    _releaseSource(wcId, sourceName) {
        const entry = this.subscribers.get(wcId);
        if (entry) {
            if (!entry.sources.delete(sourceName)) return;
            if (entry.sources.size === 0) this.subscribers.delete(wcId);
        }

        const count = this.sourceSubscriberCounts.get(sourceName) || 0;
        if (count <= 1) {
            this.sourceSubscriberCounts.delete(sourceName);
            this._post({ type: 'unsubscribe', sourceName });
        } else {
            this.sourceSubscriberCounts.set(sourceName, count - 1);
        }
    }

    _removeSubscriber(wcId) {
        const entry = this.subscribers.get(wcId);
        if (!entry) return;
        for (const sourceName of [...entry.sources]) {
            this._releaseSource(wcId, sourceName);
        }
        this.subscribers.delete(wcId);
    }

    _broadcastFrame(payload) {
        if (!payload) return;
        for (const entry of this.subscribers.values()) {
            if (entry.wc.isDestroyed()) continue;
            if (!entry.sources.has(payload.sourceName)) continue;
            entry.wc.send('ndi-frame', payload);
        }
    }

    _broadcast(channel, payload) {
        for (const win of BrowserWindow.getAllWindows()) {
            if (win.isDestroyed()) continue;
            win.webContents.send(channel, payload);
        }
    }

    // -----------------------------------------------------------------------
    // NDI outputs
    // -----------------------------------------------------------------------

    async syncOutputs(event, outputs) {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);
        if (!senderWindow || !senderWindow.windowId) {
            throw new Error('Could not identify the window for NDI® output');
        }
        const windowId = senderWindow.windowId;
        this.ownerByWindow.set(windowId, event.sender);

        let current = this.outputsByWindow.get(windowId);
        if (!current) {
            current = new Map();
            this.outputsByWindow.set(windowId, current);
        }

        const wanted = new Map();
        for (const output of Array.isArray(outputs) ? outputs : []) {
            if (!output || !output.pageId) continue;
            wanted.set(output.pageId, output);
        }

        // Stop outputs that were removed or disabled.
        for (const [pageId, output] of [...current.entries()]) {
            if (!wanted.has(pageId)) {
                this._stopOutput(windowId, pageId);
            }
        }

        // Start or update the rest.
        for (const config of wanted.values()) {
            const existing = current.get(config.pageId);
            if (!existing) {
                await this._startOutput(windowId, event.sender, config);
            } else {
                existing.owner = event.sender;
                this._updateOutput(windowId, existing, config);
            }
        }

        return { success: true };
    }

    async _startOutput(windowId, owner, config) {
        const entry = {
            windowId,
            pageId: config.pageId,
            name: config.name,
            width: clampEvenDimension(config.width || 1920, NDI_MIN_DIMENSION, NDI_MAX_WIDTH),
            height: clampEvenDimension(config.height || 1080, NDI_MIN_DIMENSION, NDI_MAX_HEIGHT),
            fps: Math.max(1, Math.round(config.fps || 30)),
            owner,
            win: null,
            heartbeat: null,
            lastPaintAt: 0,
            stopped: false,
            started: false,
        };

        let outputs = this.outputsByWindow.get(windowId);
        if (!outputs) {
            outputs = new Map();
            this.outputsByWindow.set(windowId, outputs);
        }
        outputs.set(entry.pageId, entry);

        const status = (payload) => {
            if (!entry.stopped && !owner.isDestroyed()) {
                owner.send('ndi-output-status', { pageId: entry.pageId, name: entry.name, ...payload });
            }
        };

        try {
            status({ state: 'starting' });
            const { port } = await this.ensureWebServer(windowId);
            if (entry.stopped) return;
            if (!port) throw new Error('The local web server is not running');

            this._post({
                type: 'send-start',
                pageId: entry.pageId,
                name: entry.name,
                width: entry.width,
                height: entry.height,
                fps: entry.fps,
            });

            const win = new BrowserWindow({
                show: false,
                width: entry.width,
                height: entry.height,
                useContentSize: true,
                frame: false,
                skipTaskbar: true,
                backgroundColor: '#000000',
                webPreferences: {
                    offscreen: true,
                    backgroundThrottling: false,
                    contextIsolation: true,
                    nodeIntegration: false,
                },
            });
            entry.win = win;

            win.webContents.setFrameRate(entry.fps);
            win.webContents.setAudioMuted(true);
            win.webContents.on('paint', (_event, _dirty, image) => this._handlePaint(entry, image));
            win.webContents.on('did-fail-load', (_event, code, description) => {
                status({ state: 'error', error: `Page failed to load (${code} ${description})` });
            });
            win.webContents.on('render-process-gone', (_event, details) => {
                status({ state: 'error', error: `Renderer stopped (${details.reason})` });
            });
            win.on('closed', () => {
                if (entry.stopped) return;
                this._stopOutput(windowId, entry.pageId);
            });

            entry.heartbeat = setInterval(() => {
                if (!entry.started || entry.stopped) return;
                if (Date.now() - entry.lastPaintAt < FRAME_HEARTBEAT_MS) return;
                this._post({ type: 'send-resend', pageId: entry.pageId });
            }, FRAME_HEARTBEAT_MS);

            const url = `http://127.0.0.1:${port}/?pageId=${encodeURIComponent(entry.pageId)}&ndi=1`;
            await win.loadURL(url);
            if (entry.stopped) return;

            entry.started = true;
            status({ state: 'running', port });
        } catch (error) {
            status({ state: 'error', error: error instanceof Error ? error.message : String(error) });
            this._stopOutput(windowId, entry.pageId);
        }
    }

    _updateOutput(windowId, entry, config) {
        const nextName = config.name;
        const nextWidth = clampEvenDimension(config.width || entry.width, NDI_MIN_DIMENSION, NDI_MAX_WIDTH);
        const nextHeight = clampEvenDimension(config.height || entry.height, NDI_MIN_DIMENSION, NDI_MAX_HEIGHT);
        const nextFps = Math.max(1, Math.round(config.fps || entry.fps));

        const sizeChanged = nextWidth !== entry.width || nextHeight !== entry.height;
        const rateChanged = nextFps !== entry.fps;
        const nameChanged = !!nextName && nextName !== entry.name;

        entry.width = nextWidth;
        entry.height = nextHeight;
        entry.fps = nextFps;
        if (nextName) entry.name = nextName;

        if (sizeChanged && entry.win && !entry.win.isDestroyed()) {
            entry.win.setContentSize(entry.width, entry.height);
        }
        if (rateChanged && entry.win && !entry.win.isDestroyed()) {
            entry.win.webContents.setFrameRate(entry.fps);
        }
        if (nameChanged) {
            // The source name is bound when the sender is created.
            this._post({ type: 'send-stop', pageId: entry.pageId });
            this._post({
                type: 'send-start',
                pageId: entry.pageId,
                name: entry.name,
                width: entry.width,
                height: entry.height,
                fps: entry.fps,
            });
        }
    }

    _handlePaint(entry, image) {
        if (entry.stopped || !image) return;

        const now = Date.now();
        const minInterval = 1000 / entry.fps;
        if (now - entry.lastPaintAt < minInterval - 4) return;
        entry.lastPaintAt = now;

        try {
            let frame = image;
            const size = frame.getSize();
            if (size.width !== entry.width || size.height !== entry.height) {
                frame = frame.resize({ width: entry.width, height: entry.height, quality: 'best' });
            }
            const pixels = frame.toBitmap();
            if (!pixels || pixels.byteLength < entry.width * entry.height * 4) return;

            const copy = new Uint8Array(pixels.byteLength);
            copy.set(pixels);

            this._post({
                type: 'send-frame',
                pageId: entry.pageId,
                width: entry.width,
                height: entry.height,
                fps: entry.fps,
                data: copy.buffer,
            });
        } catch (error) {
            console.error('[NDI] Failed to forward output frame:', error);
        }
    }

    _stopOutput(windowId, pageId) {
        const outputs = this.outputsByWindow.get(windowId);
        const entry = outputs?.get(pageId);
        if (!entry) return;
        entry.stopped = true;
        outputs.delete(pageId);
        if (outputs.size === 0) this.outputsByWindow.delete(windowId);

        if (entry.heartbeat) clearInterval(entry.heartbeat);
        this._post({ type: 'send-stop', pageId: entry.pageId });

        const win = entry.win;
        entry.win = null;
        if (win && !win.isDestroyed()) {
            win.destroy();
        }
    }

    _findOutputOwner(pageId) {
        for (const outputs of this.outputsByWindow.values()) {
            const entry = outputs.get(pageId);
            if (entry) return entry.owner;
        }
        return null;
    }

    disposeWindow(windowId) {
        const outputs = this.outputsByWindow.get(windowId);
        if (outputs) {
            for (const pageId of [...outputs.keys()]) {
                this._stopOutput(windowId, pageId);
            }
        }
        this.outputsByWindow.delete(windowId);
        this.ownerByWindow.delete(windowId);
    }

    // -----------------------------------------------------------------------
    // IPC
    // -----------------------------------------------------------------------

    registerIpc(ipcMain) {
        ipcMain.handle('ndi-status', async () => this.getStatus());
        ipcMain.handle('ndi-list-sources', async (_event, waitMs) => {
            try {
                return await this.listSources(typeof waitMs === 'number' ? waitMs : 1500);
            } catch (error) {
                console.warn('[NDI] Source discovery failed:', error);
                return [];
            }
        });
        ipcMain.handle('ndi-subscribe', (event, sourceName) => {
            this.subscribe(event, sourceName);
            return { success: true };
        });
        ipcMain.handle('ndi-unsubscribe', (event, sourceName) => {
            this.unsubscribe(event, sourceName);
            return { success: true };
        });
        ipcMain.handle('ndi-sync-outputs', async (event, outputs) => {
            try {
                return await this.syncOutputs(event, outputs);
            } catch (error) {
                console.error('[NDI] Failed to sync outputs:', error);
                return { success: false, error: error instanceof Error ? error.message : String(error) };
            }
        });
    }

    destroy() {
        this.quitting = true;
        for (const windowId of [...this.outputsByWindow.keys()]) {
            this.disposeWindow(windowId);
        }
        this.subscribers.clear();
        this.sourceSubscriberCounts.clear();

        const worker = this.worker;
        this.worker = null;
        this.workerReady = false;
        if (worker) {
            try {
                worker.postMessage({ type: 'shutdown' });
                setTimeout(() => {
                    try { worker.kill(); } catch { /* already gone */ }
                }, 1500).unref?.();
            } catch {
                try { worker.kill(); } catch { /* already gone */ }
            }
        }
    }
}

export default NdiService;
