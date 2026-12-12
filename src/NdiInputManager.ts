/**
 * NDI input manager (Electron host renderer only).
 *
 * Turns NDI frames into a `MediaStream` so NDI sources behave exactly like
 * cameras: one hidden canvas per source, fed by the NDI utility process, and
 * captured with `canvas.captureStream(0)` + `requestFrame()`.
 *
 * Sources are reference counted. `VideoRelayManager` owns the reference for
 * live boxes / canvas video; the settings preview and ROI modal own their own.
 */

import {
    getNdiApi,
    isNdiDeviceId,
    ndiSourceName,
    type NdiFramePayload,
    type NdiInputState,
    type NdiInputStatusPayload,
} from './ndi';

interface SourceEntry {
    name: string;
    refCount: number;
    canvas: HTMLCanvasElement;
    gl: WebGL2RenderingContext | null;
    ctx: CanvasRenderingContext2D | null;
    program: WebGLProgram | null;
    texture: WebGLTexture | null;
    stream: MediaStream;
    track: MediaStreamTrack | null;
    width: number;
    height: number;
    state: NdiInputState;
    detail?: string;
    frames: number;
}

type StatusListener = (status: NdiInputStatusPayload) => void;

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
out vec2 v_uv;
void main() {
    v_uv = vec2(a_position.x * 0.5 + 0.5, 0.5 - a_position.y * 0.5);
    gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform sampler2D u_texture;
in vec2 v_uv;
out vec4 outColor;
void main() {
    vec4 pixel = texture(u_texture, v_uv);
    outColor = vec4(pixel.rgb, 1.0);
}`;

class NdiInputManager {
    private sources = new Map<string, SourceEntry>();
    private statusListeners = new Set<StatusListener>();
    private frameUnsubscribe: (() => void) | null = null;
    private statusUnsubscribe: (() => void) | null = null;

    /** Acquire a shared stream for an NDI source. Returns null when unavailable. */
    acquire(deviceId: string): MediaStream | null {
        if (!isNdiDeviceId(deviceId)) return null;
        const api = getNdiApi();
        if (!api) return null;

        const name = ndiSourceName(deviceId);
        let entry = this.sources.get(name);
        if (!entry) {
            const created = this.createEntry(name);
            if (!created) {
                this.emitStatus({ sourceName: name, state: 'error', detail: 'Media capture is unavailable' });
                return null;
            }
            entry = created;
            this.sources.set(name, entry);
            this.ensureSubscriptions();
            void api.subscribe(name).catch((error: unknown) => {
                console.error('[NDI] Failed to subscribe to source:', name, error);
            });
        }

        entry.refCount += 1;
        return entry.stream;
    }

    /** Release a previously acquired stream. */
    release(deviceId: string): void {
        if (!isNdiDeviceId(deviceId)) return;
        const name = ndiSourceName(deviceId);
        const entry = this.sources.get(name);
        if (!entry) return;

        entry.refCount -= 1;
        if (entry.refCount > 0) return;

        this.sources.delete(name);
        getNdiApi()?.unsubscribe(name).catch(() => { /* ignore */ });
        this.destroyEntry(entry);

        if (this.sources.size === 0) {
            this.frameUnsubscribe?.();
            this.frameUnsubscribe = null;
            this.statusUnsubscribe?.();
            this.statusUnsubscribe = null;
        }
    }

    getStatus(name: string): { state: NdiInputState; detail?: string } {
        const entry = this.sources.get(ndiSourceName(name));
        if (!entry) return { state: 'idle' };
        return { state: entry.state, detail: entry.detail };
    }

    subscribeStatus(listener: StatusListener): () => void {
        this.statusListeners.add(listener);
        return () => { this.statusListeners.delete(listener); };
    }

    private emitStatus(status: NdiInputStatusPayload) {
        for (const listener of this.statusListeners) {
            try { listener(status); } catch { /* ignore */ }
        }
    }

    private ensureSubscriptions() {
        const api = getNdiApi();
        if (!api) return;

        if (!this.frameUnsubscribe) {
            this.frameUnsubscribe = api.onFrame((frame) => this.handleFrame(frame));
        }
        if (!this.statusUnsubscribe) {
            this.statusUnsubscribe = api.onInputStatus((status) => this.handleStatus(status));
        }
    }

    private createEntry(name: string): SourceEntry | null {
        try {
            let canvas = document.createElement('canvas');
            canvas.width = 16;
            canvas.height = 16;

            let gl = canvas.getContext('webgl2', {
                alpha: false,
                antialias: false,
                depth: false,
                stencil: false,
                premultipliedAlpha: false,
                preserveDrawingBuffer: true,
            }) as WebGL2RenderingContext | null;

            let program: WebGLProgram | null = null;
            let texture: WebGLTexture | null = null;

            if (gl) {
                const setup = this.setupWebGL(gl);
                program = setup.program;
                texture = setup.texture;
            }

            // A canvas can only ever expose one context type, so fall back to a
            // fresh canvas when WebGL2 or the shader setup is unavailable.
            if (!gl || !program || !texture) {
                gl = null;
                program = null;
                texture = null;
                canvas = document.createElement('canvas');
                canvas.width = 16;
                canvas.height = 16;
            }

            const ctx = gl ? null : canvas.getContext('2d');
            if (!gl && !ctx) return null;

            let stream: MediaStream;
            try {
                stream = canvas.captureStream(0);
            } catch {
                stream = canvas.captureStream(30);
            }
            const track = stream.getVideoTracks()[0] ?? null;

            return {
                name,
                refCount: 0,
                canvas,
                gl,
                ctx,
                program,
                texture,
                stream,
                track,
                width: 16,
                height: 16,
                state: 'connecting',
                frames: 0,
            };
        } catch (error) {
            console.error('[NDI] Failed to create the input canvas:', error);
            return null;
        }
    }

    private setupWebGL(gl: WebGL2RenderingContext): { program: WebGLProgram | null; texture: WebGLTexture | null } {
        const compile = (type: number, source: string) => {
            const shader = gl.createShader(type);
            if (!shader) return null;
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                console.error('[NDI] Shader compile failed:', gl.getShaderInfoLog(shader));
                gl.deleteShader(shader);
                return null;
            }
            return shader;
        };

        const vertex = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
        const fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
        if (!vertex || !fragment) {
            if (vertex) gl.deleteShader(vertex);
            if (fragment) gl.deleteShader(fragment);
            return { program: null, texture: null };
        }

        const program = gl.createProgram();
        if (!program) return { program: null, texture: null };

        gl.attachShader(program, vertex);
        gl.attachShader(program, fragment);
        gl.linkProgram(program);
        gl.deleteShader(vertex);
        gl.deleteShader(fragment);

        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            console.error('[NDI] Shader link failed:', gl.getProgramInfoLog(program));
            gl.deleteProgram(program);
            return { program: null, texture: null };
        }

        gl.useProgram(program);

        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
            -1, -1, 1, -1, -1, 1, 1, 1,
        ]), gl.STATIC_DRAW);

        const position = gl.getAttribLocation(program, 'a_position');
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        gl.uniform1i(gl.getUniformLocation(program, 'u_texture'), 0);

        return { program, texture };
    }

    private handleStatus(status: NdiInputStatusPayload) {
        if (!status?.sourceName) return;
        const entry = this.sources.get(status.sourceName);
        if (entry) {
            entry.state = status.state;
            entry.detail = status.detail;
        }
        this.emitStatus(status);
    }

    private handleFrame(frame: NdiFramePayload) {
        if (!frame?.sourceName || !frame.data || frame.width <= 0 || frame.height <= 0) return;
        const entry = this.sources.get(frame.sourceName);
        if (!entry) return;

        try {
            this.resizeEntry(entry, frame.width, frame.height);
            const pixels = new Uint8Array(frame.data);

            if (entry.gl && entry.program && entry.texture) {
                this.drawWebGL(entry, pixels, frame.stride);
            } else if (entry.ctx) {
                this.draw2D(entry, pixels, frame.stride);
            }

            entry.frames += 1;
            if (entry.state !== 'receiving') {
                entry.state = 'receiving';
                entry.detail = undefined;
                this.emitStatus({ sourceName: entry.name, state: 'receiving' });
            }

            (entry.track as MediaStreamTrack & { requestFrame?: () => void } | null)?.requestFrame?.();
        } catch (error) {
            console.error('[NDI] Failed to render input frame:', error);
        }
    }

    private resizeEntry(entry: SourceEntry, width: number, height: number) {
        if (entry.width === width && entry.height === height) return;
        entry.width = width;
        entry.height = height;
        entry.canvas.width = width;
        entry.canvas.height = height;
        if (entry.gl) {
            entry.gl.viewport(0, 0, width, height);
        }
    }

    private drawWebGL(entry: SourceEntry, pixels: Uint8Array, stride: number) {
        const gl = entry.gl!;
        gl.useProgram(entry.program);
        gl.bindTexture(gl.TEXTURE_2D, entry.texture);

        const rowLength = Math.floor(stride / 4);
        if (rowLength === entry.width) {
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        } else {
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLength);
        }

        gl.texImage2D(
            gl.TEXTURE_2D,
            0,
            gl.RGBA,
            entry.width,
            entry.height,
            0,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            pixels,
        );
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.viewport(0, 0, entry.width, entry.height);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    private draw2D(entry: SourceEntry, pixels: Uint8Array, stride: number) {
        const ctx = entry.ctx!;
        const tight = stride === entry.width * 4;
        let data: Uint8ClampedArray;

        if (tight) {
            data = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, entry.width * entry.height * 4);
        } else {
            data = new Uint8ClampedArray(entry.width * entry.height * 4);
            for (let row = 0; row < entry.height; row += 1) {
                const srcStart = row * stride;
                const dstStart = row * entry.width * 4;
                data.set(pixels.subarray(srcStart, srcStart + entry.width * 4), dstStart);
            }
        }

        const imageData = new ImageData(data, entry.width, entry.height);
        // RGBX frames leave the alpha byte undefined; make the fallback opaque.
        if (data[3] === 0) {
            for (let i = 3; i < data.length; i += 4) data[i] = 255;
        }
        ctx.putImageData(imageData, 0, 0);
    }

    private destroyEntry(entry: SourceEntry) {
        try { entry.track?.stop(); } catch { /* ignore */ }
        entry.stream.getTracks().forEach(track => {
            try { track.stop(); } catch { /* ignore */ }
        });
        if (entry.gl) {
            if (entry.texture) entry.gl.deleteTexture(entry.texture);
            if (entry.program) entry.gl.deleteProgram(entry.program);
        }
        entry.canvas.width = 0;
        entry.canvas.height = 0;
    }
}

export const ndiInputManager = new NdiInputManager();
