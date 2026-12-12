/**
 * Host-side video source hook for previews and the ROI modal.
 *
 * Mirrors the live box behaviour: cameras use getUserMedia, NDI sources use the
 * shared NDI input stream. Web clients and the native app never request local
 * media here.
 */

import { useEffect, useState } from 'react';
import { isElectron, isNative } from './platform';
import { isNdiDeviceId } from './ndi';
import { ndiInputManager } from './NdiInputManager';

export function useHostVideoStream(
    deviceId: string | undefined,
    options: { enabled?: boolean; refreshKey?: number } = {},
): { stream: MediaStream | null; error: boolean } {
    const { enabled = true, refreshKey = 0 } = options;
    const [stream, setStream] = useState<MediaStream | null>(null);
    const [error, setError] = useState(false);

    useEffect(() => {
        setStream(null);
        setError(false);

        if (!enabled || !deviceId || isNative()) return;

        // Only the Electron host owns cameras and the NDI SDK.
        if (!isElectron()) {
            setError(true);
            return;
        }

        if (isNdiDeviceId(deviceId)) {
            const ndiStream = ndiInputManager.acquire(deviceId);
            if (!ndiStream) {
                setError(true);
                return;
            }
            setStream(ndiStream);
            return () => {
                ndiInputManager.release(deviceId);
            };
        }

        let cancelled = false;
        let acquired: MediaStream | null = null;

        navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: deviceId } },
            audio: false,
        }).then((cameraStream) => {
            if (cancelled) {
                cameraStream.getTracks().forEach(track => track.stop());
                return;
            }
            acquired = cameraStream;
            setStream(cameraStream);
        }).catch((err) => {
            if (cancelled) return;
            console.warn('[Video] Source unavailable:', deviceId, err);
            setError(true);
        });

        return () => {
            cancelled = true;
            acquired?.getTracks().forEach(track => track.stop());
            acquired = null;
        };
    }, [deviceId, enabled, refreshKey]);

    return { stream, error };
}
