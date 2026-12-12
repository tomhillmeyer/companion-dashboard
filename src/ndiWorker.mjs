/**
 * NDI utility process.
 *
 * Owns every call into the NDI SDK (via grandi) so network decoding and frame
 * conversion never block the Electron main process. The main process talks to
 * this worker over `parentPort` messages; video frames arrive as structured-
 * cloned ArrayBuffers.
 *
 * Inbound messages:
 *   { id, type: 'list-sources', waitMs? }
 *   { type: 'subscribe', sourceName }
 *   { type: 'unsubscribe', sourceName }
 *   { type: 'send-start', pageId, name, width, height, fps }
 *   { type: 'send-frame', pageId, width, height, fps, data }
 *   { type: 'send-resend', pageId }
 *   { type: 'send-stop', pageId }
 *   { type: 'shutdown' }
 *
 * Outbound messages:
 *   { id, type: 'result', payload } | { id, type: 'error', error }
 *   { type: 'frame', payload: { sourceName, width, height, stride, data } }
 *   { type: 'input-status', payload: { sourceName, state, detail } }
 *   { type: 'output-status', payload: { pageId, name, connections, onProgram, onPreview } }
 *   { type: 'output-error', payload: { pageId, error } }
 */

const parentPort = process.parentPort;
const send = (message) => {
    if (!parentPort) return;
    parentPort.postMessage(message);
};

let grandiPromise = null;
let shuttingDown = false;

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function loadGrandi() {
    if (!grandiPromise) {
        grandiPromise = import('grandi').then(({ default: grandi }) => {
            if (!grandi.initialize()) {
                throw new Error('NDI® is not supported on this CPU');
            }
            return grandi;
        }).catch((error) => {
            grandiPromise = null;
            throw error;
        });
    }
    return grandiPromise;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

async function listSources(waitMs = 1500) {
    const grandi = await loadGrandi();
    const finder = await grandi.find({ showLocalSources: true });
    try {
        if (waitMs > 0) await finder.wait(waitMs);
        return finder.sources().map(source => ({
            name: source.name,
            url: source.url ? `${source.url}` : '',
        }));
    } finally {
        try { finder.destroy(); } catch { /* already gone */ }
    }
}

// ---------------------------------------------------------------------------
// Receivers (NDI -> app)
// ---------------------------------------------------------------------------

const receivers = new Map(); // sourceName -> { cancelled, receiver, state }

function postInputStatus(sourceName, state, detail) {
    send({ type: 'input-status', payload: { sourceName, state, detail } });
}

async function runReceiver(sourceName, entry) {
    const grandi = await loadGrandi();
    let lastState = '';
    let misses = 0;

    const setState = (state, detail) => {
        if (lastState === state) return;
        lastState = state;
        postInputStatus(sourceName, state, detail);
    };

    setState('connecting');

    while (!entry.cancelled && !shuttingDown) {
        let source = null;
        try {
            const sources = await listSources(1500);
            source = sources.find(candidate => candidate.name === sourceName) || null;
        } catch (error) {
            setState('error', error instanceof Error ? error.message : String(error));
            await delay(3000);
            continue;
        }

        if (!source) {
            setState('offline', 'Source not found on the network');
            await delay(3000);
            continue;
        }

        let receiver = null;
        try {
            const sourceRef = { name: source.name, ...(source.url ? { url: source.url } : {}) };
            receiver = await grandi.receive({
                source: sourceRef,
                colorFormat: grandi.ColorFormat.RGBX_RGBA,
                bandwidth: grandi.Bandwidth.Highest,
                allowVideoFields: false,
                name: 'Companion Dashboard',
            });
        } catch (error) {
            setState('error', error instanceof Error ? error.message : String(error));
            await delay(3000);
            continue;
        }

        entry.receiver = receiver;
        if (entry.cancelled || shuttingDown) break;

        setState('receiving');
        misses = 0;

        while (!entry.cancelled && !shuttingDown) {
            let frame;
            try {
                frame = await receiver.video(1000);
            } catch {
                // Timeout: no frame in the last second. Confirm the source is
                // still connected before declaring it offline.
                misses += 1;
                let connections = 0;
                try { connections = receiver.connections(); } catch { /* ignore */ }
                if (connections === 0 || misses >= 3) {
                    setState('offline', 'Waiting for video');
                }
                if (misses >= 3) break;
                continue;
            }

            if (entry.cancelled || shuttingDown) break;
            if (!frame || !frame.data || frame.xres <= 0 || frame.yres <= 0) continue;
            if (misses > 0) { misses = 0; setState('receiving'); }

            // The SDK reuses its frame buffer on the next capture, so copy the
            // pixels before handing them to the main process.
            const copy = new Uint8Array(frame.data.byteLength);
            copy.set(frame.data);

            send({
                type: 'frame',
                payload: {
                    sourceName,
                    width: frame.xres,
                    height: frame.yres,
                    stride: frame.lineStrideBytes || frame.xres * 4,
                    data: copy.buffer,
                },
            });
        }

        try { receiver.destroy(); } catch { /* already destroyed */ }
        if (entry.receiver === receiver) entry.receiver = null;
        if (entry.cancelled || shuttingDown) break;
        // Receiver bailed out (source left) — rediscover and reconnect.
        await delay(1000);
    }
}

function subscribe(sourceName) {
    if (!sourceName || receivers.has(sourceName)) return;
    const entry = { cancelled: false, receiver: null };
    receivers.set(sourceName, entry);
    runReceiver(sourceName, entry).catch((error) => {
        postInputStatus(sourceName, 'error', error instanceof Error ? error.message : String(error));
    }).finally(() => {
        if (receivers.get(sourceName) === entry) receivers.delete(sourceName);
    });
}

function unsubscribe(sourceName) {
    const entry = receivers.get(sourceName);
    if (!entry) return;
    entry.cancelled = true;
    receivers.delete(sourceName);
    if (entry.receiver) {
        try { entry.receiver.destroy(); } catch { /* already destroyed */ }
        entry.receiver = null;
    }
    postInputStatus(sourceName, 'idle');
}

// ---------------------------------------------------------------------------
// Senders (app -> NDI)
// ---------------------------------------------------------------------------

const senders = new Map(); // pageId -> { name, width, height, fps, sender, buffer, busy, lastBuffer, statusTimer }

function postOutputError(pageId, error) {
    send({ type: 'output-error', payload: { pageId, error: error instanceof Error ? error.message : String(error) } });
}

function postOutputStatus(entry) {
    if (!entry.sender) return;
    try {
        const tally = entry.sender.tally();
        send({
            type: 'output-status',
            payload: {
                pageId: entry.pageId,
                name: entry.sender.name,
                state: 'running',
                connections: entry.sender.connections(),
                onProgram: !!tally.onProgram,
                onPreview: !!tally.onPreview,
            },
        });
    } catch (error) {
        postOutputError(entry.pageId, error);
    }
}

async function startOutput({ pageId, name, width, height, fps }) {
    if (!pageId || !name) return;
    const existing = senders.get(pageId);
    if (existing && existing.name === name) {
        return;
    }
    if (existing) stopOutput(pageId);

    try {
        const grandi = await loadGrandi();
        if (shuttingDown) return;
        const sender = await grandi.send({ name, clockVideo: true, clockAudio: false });
        const entry = {
            pageId,
            name,
            width: Math.max(1, Math.round(width || 1920)),
            height: Math.max(1, Math.round(height || 1080)),
            fps: Math.max(1, Math.round(fps || 30)),
            sender,
            grandi,
            busy: false,
            lastBuffer: null,
            statusTimer: null,
        };
        senders.set(pageId, entry);
        entry.statusTimer = setInterval(() => postOutputStatus(entry), 2000);
        postOutputStatus(entry);
    } catch (error) {
        postOutputError(pageId, error);
    }
}

function sendFrame(pageId, data, width, height, fps) {
    const entry = senders.get(pageId);
    if (!entry || !entry.sender) return;
    if (width && height) {
        entry.width = width;
        entry.height = height;
    }
    if (fps) entry.fps = fps;
    const stride = entry.width * 4;
    if (!data || data.byteLength < stride * entry.height) return;
    entry.lastBuffer = data;
    submitFrame(entry, data);
}

function resendFrame(pageId) {
    const entry = senders.get(pageId);
    if (!entry || !entry.lastBuffer) return;
    submitFrame(entry, entry.lastBuffer);
}

function submitFrame(entry, data) {
    if (!entry.sender || entry.busy) return;
    entry.busy = true;
    // Buffer.from(ArrayBuffer) is a zero-copy view; the frame is only released
    // once sender.video() resolves.
    const buffer = Buffer.from(data);
    const grandi = entry.grandi;
    const frameRateN = Math.max(1, Math.round(entry.fps)) * 1000;
    entry.sender.video({
        xres: entry.width,
        yres: entry.height,
        frameRateN,
        frameRateD: 1000,
        pictureAspectRatio: entry.width / entry.height,
        fourCC: grandi.FourCC.BGRA,
        frameFormatType: grandi.FrameType.Progressive,
        lineStrideBytes: entry.width * 4,
        data: buffer,
        timecode: grandi.TIMECODE_SYNTHESIZE,
    }).catch(error => postOutputError(entry.pageId, error)).finally(() => {
        entry.busy = false;
    });
}

function stopOutput(pageId) {
    const entry = senders.get(pageId);
    if (!entry) return;
    senders.delete(pageId);
    if (entry.statusTimer) clearInterval(entry.statusTimer);
    if (entry.sender) {
        try { entry.sender.destroy(); } catch { /* already destroyed */ }
    }
    send({ type: 'output-status', payload: { pageId, name: entry.name, connections: 0, stopped: true } });
}

// ---------------------------------------------------------------------------
// Message loop
// ---------------------------------------------------------------------------

async function handleMessage(message) {
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
        case 'list-sources': {
            try {
                const sources = await listSources(message.waitMs ?? 1500);
                send({ id: message.id, type: 'result', payload: sources });
            } catch (error) {
                send({ id: message.id, type: 'error', error: error instanceof Error ? error.message : String(error) });
            }
            break;
        }
        case 'subscribe':
            subscribe(message.sourceName);
            break;
        case 'unsubscribe':
            unsubscribe(message.sourceName);
            break;
        case 'send-start':
            startOutput(message);
            break;
        case 'send-frame':
            sendFrame(message.pageId, message.data, message.width, message.height, message.fps);
            break;
        case 'send-resend':
            resendFrame(message.pageId);
            break;
        case 'send-stop':
            stopOutput(message.pageId);
            break;
        case 'shutdown':
            shutdown();
            break;
        default:
            break;
    }
}

if (parentPort) {
    parentPort.on('message', (event) => {
        void handleMessage(event?.data ?? event);
    });
}

function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const entry of receivers.values()) {
        entry.cancelled = true;
        if (entry.receiver) {
            try { entry.receiver.destroy(); } catch { /* ignore */ }
        }
    }
    receivers.clear();
    for (const pageId of [...senders.keys()]) stopOutput(pageId);
    import('grandi').then(({ default: grandi }) => {
        try { grandi.destroy(); } catch { /* ignore */ }
    }).catch(() => {}).finally(() => {
        setTimeout(() => process.exit(0), 50);
    });
}

process.on('uncaughtException', (error) => {
    console.error('[ndiWorker] uncaught exception:', error);
});
process.on('unhandledRejection', (error) => {
    console.error('[ndiWorker] unhandled rejection:', error);
});
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
