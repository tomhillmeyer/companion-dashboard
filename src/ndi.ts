/**
 * NDI helpers, shared types and renderer hooks.
 *
 * NDI is an Electron-host capability. Web clients can *select* an NDI source
 * (they receive it over the existing WebRTC relay), but discovery and capture
 * always happen on the host.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { isElectron } from './platform';

export const NDI_DEVICE_PREFIX = 'ndi:';
export const NDI_LINK = 'https://ndi.video/';
export const NDI_ATTRIBUTION = 'NDI® is a registered trademark of Vizrt NDI AB';

export interface NdiSourceInfo {
    name: string;
    url?: string;
}

export interface NdiFramePayload {
    sourceName: string;
    width: number;
    height: number;
    stride: number;
    data: ArrayBuffer;
}

export type NdiInputState = 'idle' | 'connecting' | 'receiving' | 'offline' | 'error';

export interface NdiInputStatusPayload {
    sourceName: string;
    state: NdiInputState;
    detail?: string;
}

export interface NdiOutputConfig {
    pageId: string;
    name: string;
    width: number;
    height: number;
    fps: number;
}

export interface NdiOutputStatusPayload {
    pageId: string;
    name?: string;
    state?: 'starting' | 'running' | 'error' | string;
    connections?: number;
    onProgram?: boolean;
    onPreview?: boolean;
    error?: string;
    stopped?: boolean;
    port?: number;
}

interface NdiApi {
    getStatus: () => Promise<{ available: boolean; error?: string; sources?: NdiSourceInfo[] }>;
    listSources: (waitMs?: number) => Promise<NdiSourceInfo[]>;
    subscribe: (sourceName: string) => Promise<unknown>;
    unsubscribe: (sourceName: string) => Promise<unknown>;
    syncOutputs: (outputs: NdiOutputConfig[]) => Promise<{ success: boolean; error?: string }>;
    onFrame: (callback: (frame: NdiFramePayload) => void) => () => void;
    onInputStatus: (callback: (status: NdiInputStatusPayload) => void) => () => void;
    onOutputStatus: (callback: (status: NdiOutputStatusPayload) => void) => () => void;
    onOutputError: (callback: (status: NdiOutputStatusPayload) => void) => () => void;
}

export function getNdiApi(): NdiApi | null {
    if (typeof window === 'undefined') return null;
    return (window as any).electronAPI?.ndi ?? null;
}

export function isNdiDeviceId(deviceId?: string | null): boolean {
    return typeof deviceId === 'string' && deviceId.startsWith(NDI_DEVICE_PREFIX);
}

export function toNdiDeviceId(sourceName: string): string {
    return `${NDI_DEVICE_PREFIX}${sourceName}`;
}

export function ndiSourceName(deviceId: string): string {
    return deviceId.startsWith(NDI_DEVICE_PREFIX)
        ? deviceId.slice(NDI_DEVICE_PREFIX.length)
        : deviceId;
}

export function openNdiLink(): void {
    const api = (window as any).electronAPI;
    if (api?.openExternal) {
        void api.openExternal(NDI_LINK);
    } else if (typeof window !== 'undefined') {
        window.open(NDI_LINK, '_blank', 'noopener,noreferrer');
    }
}

/** Default, human-friendly NDI source name for a page. */
export function defaultNdiOutputName(pageName: string): string {
    return `Companion Dashboard - ${pageName || 'Page'}`;
}

/**
 * Host-only NDI source discovery. Requests the runtime lazily and reports
 * whether NDI is usable on this machine.
 */
export function useNdiSources(enabled: boolean): {
    sources: NdiSourceInfo[];
    available: boolean | null;
    error: string | null;
    refresh: () => Promise<void>;
} {
    const [sources, setSources] = useState<NdiSourceInfo[]>([]);
    const [available, setAvailable] = useState<boolean | null>(null);
    const [error, setError] = useState<string | null>(null);
    const inFlight = useRef(false);

    const refresh = useCallback(async () => {
        if (!enabled || !isElectron()) return;
        const api = getNdiApi();
        if (!api) {
            setAvailable(false);
            return;
        }
        if (inFlight.current) return;
        inFlight.current = true;
        try {
            const status = await api.getStatus();
            if (!status?.available) {
                setAvailable(false);
                setError(status?.error || 'NDI® is unavailable');
                setSources([]);
                return;
            }
            setAvailable(true);
            setError(null);
            const list = await api.listSources(1500);
            setSources(Array.isArray(list) ? list : []);
        } catch (err) {
            setAvailable(false);
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            inFlight.current = false;
        }
    }, [enabled]);

    useEffect(() => {
        if (!enabled) {
            setSources([]);
            setAvailable(null);
            return;
        }
        void refresh();
        // Keep the list reasonably fresh so web clients receive new sources too.
        const timer = setInterval(() => { void refresh(); }, 30000);
        return () => clearInterval(timer);
    }, [enabled, refresh]);

    return { sources, available, error, refresh };
}

/** Live status of each enabled NDI output, keyed by page id. */
export function useNdiOutputStatus(enabled: boolean): Record<string, NdiOutputStatusPayload> {
    const [statuses, setStatuses] = useState<Record<string, NdiOutputStatusPayload>>({});

    useEffect(() => {
        if (!enabled) {
            setStatuses({});
            return;
        }
        const api = getNdiApi();
        if (!api) return;

        const apply = (status: NdiOutputStatusPayload) => {
            if (!status || !status.pageId) return;
            setStatuses(prev => ({ ...prev, [status.pageId]: { ...prev[status.pageId], ...status } }));
        };
        const applyError = (status: NdiOutputStatusPayload) => {
            if (!status || !status.pageId) return;
            setStatuses(prev => ({ ...prev, [status.pageId]: { ...prev[status.pageId], ...status, state: 'error' } }));
        };

        const offStatus = api.onOutputStatus(apply);
        const offError = api.onOutputError(applyError);
        return () => {
            offStatus?.();
            offError?.();
        };
    }, [enabled]);

    return statuses;
}
