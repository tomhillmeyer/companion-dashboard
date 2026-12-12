import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { v4 as uuid } from 'uuid';
import Box from './Box.tsx';
import SettingsMenu from './SettingsMenu.tsx';
import FindReplaceModal from './FindReplaceModal.tsx';
import LicensingModal from './LicensingModal.tsx';
import { PageTabs } from './PageTabs.tsx';
import BoxContextMenu from './BoxContextMenu';
import './App.css';
import defaultBoxes from './defaultBoxes.json';
import dashboardLogo from './assets/dashboard.png';
import { useVariableFetcher } from './useVariableFetcher';
import { useVideoDevices } from './useVideoDevices';
import type { VideoDevice } from './useVideoDevices';
import { TitleBar } from './TitleBar.tsx';
import { Capacitor } from '@capacitor/core';
import { isWebClient as isBrowserClient, isNative, isElectron as isElectronPlatform } from './platform';
import { VideoRelayManager } from './VideoRelayManager';
import { useNdiSources, useNdiOutputStatus, isNdiDeviceId, toNdiDeviceId, defaultNdiOutputName, type NdiOutputConfig } from './ndi';
import { ndiInputManager } from './NdiInputManager';
import type { BoxData, CompanionConnection, VariableColor, PageData, AnimationSettings, AnimationType } from './types';
import Moveable from 'react-moveable';
import { evaluateComparison, isVariableRef, resolveOperand } from './variableComparison';
import { parseVariables } from './useVariableFetcher';
import { hasStoredLicense, storeLicense } from './utils/licenseManager';
import { migrateBoxData, createDefaultBoxLayers, duplicateLayers } from './boxMigration';
import { getDisplayPosition, getInternalPosition, computeRoiCropLayout } from './layerUtils';
import { collectNumberSources } from './boxSources';
import { pressCompanionButton } from './companionButton';


// NDI output names are derived from page names; drop the legacy editable field.
const sanitizePages = (input: PageData[]): PageData[] =>
    (Array.isArray(input) ? input : []).map(page => {
        if (!page || typeof page !== 'object') return page;
        const { ndiOutputName, ...rest } = page as PageData & { ndiOutputName?: string };
        void ndiOutputName;
        return rest as PageData;
    });

// Register both operands of a comparison condition as fetch sources when they
// are variable references; either side may be a literal string or a variable.
const registerConditionVariables = (
    target: { [key: string]: string },
    condition: { variable?: string; value?: string } | undefined
) => {
    if (!condition) return;
    if (isVariableRef(condition.variable)) target[condition.variable] = condition.variable;
    if (isVariableRef(condition.value)) target[condition.value] = condition.value;
};

// Variable-driven box geometry can't be moved/resized interactively — the
// variable owns the value. Numeric fallbacks are kept, so removing the source
// restores direct editing.
const isBoxTranslateDriven = (box: BoxData): boolean =>
    !!(box.numberSources?.frameX || box.numberSources?.frameY);

const isBoxGeometryDriven = (box: BoxData): boolean =>
    isBoxTranslateDriven(box) || !!(box.numberSources?.frameWidth || box.numberSources?.frameHeight);

// Clone a box at an explicit display position: new box + layer IDs, assigned to
// `pageId`. Used by cursor paste and by duplication (with an offset).
const cloneBoxAtDisplay = (box: BoxData, pageId: string, displayX: number, displayY: number): BoxData => {
    const translate = getInternalPosition(
        [displayX, displayY],
        box.frame.width,
        box.frame.height,
        box.anchorPoint
    );

    return {
        ...box,
        id: uuid(),
        pageId,
        frame: {
            ...box.frame,
            translate,
        },
        layers: duplicateLayers(box.layers || []),
    };
};

// Clone a box for duplication/paste: new box + layer IDs, optionally offset in
// display coordinates so the copy is visible, and assigned to `pageId`.
const cloneBoxForPage = (box: BoxData, pageId: string, offset = 20): BoxData => {
    const [displayX, displayY] = getDisplayPosition(
        box.frame.translate,
        box.frame.width,
        box.frame.height,
        box.anchorPoint
    );

    return cloneBoxAtDisplay(box, pageId, displayX + offset, displayY + offset);
};

// Context menu state: viewport coords for positioning the menu, canvas coords
// (in design space) for cursor placement, and which menu variant to show.
type BoxContextMenuState = {
    x: number;
    y: number;
    canvasX: number;
    canvasY: number;
    variant: 'box' | 'canvas';
};

// Default box used by "New Box" (fixed position, or the right-click cursor).
const buildDefaultBox = (displayX: number, displayY: number, pageId: string): BoxData => {
    const width = 600;
    const height = 105;
    return {
        id: uuid(),
        pageId,
        frame: {
            translate: getInternalPosition([displayX, displayY], width, height, 'top-left'),
            width,
            height,
        },
        anchorPoint: 'top-left',
        zIndex: 1,
        opacity: 100,
        opacitySource: '',
        opacityVariableValues: [],
        layers: createDefaultBoxLayers(),
        borderColor: '#61BAFA',
        borderColorText: '',
        borderVariableColors: [],
        noBorder: true,
        borderRadius: 15,
        companionButtonLocation: '',
    };
};

// Get window ID for isolated storage
const getWindowId = () => {
    if (typeof window !== 'undefined' && (window as any).electronAPI?.windowId) {
        return (window as any).electronAPI.windowId;
    }
    // Fallback to a consistent default for now
    return '1';
};

const windowId = getWindowId();
const STORAGE_KEY = `window_${windowId}_boxes`;
const PAGES_STORAGE_KEY = `window_${windowId}_pages`;
const CURRENT_PAGE_STORAGE_KEY = `window_${windowId}_current_page`;
const CANVAS_STORAGE_KEY = `window_${windowId}_canvas_settings`;
const CONNECTIONS_STORAGE_KEY = `window_${windowId}_companion_connections`;
const FONT_STORAGE_KEY = `global_font_family`;
const LOCK_STORAGE_KEY = `window_${windowId}_boxes_locked`;
const SCALE_ENABLED_KEY = `window_${windowId}_scale_enabled`;
const DESIGN_WIDTH_KEY = `window_${windowId}_design_width`;
const ANIMATION_STORAGE_KEY = `window_${windowId}_animation_settings`;

// Type definitions now imported from ./types.ts





// Inject a @font-face rule so web clients can load fonts served by the Electron host
function injectWebClientFontFace(fontFamily: string) {
    const styleId = 'dynamic-font-face';
    let style = document.getElementById(styleId) as HTMLStyleElement | null;
    if (!style) {
        style = document.createElement('style');
        style.id = styleId;
        document.head.appendChild(style);
    }
    const escaped = fontFamily.replace(/"/g, '\\"');
    style.textContent = `@font-face { font-family: "${escaped}"; src: url('/api/fonts/file?family=${encodeURIComponent(fontFamily)}'); font-display: swap; }`;
}

export default function App() {
    // Helper function to add default operator to variable conditions
    const migrateVariableConditions = (conditions: any[] | undefined) => {
        if (!conditions) return [];
        return conditions.map((cond: any) => ({
            ...cond,
            operator: cond.operator ?? '=='
        }));
    };

    // Initialize pages state with localStorage data
    const [pages, setPages] = useState<PageData[]>(() => {
        const savedPages = localStorage.getItem(PAGES_STORAGE_KEY);
        if (savedPages) {
            try {
                return sanitizePages(JSON.parse(savedPages));
            } catch (error) {
                console.error('Failed to parse saved pages:', error);
                return [{ id: uuid(), name: 'Page 1', order: 0 }];
            }
        } else {
            return [{ id: uuid(), name: 'Page 1', order: 0 }];
        }
    });

    // Initialize current page
    const [currentPageId, setCurrentPageId] = useState<string>(() => {
        const savedCurrentPage = localStorage.getItem(CURRENT_PAGE_STORAGE_KEY);
        if (savedCurrentPage && pages.some(p => p.id === savedCurrentPage)) {
            return savedCurrentPage;
        }
        return pages[0]?.id || '';
    });

    // Initialize state with localStorage data immediately
    const [boxes, setBoxes] = useState<BoxData[]>(() => {
        const savedBoxes = localStorage.getItem(STORAGE_KEY);
        const defaultPageId = pages[0]?.id || '';
        if (savedBoxes) {
            try {
                const parsed = JSON.parse(savedBoxes);
                // Migrate legacy flat boxes to the layered schema (idempotent for already-layered boxes)
                return parsed.map((box: any) => {
                    const migrated = migrateBoxData(box);
                    return { ...migrated, pageId: migrated.pageId || defaultPageId }; // Migrate old boxes to first page
                });
            } catch (error) {
                console.error('Failed to parse saved boxes:', error);
                return defaultBoxes.map(box => ({ ...box, pageId: defaultPageId }));
            }
        } else {
            return defaultBoxes.map(box => ({ ...box, pageId: defaultPageId }));
        }
    });




    const handleConfigRestore = (newBoxes: BoxData[], newConnectionUrl: string, canvasSettings?: any, importedPages?: PageData[]) => {
        // Migrate boxes during restore (legacy flat boxes -> layered schema)
        const defaultPageId = pages[0]?.id || '';
        const migratedBoxes = newBoxes.map((box: any) => {
            const migrated = migrateBoxData(box);
            return { ...migrated, pageId: migrated.pageId || defaultPageId }; // Assign to first page if no pageId
        });

        setBoxes(migratedBoxes);
        setCompanionBaseUrl(newConnectionUrl);
        setSelectedBoxIds([]); // Clear any selection

        // Handle pages import if provided
        if (importedPages && importedPages.length > 0) {
            setPages(sanitizePages(importedPages));
            // Set current page to first imported page
            setCurrentPageId(importedPages[0].id);
        }

        // Apply canvas settings if provided
        if (canvasSettings) {
            if (canvasSettings.canvasBackgroundColor !== undefined) {
                setCanvasBackgroundColor(canvasSettings.canvasBackgroundColor);
            }
            if (canvasSettings.canvasBackgroundColorText !== undefined) {
                setCanvasBackgroundColorText(canvasSettings.canvasBackgroundColorText);
            }
            if (canvasSettings.canvasBackgroundVariableColors !== undefined) {
                setCanvasBackgroundVariableColors(migrateVariableConditions(canvasSettings.canvasBackgroundVariableColors));
            }
            if (canvasSettings.canvasBackgroundImageOpacity !== undefined) {
                setCanvasBackgroundImageOpacity(canvasSettings.canvasBackgroundImageOpacity);
            }
            if (canvasSettings.canvasBackgroundImageSize !== undefined) {
                setCanvasBackgroundImageSize(canvasSettings.canvasBackgroundImageSize);
            }
            if (canvasSettings.canvasBackgroundImageWidth !== undefined) {
                setCanvasBackgroundImageWidth(canvasSettings.canvasBackgroundImageWidth);
            }
            if (canvasSettings.canvasBackgroundVideoEnabled !== undefined) {
                setCanvasBackgroundVideoEnabled(!!canvasSettings.canvasBackgroundVideoEnabled);
            } else if (canvasSettings.canvasBackgroundVideoDeviceId !== undefined) {
                // Imported configs predate the toggle: keep background video on
                // if they had a camera selected.
                setCanvasBackgroundVideoEnabled(!!canvasSettings.canvasBackgroundVideoDeviceId);
            }
            if (canvasSettings.canvasBackgroundVideoDeviceId !== undefined) {
                setCanvasBackgroundVideoDeviceId(canvasSettings.canvasBackgroundVideoDeviceId);
                setCanvasBackgroundVideoDeviceLabel(canvasSettings.canvasBackgroundVideoDeviceLabel || undefined);
            }
            if (canvasSettings.canvasBackgroundVideoSize !== undefined) {
                setCanvasBackgroundVideoSize(canvasSettings.canvasBackgroundVideoSize);
            }
            if (canvasSettings.canvasBackgroundVideoROI !== undefined) {
                setCanvasBackgroundVideoROI(canvasSettings.canvasBackgroundVideoROI);
            }
            if (canvasSettings.refreshRateMs !== undefined) {
                setRefreshRateMs(canvasSettings.refreshRateMs);
            }
        }
    };

    const deleteAllBoxes = () => {
        setBoxes([]);
        setSelectedBoxIds([]); // Clear any selection
    };

    const duplicateBox = useCallback((originalBoxData: BoxData) => {
        setBoxes((prev) => [...prev, cloneBoxForPage(originalBoxData, originalBoxData.pageId)]);
    }, []);

    // Page management handlers
    const handlePageAdd = () => {
        // Find the next available page number to avoid duplicates
        let pageNumber = pages.length + 1;
        const existingNames = new Set(pages.map(p => p.name.toLowerCase()));

        while (existingNames.has(`page ${pageNumber}`.toLowerCase())) {
            pageNumber++;
        }

        const newPage: PageData = {
            id: uuid(),
            name: `Page ${pageNumber}`,
            order: pages.length
        };
        setPages(prev => [...prev, newPage]);
        setCurrentPageId(newPage.id);
    };

    const handlePageDuplicate = (pageId: string) => {
        const sourcePage = pages.find(page => page.id === pageId);
        if (!sourcePage) return;

        // Unique display name using the same case-insensitive rules as rename.
        const baseName = `${sourcePage.name} Copy`;
        const existingNames = new Set(pages.map(page => page.name.toLowerCase()));
        let name = baseName;
        let suffix = 2;
        while (existingNames.has(name.toLowerCase())) {
            name = `${baseName} ${suffix}`;
            suffix += 1;
        }

        const newPage: PageData = {
            id: uuid(),
            name,
            order: pages.reduce((max, page) => Math.max(max, page.order), -1) + 1,
            ...(sourcePage.scaleEnabled !== undefined ? { scaleEnabled: sourcePage.scaleEnabled } : {}),
            ...(sourcePage.designWidth !== undefined ? { designWidth: sourcePage.designWidth } : {}),
        };

        // Deep snapshot so duplicated boxes never share nested objects with the source.
        const duplicatedBoxes = boxes
            .filter(box => box.pageId === pageId)
            .map(box => cloneBoxForPage(JSON.parse(JSON.stringify(box)) as BoxData, newPage.id, 0));

        setPages(prev => [...prev, newPage]);
        setBoxes(prev => [...prev, ...duplicatedBoxes]);
        setCurrentPageId(newPage.id);
        setSelectedBoxIds([]);
    };

    const handlePageChange = (pageId: string) => {
        if (isDisplayMode) {
            // In display mode, update separate state (doesn't persist to localStorage)
            setDisplayModePageId(pageId);
        } else {
            // In control mode, update localStorage-backed state
            setCurrentPageId(pageId);
        }
        setSelectedBoxIds([]); // Clear selection when changing pages
    };

    const handlePageRename = (pageId: string, newName: string) => {
        // Check if another page already has this name (case-insensitive)
        const nameExists = pages.some(
            page => page.id !== pageId && page.name.toLowerCase() === newName.toLowerCase()
        );

        if (nameExists) {
            alert(`A page named "${newName}" already exists. Please choose a different name.`);
            return;
        }

        setPages(prev => prev.map(page =>
            page.id === pageId ? { ...page, name: newName } : page
        ));
    };

    // Update a page's responsive-scaling override.
    const handlePageScaleChange = (
        pageId: string,
        patch: { scaleEnabled?: boolean; designWidth?: number }
    ) => {
        setPages(prev => prev.map(page =>
            page.id === pageId ? { ...page, ...patch } : page
        ));
    };

    // Update a page's NDI output settings (host publishes it as an NDI source).
    const handlePageNdiChange = (
        pageId: string,
        patch: Partial<Pick<PageData, 'ndiOutputEnabled' | 'ndiOutputWidth' | 'ndiOutputHeight' | 'ndiOutputFps'>>
    ) => {
        setPages(prev => prev.map(page =>
            page.id === pageId ? { ...page, ...patch } : page
        ));
    };

    const handlePageDelete = (pageId: string) => {
        // Don't allow deleting the last page
        if (pages.length <= 1) return;

        const page = pages.find(p => p.id === pageId);
        const boxCount = boxes.filter(box => box.pageId === pageId).length;
        const label = page ? `"${page.name}"` : 'this page';
        const boxLabel = boxCount === 1 ? '1 box' : `${boxCount} boxes`;
        const warning = boxCount > 0
            ? `Delete page ${label} and its ${boxLabel}? This cannot be undone.`
            : `Delete page ${label}? This cannot be undone.`;

        if (!window.confirm(warning)) return;

        // Delete all boxes on this page
        setBoxes(prev => prev.filter(box => box.pageId !== pageId));

        // Remove the page
        setPages(prev => prev.filter(page => page.id !== pageId));
        setSelectedBoxIds([]);

        // If we're deleting the current page, switch to the first remaining page
        if (currentPageId === pageId) {
            const remainingPages = pages.filter(page => page.id !== pageId);
            if (remainingPages.length > 0) {
                setCurrentPageId(remainingPages[0].id);
            }
        }
    };


    const [selectedBoxIds, setSelectedBoxIds] = useState<string[]>([]);
    // In-app clipboard for cut/copy/paste (per window); survives page switches.
    const boxClipboardRef = useRef<BoxData[]>([]);
    // Cascade successive pastes instead of stacking them at the same spot.
    const clipboardPasteCountRef = useRef(0);

    // Toast + right-click context menu UI state.
    const [toastMessage, setToastMessage] = useState<string | null>(null);
    const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [contextMenu, setContextMenu] = useState<BoxContextMenuState | null>(null);

    const showToast = useCallback((message: string) => {
        setToastMessage(message);
        if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
        toastTimeoutRef.current = setTimeout(() => setToastMessage(null), 1800);
    }, []);

    const closeContextMenu = useCallback(() => setContextMenu(null), []);

    useEffect(() => {
        return () => {
            if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
        };
    }, []);
    const [isModifierHeld, setIsModifierHeld] = useState<boolean>(false);
    const [isDragging, setIsDragging] = useState<boolean>(false);
    const [findReplaceModalOpen, setFindReplaceModalOpen] = useState<boolean>(false);
    const [licensingModalOpen, setLicensingModalOpen] = useState<boolean>(false);
    const [licensingModalSkipCountdown, setLicensingModalSkipCountdown] = useState<boolean>(false);
    const [isLicensed, setIsLicensed] = useState<boolean>(false);
    const [isConnected, setIsConnected] = useState<boolean>(true);
    const reconnectIntervalRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const webSocketRef = useRef<WebSocket | null>(null);
    const hasReceivedInitialStateRef = useRef<boolean>(false);
    const videoRelayManagerRef = useRef<VideoRelayManager | null>(null);
    const [videoRelayManagerReady, setVideoRelayManagerReady] = useState(false);
    const boxRefsMap = useRef<Record<string, HTMLDivElement | null>>({});
    const canvasWrapperRef = useRef<HTMLDivElement | null>(null);

    // Video inputs: the Electron host owns the camera list. Web clients receive
    // it from the host over the WebSocket state sync and never touch the media
    // APIs themselves (which would trigger a browser permission prompt).
    const [syncedVideoDevices, setSyncedVideoDevices] = useState<VideoDevice[]>([]);
    const { devices: videoDevices, refresh: refreshVideoDevices } = useVideoDevices(syncedVideoDevices);

    // NDI runs on the Electron host only. Web clients receive the discovered
    // list through the state sync and can select sources (relayed over WebRTC).
    const ndiHostEnabled = isElectronPlatform() && !isNative();
    const { sources: ndiSources, available: ndiAvailable, error: ndiError, refresh: refreshNdiSources } = useNdiSources(ndiHostEnabled);
    const ndiDevices: VideoDevice[] = useMemo(
        () => ndiSources.map(source => ({
            deviceId: toNdiDeviceId(source.name),
            label: source.name,
            kind: 'ndi' as const,
        })),
        [ndiSources],
    );
    const effectiveVideoDevices: VideoDevice[] = useMemo(() => {
        if (!isElectronPlatform() || isNative()) return videoDevices;
        return [...videoDevices.filter(device => device.kind !== 'ndi'), ...ndiDevices];
    }, [videoDevices, ndiDevices]);

    // UI-facing refresh: hosts re-enumerate locally, web clients ask the host.
    const handleRefreshVideoDevices = useCallback(() => {
        if (isBrowserClient()) {
            const ws = (window as any).fullAppServerWS;
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'request-video-devices' }));
            }
            return;
        }
        refreshVideoDevices();
        if (ndiHostEnabled) void refreshNdiSources();
    }, [refreshVideoDevices, ndiHostEnabled, refreshNdiSources]);

    // NDI outputs are host-only: one published source per enabled page.
    const ndiOutputs: NdiOutputConfig[] = useMemo(() => {
        if (!ndiHostEnabled) return [];
        return pages
            .filter(page => page.ndiOutputEnabled)
            .map(page => ({
                pageId: page.id,
                name: defaultNdiOutputName(page.name),
                width: page.ndiOutputWidth || 1920,
                height: page.ndiOutputHeight || 1080,
                fps: page.ndiOutputFps || 30,
            }));
    }, [pages, ndiHostEnabled]);

    const ndiOutputStatus = useNdiOutputStatus(ndiHostEnabled);

    useEffect(() => {
        if (!ndiHostEnabled) return;
        const api = (window as any).electronAPI?.ndi;
        if (!api?.syncOutputs) return;
        void api.syncOutputs(ndiOutputs);
    }, [ndiHostEnabled, ndiOutputs]);

    // Mouse movement tracking for auto-hide page tabs
    const [showPageTabs, setShowPageTabs] = useState<boolean>(false);
    const mouseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Grid lines for snapping (same as Box component)
    const getGridLines = (gridSize: number) => {
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;
        const numVerticalLines = Math.ceil(viewportWidth / gridSize);
        const numHorizontalLines = Math.ceil(viewportHeight / gridSize);
        return {
            verticalGridLines: Array.from({ length: numVerticalLines + 1 }, (_, i) => i * gridSize),
            horizontalGridLines: Array.from({ length: numHorizontalLines + 1 }, (_, i) => i * gridSize),
        };
    };
    const [gridLines, setGridLines] = useState(() => getGridLines(15));

    // Update grid lines on window resize
    useEffect(() => {
        const handleResize = () => {
            setGridLines(getGridLines(15));
        };
        window.addEventListener('resize', handleResize);
        return () => window.removeEventListener('resize', handleResize);
    }, []);

    // Mouse movement tracking for auto-hide page tabs
    useEffect(() => {
        const handleMouseMove = () => {
            setShowPageTabs(true);
            if (mouseTimeoutRef.current) {
                clearTimeout(mouseTimeoutRef.current);
            }
            mouseTimeoutRef.current = setTimeout(() => {
                setShowPageTabs(false);
            }, 3000);
        };

        window.addEventListener('mousemove', handleMouseMove);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            if (mouseTimeoutRef.current) {
                clearTimeout(mouseTimeoutRef.current);
            }
        };
    }, []);

    // Show licensing modal on app launch (Electron only, Windows/Mac only, if no license stored)
    useEffect(() => {
        const isElectron = typeof window !== 'undefined' && (window as any).electronAPI;
        const platform = (window as any).electronAPI?.platform;
        const isLinux = platform === 'linux';

        // Only show licensing on Electron Windows/Mac (exclude Linux server installs)
        if (isElectron && !isLinux) {
            (async () => {
                const electronAPI = (window as any).electronAPI;
                let licensed = false;

                if (electronAPI?.license) {
                    const result = await electronAPI.license.load();
                    if (result?.key) {
                        // File has a key — sync to localStorage and use it
                        localStorage.setItem('global_license_key', result.key);
                        licensed = true;
                    } else {
                        // File missing — check localStorage for one-time migration
                        const localKey = localStorage.getItem('global_license_key');
                        if (localKey) {
                            await electronAPI.license.save(localKey);
                            licensed = true;
                        }
                    }
                } else {
                    licensed = !!localStorage.getItem('global_license_key');
                }

                setIsLicensed(licensed);
                if (!licensed) {
                    setLicensingModalSkipCountdown(false);
                    setLicensingModalOpen(true);
                }
            })();
        }

        // Listen for license activated from a web client (Electron host only)
        if ((window as any).electronAPI?.license?.onLicenseActivated) {
            (window as any).electronAPI.license.onLicenseActivated((key: string) => {
                storeLicense(key);
                setIsLicensed(true);
                window.dispatchEvent(new Event('licenseUpdated'));
            });
        }

        // Listen for event to open licensing modal from settings menu
        const handleOpenLicenseModal = () => {
            setLicensingModalSkipCountdown(true); // Skip countdown when opened from settings
            setLicensingModalOpen(true);
        };
        // Keep isLicensed state in sync when a license is activated mid-session
        const handleLicenseUpdated = () => setIsLicensed(hasStoredLicense());

        window.addEventListener('openLicenseModal', handleOpenLicenseModal);
        window.addEventListener('licenseUpdated', handleLicenseUpdated);

        return () => {
            window.removeEventListener('openLicenseModal', handleOpenLicenseModal);
            window.removeEventListener('licenseUpdated', handleLicenseUpdated);
        };
    }, []);

    // Track dragging state globally for WebSocket sync
    useEffect(() => {
        (window as any).isDraggingBox = isDragging;
    }, [isDragging]);
    const [companionBaseUrl, setCompanionBaseUrl] = useState<string>(() => {
        // Web clients don't fetch directly - they get URL via WebSocket
        const isWebClient = isBrowserClient();
        if (isWebClient) {
            return '';
        }
        return localStorage.getItem('companion_connection_url') || '';
    });
    const [mainConnectionValid, setMainConnectionValid] = useState<boolean | null>(null);
    const [additionalConnectionValidities, setAdditionalConnectionValidities] = useState<{ [key: string]: boolean | null }>({});
    const [connections, setConnections] = useState<CompanionConnection[]>(() => {
        // Web clients don't fetch directly - they get connections via WebSocket
        const isWebClient = isBrowserClient();
        if (isWebClient) {
            return [];
        }
        // Load from localStorage for Electron only
        const saved = localStorage.getItem(CONNECTIONS_STORAGE_KEY);
        if (saved) {
            try {
                return JSON.parse(saved);
            } catch (error) {
                return [];
            }
        }
        return [];
    });

    // Latest state for the Companion button relay (web view presses arrive via IPC).
    const companionPressStateRef = useRef({ boxes, connections, companionBaseUrl });
    useEffect(() => {
        companionPressStateRef.current = { boxes, connections, companionBaseUrl };
    }, [boxes, connections, companionBaseUrl]);

    // Canvas background color state - initialize from localStorage
    const [canvasBackgroundColor, setCanvasBackgroundColor] = useState<string>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundColor || '#000000';
            } catch (error) {
                console.error('Failed to parse canvas settings:', error);
                return '#000000';
            }
        }
        return '#000000';
    });
    const [canvasBackgroundColorText, setCanvasBackgroundColorText] = useState<string>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundColorText || '';
            } catch (error) {
                return '';
            }
        }
        return '';
    });
    const [canvasBackgroundVariableColors, setCanvasBackgroundVariableColors] = useState<VariableColor[]>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return migrateVariableConditions(parsed.canvasBackgroundVariableColors);
            } catch (error) {
                return [];
            }
        }
        return [];
    });
    const [canvasBackgroundImageOpacity, setCanvasBackgroundImageOpacity] = useState<number>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundImageOpacity || 100;
            } catch (error) {
                return 100;
            }
        }
        return 100;
    });
    const [canvasBackgroundImageSize, setCanvasBackgroundImageSize] = useState<'cover' | 'contain' | 'width'>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundImageSize || 'cover';
            } catch (error) {
                return 'cover';
            }
        }
        return 'cover';
    });
    const [canvasBackgroundImageWidth, setCanvasBackgroundImageWidth] = useState<number>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundImageWidth || 1920;
            } catch (error) {
                return 1920;
            }
        }
        return 1920;
    });
    const [canvasBackgroundVideoEnabled, setCanvasBackgroundVideoEnabled] = useState<boolean>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                // Migrate: an existing selected camera means background video
                // was already in use, so keep it enabled.
                if (parsed.canvasBackgroundVideoEnabled !== undefined) {
                    return !!parsed.canvasBackgroundVideoEnabled;
                }
                return !!parsed.canvasBackgroundVideoDeviceId;
            } catch (error) {
                return false;
            }
        }
        return false;
    });
    const [canvasBackgroundVideoDeviceId, setCanvasBackgroundVideoDeviceId] = useState<string>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundVideoDeviceId || '';
            } catch (error) {
                return '';
            }
        }
        return '';
    });
    const [canvasBackgroundVideoDeviceLabel, setCanvasBackgroundVideoDeviceLabel] = useState<string | undefined>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundVideoDeviceLabel || undefined;
            } catch (error) {
                return undefined;
            }
        }
        return undefined;
    });
    const [canvasVideoNaturalSize, setCanvasVideoNaturalSize] = useState<{ width: number; height: number } | null>(null);
    const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => ({
        width: typeof window !== 'undefined' ? window.innerWidth : 1920,
        height: typeof window !== 'undefined' ? window.innerHeight : 1080,
    }));
    const [canvasBackgroundVideoSize, setCanvasBackgroundVideoSize] = useState<'cover' | 'contain'>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundVideoSize || 'cover';
            } catch (error) {
                return 'cover';
            }
        }
        return 'cover';
    });
    const [canvasBackgroundVideoROI, setCanvasBackgroundVideoROI] = useState<{ x: number; y: number; width: number; height: number } | undefined>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.canvasBackgroundVideoROI;
            } catch (error) {
                return undefined;
            }
        }
        return undefined;
    });
    const [refreshRateMs, setRefreshRateMs] = useState<number>(() => {
        const saved = localStorage.getItem(CANVAS_STORAGE_KEY);
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                return parsed.refreshRateMs || 250;
            } catch (error) {
                return 250;
            }
        }
        return 250;
    });

    // Animation settings state - initialize from localStorage (or default for web clients)
    const defaultAnimationSettings = (): Partial<AnimationSettings> => {
        try {
            const isWebClient = typeof window !== 'undefined' && !(window as any).electronAPI && !Capacitor.isNativePlatform();
            if (isWebClient) {
                // Web clients get animation settings via WebSocket state sync
                return {};
            }
            const saved = localStorage.getItem(ANIMATION_STORAGE_KEY);
            if (!saved) return {};
            const parsed = JSON.parse(saved);
            // Migrate legacy animation types removed from AnimationType
            const migrate = (v: string): AnimationType => {
                if (v === 'pulse') return 'grow';
                if (v === 'glow') return 'none';
                return v as AnimationType;
            };
            if (parsed.textAnimation !== undefined) parsed.textAnimation = migrate(parsed.textAnimation);
            if (parsed.backgroundImageAnimation !== undefined) parsed.backgroundImageAnimation = migrate(parsed.backgroundImageAnimation);
            return parsed;
        } catch (error) {
            return {};
        }
    };

    const [textAnimation, setTextAnimation] = useState<AnimationType>(() => defaultAnimationSettings().textAnimation || 'none');
    const [backgroundImageAnimation, setBackgroundImageAnimation] = useState<AnimationType>(() => defaultAnimationSettings().backgroundImageAnimation || 'none');
    const [colorAnimation, setColorAnimation] = useState<'none' | 'fade'>(() => defaultAnimationSettings().colorAnimation || 'none');
    const [animationDuration, setAnimationDuration] = useState<number>(() => defaultAnimationSettings().animationDuration || 300);

    // Memoized animation settings object for stable Box props
    const animationSettings = useMemo<AnimationSettings>(() => ({
        textAnimation,
        backgroundImageAnimation,
        colorAnimation,
        animationDuration,
    }), [textAnimation, backgroundImageAnimation, colorAnimation, animationDuration]);

    // Stable handlers for boxes (prevent unnecessary re-renders via Box memo)
    const handleBoxDeselect = useCallback(() => setSelectedBoxIds([]), []);
    const handleBoxUpdate = useCallback((updatedBox: BoxData) => {
        setBoxes(prev => prev.map(b => b.id === updatedBox.id ? updatedBox : b));
    }, []);
    const handleBoxDelete = useCallback((boxId: string) => {
        setBoxes(prev => prev.filter(b => b.id !== boxId));
        setSelectedBoxIds(prev => prev.filter(id => id !== boxId));
    }, []);
    const handleDragStart = useCallback(() => setIsDragging(true), []);
    const handleDragEnd = useCallback(() => setIsDragging(false), []);

    // Font family state - initialize from localStorage
    const [fontFamily, setFontFamily] = useState<string>(() => {
        return localStorage.getItem(FONT_STORAGE_KEY) || 'Work Sans';
    });

    // Scaling state - initialize from localStorage
    const [scaleEnabled, setScaleEnabled] = useState<boolean>(() => {
        const saved = localStorage.getItem(SCALE_ENABLED_KEY);
        return saved === 'true';
    });

    const [designWidth, setDesignWidth] = useState<number>(() => {
        const saved = localStorage.getItem(DESIGN_WIDTH_KEY);
        return saved ? parseInt(saved) : 1920;
    });

    const [scale, setScale] = useState<number>(1);

    // Check if we're in display mode (root path with optional ?page param, not /control)
    const [isDisplayMode] = useState<boolean>(() => {
        if (typeof window === 'undefined') return false;
        const pathname = window.location.pathname;
        const isRootPath = pathname === '/';
        const isElectron = !!(window as any).electronAPI;
        const isCapacitor = Capacitor.isNativePlatform();
        return isRootPath && !isElectron && !isCapacitor;
    });

    // Extract page slug from URL query parameter (?page=slug)
    const initialPageSlugFromUrl = (() => {
        if (typeof window === 'undefined') return null;
        const params = new URLSearchParams(window.location.search);
        return params.get('page');
    })();

    // NDI output windows target a page by id (stable across renames) and ask
    // for a chrome-free render.
    const initialPageIdFromUrl = (() => {
        if (typeof window === 'undefined') return null;
        const params = new URLSearchParams(window.location.search);
        return params.get('pageId');
    })();

    const isNdiOutputMode = (() => {
        if (typeof window === 'undefined') return false;
        return new URLSearchParams(window.location.search).get('ndi') === '1';
    })();

    // Track whether URL has a page parameter (for hiding tabs)
    const hasPageParamInUrl = initialPageSlugFromUrl !== null || initialPageIdFromUrl !== null;

    // State for current page in display mode (allows navigation without localStorage)
    const [displayModePageId, setDisplayModePageId] = useState<string | null>(null);

    // Helper function to convert page name to URL slug
    const pageNameToSlug = (name: string): string => {
        return name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-') // Replace non-alphanumeric with hyphens
            .replace(/^-+|-+$/g, ''); // Trim hyphens from start/end
    };

    // Find page ID from slug when in page-specific mode
    const pageIdFromSlug = initialPageSlugFromUrl ?
        pages.find(p => pageNameToSlug(p.name) === initialPageSlugFromUrl)?.id : null;

    const pageIdFromUrl = initialPageIdFromUrl && pages.some(page => page.id === initialPageIdFromUrl)
        ? initialPageIdFromUrl
        : null;

    // Override current page if we're on a page-specific URL
    // If in display mode without a page param, use displayModePageId or default to first page
    const effectiveCurrentPageId = pageIdFromUrl || pageIdFromSlug ||
        (isDisplayMode && pages.length > 0 ? (displayModePageId || pages[0]?.id) : currentPageId);

    // Responsive scaling: a page-level setting overrides the global one.
    const activePageScaling = useMemo(() => {
        const page = pages.find(p => p.id === effectiveCurrentPageId);
        return {
            enabled: page?.scaleEnabled === true,
            designWidth: page?.designWidth,
        };
    }, [pages, effectiveCurrentPageId]);

    const effectiveScaleEnabled = activePageScaling.enabled || scaleEnabled;
    const effectiveDesignWidth = Math.max(
        1,
        activePageScaling.enabled ? (activePageScaling.designWidth ?? designWidth) : designWidth
    );

    // Boxes locked state - initialize from localStorage, but force true in display mode
    const [boxesLocked, setBoxesLocked] = useState<boolean>(() => {
        if (isDisplayMode) {
            return true; // Always locked in display mode
        }
        const saved = localStorage.getItem(LOCK_STORAGE_KEY);
        return saved === 'true';
    });

    // ---- Box clipboard (cut/copy/paste + context menu) ---------------------
    const boxCountMessage = (count: number, action: 'copied' | 'cut' | 'pasted') =>
        `${count === 1 ? 'Box' : `${count} boxes`} ${action}`;

    const copySelectedBoxes = useCallback(() => {
        if (selectedBoxIds.length === 0) return 0;
        const selected = boxes.filter(box => selectedBoxIds.includes(box.id));
        if (selected.length === 0) return 0;

        boxClipboardRef.current = selected.map(box => JSON.parse(JSON.stringify(box)) as BoxData);
        clipboardPasteCountRef.current = 0;
        showToast(boxCountMessage(selected.length, 'copied'));
        return selected.length;
    }, [boxes, selectedBoxIds, showToast]);

    const cutSelectedBoxes = useCallback(() => {
        if (isDisplayMode || boxesLocked) return 0;
        if (selectedBoxIds.length === 0) return 0;

        const selected = boxes.filter(box => selectedBoxIds.includes(box.id));
        if (selected.length === 0) return 0;

        boxClipboardRef.current = selected.map(box => JSON.parse(JSON.stringify(box)) as BoxData);
        clipboardPasteCountRef.current = 0;
        setBoxes(prev => prev.filter(box => !selectedBoxIds.includes(box.id)));
        setSelectedBoxIds([]);
        showToast(boxCountMessage(selected.length, 'cut'));
        return selected.length;
    }, [boxes, selectedBoxIds, isDisplayMode, boxesLocked, showToast]);

    // Offset paste (keyboard shortcut + box context menu).
    const pasteBoxes = useCallback(() => {
        if (isDisplayMode || boxesLocked) return 0;
        const clipboard = boxClipboardRef.current;
        if (clipboard.length === 0) return 0;

        clipboardPasteCountRef.current += 1;
        const offset = 20 * clipboardPasteCountRef.current;
        const pasted = clipboard.map(box => cloneBoxForPage(box, effectiveCurrentPageId, offset));
        setBoxes(prev => [...prev, ...pasted]);
        setSelectedBoxIds(pasted.map(box => box.id));
        showToast(boxCountMessage(pasted.length, 'pasted'));
        return pasted.length;
    }, [isDisplayMode, boxesLocked, effectiveCurrentPageId, showToast]);

    // Cursor paste (empty-canvas context menu): the group's top-left display
    // position lands on the cursor, preserving the copied layout.
    const pasteBoxesAt = useCallback((displayX: number, displayY: number) => {
        if (isDisplayMode || boxesLocked) return 0;
        const clipboard = boxClipboardRef.current;
        if (clipboard.length === 0) return 0;

        const positions = clipboard.map(box => getDisplayPosition(
            box.frame.translate,
            box.frame.width,
            box.frame.height,
            box.anchorPoint
        ));
        const minX = Math.min(...positions.map(pos => pos[0]));
        const minY = Math.min(...positions.map(pos => pos[1]));

        const pasted = clipboard.map((box, index) => cloneBoxAtDisplay(
            box,
            effectiveCurrentPageId,
            displayX + (positions[index][0] - minX),
            displayY + (positions[index][1] - minY)
        ));
        setBoxes(prev => [...prev, ...pasted]);
        setSelectedBoxIds(pasted.map(box => box.id));
        showToast(boxCountMessage(pasted.length, 'pasted'));
        return pasted.length;
    }, [isDisplayMode, boxesLocked, effectiveCurrentPageId, showToast]);

    const addBoxAt = (displayX: number, displayY: number) => {
        if (isDisplayMode || boxesLocked) return;
        const newBox = buildDefaultBox(displayX, displayY, effectiveCurrentPageId);
        setBoxes(prev => [...prev, newBox]);
        setSelectedBoxIds([newBox.id]);
    };

    const getCanvasPoint = (clientX: number, clientY: number) => {
        const rect = canvasWrapperRef.current?.getBoundingClientRect();
        const currentScale = scale || 1;
        if (!rect) return { x: clientX, y: clientY };
        return {
            x: (clientX - rect.left) / currentScale,
            y: (clientY - rect.top) / currentScale,
        };
    };

    // Moveable's control box can swallow right-clicks over a selected box, so
    // resolve the box under the pointer instead of always showing the canvas menu.
    const getBoxIdAtPoint = (clientX: number, clientY: number): string | null => {
        if (typeof document.elementsFromPoint !== 'function') return null;
        const elements = document.elementsFromPoint(clientX, clientY);
        for (const element of elements) {
            const boxElement = (element as HTMLElement).closest?.('[data-box-id]') as HTMLElement | null;
            if (boxElement?.dataset.boxId) return boxElement.dataset.boxId;
        }
        return null;
    };

    const handleBoxContextMenu = (event: React.MouseEvent, boxId: string) => {
        event.preventDefault();
        if (isDisplayMode || boxesLocked) return;

        if (!selectedBoxIds.includes(boxId)) {
            setSelectedBoxIds([boxId]);
        }
        const point = getCanvasPoint(event.clientX, event.clientY);
        setContextMenu({
            x: event.clientX,
            y: event.clientY,
            canvasX: point.x,
            canvasY: point.y,
            variant: 'box',
        });
    };

    const handleCanvasContextMenu = (event: React.MouseEvent) => {
        event.preventDefault();
        if (isDisplayMode || boxesLocked) return;

        const boxId = getBoxIdAtPoint(event.clientX, event.clientY);
        if (boxId) {
            handleBoxContextMenu(event, boxId);
            return;
        }

        setSelectedBoxIds([]);
        const point = getCanvasPoint(event.clientX, event.clientY);
        setContextMenu({
            x: event.clientX,
            y: event.clientY,
            canvasX: point.x,
            canvasY: point.y,
            variant: 'canvas',
        });
    };

    const handleContextNewBox = () => {
        if (contextMenu) addBoxAt(contextMenu.canvasX, contextMenu.canvasY);
        setContextMenu(null);
    };

    const handleContextCut = () => {
        cutSelectedBoxes();
        setContextMenu(null);
    };

    const handleContextCopy = () => {
        copySelectedBoxes();
        setContextMenu(null);
    };

    const handleContextPaste = () => {
        if (contextMenu) {
            if (contextMenu.variant === 'canvas') {
                pasteBoxesAt(contextMenu.canvasX, contextMenu.canvasY);
            } else {
                pasteBoxes();
            }
        }
        setContextMenu(null);
    };

    // Apply font immediately on component mount
    useEffect(() => {
        const savedFont = localStorage.getItem(FONT_STORAGE_KEY) || 'Work Sans';
        document.documentElement.style.setProperty('--box-font-family', `"${savedFont}", system-ui, Avenir, Helvetica, Arial, sans-serif`);
    }, []);

    const settingsMenuRef = useRef<{ toggle: () => void }>(null);
    const canvasVideoRef = useRef<HTMLVideoElement>(null);
    const canvasStreamRef = useRef<MediaStream | null>(null);
    const canvasRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Save boxes to localStorage whenever boxes state changes
    useEffect(() => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(boxes));
    }, [boxes]);

    // Save pages to localStorage whenever pages state changes
    useEffect(() => {
        localStorage.setItem(PAGES_STORAGE_KEY, JSON.stringify(pages));
    }, [pages]);

    // Save current page to localStorage whenever it changes
    useEffect(() => {
        localStorage.setItem(CURRENT_PAGE_STORAGE_KEY, currentPageId);
    }, [currentPageId]);

    // Save canvas settings to localStorage whenever canvas state changes
    useEffect(() => {
        const canvasSettings = {
            canvasBackgroundColor,
            canvasBackgroundColorText,
            canvasBackgroundVariableColors,
            canvasBackgroundImageOpacity,
            canvasBackgroundImageSize,
            canvasBackgroundImageWidth,
            canvasBackgroundVideoEnabled,
            canvasBackgroundVideoDeviceId,
            canvasBackgroundVideoDeviceLabel,
            canvasBackgroundVideoSize,
            canvasBackgroundVideoROI,
            refreshRateMs
        };
        localStorage.setItem(CANVAS_STORAGE_KEY, JSON.stringify(canvasSettings));
    }, [canvasBackgroundColor, canvasBackgroundColorText, canvasBackgroundVariableColors, canvasBackgroundImageOpacity, canvasBackgroundImageSize, canvasBackgroundImageWidth, canvasBackgroundVideoEnabled, canvasBackgroundVideoDeviceId, canvasBackgroundVideoDeviceLabel, canvasBackgroundVideoSize, canvasBackgroundVideoROI, refreshRateMs]);

    // Save animation settings to localStorage whenever they change
    useEffect(() => {
        const isWebClient = typeof window !== 'undefined' && !(window as any).electronAPI && !Capacitor.isNativePlatform();
        if (!isWebClient) {
            const animationSettings = {
                textAnimation,
                backgroundImageAnimation,
                colorAnimation,
                animationDuration
            };
            localStorage.setItem(ANIMATION_STORAGE_KEY, JSON.stringify(animationSettings));
        }
    }, [textAnimation, backgroundImageAnimation, colorAnimation, animationDuration]);

    // Save companion connection URL to localStorage whenever it changes
    useEffect(() => {
        localStorage.setItem('companion_connection_url', companionBaseUrl);
    }, [companionBaseUrl]);

    // Save font family to localStorage whenever it changes and apply to boxes only
    useEffect(() => {
        localStorage.setItem(FONT_STORAGE_KEY, fontFamily);
        // Apply font only to boxes by setting CSS custom property
        document.documentElement.style.setProperty('--box-font-family', `"${fontFamily}", system-ui, Avenir, Helvetica, Arial, sans-serif`);
    }, [fontFamily]);

    // Save boxes locked state to localStorage whenever it changes (except in display mode)
    useEffect(() => {
        if (!isDisplayMode) {
            localStorage.setItem(LOCK_STORAGE_KEY, boxesLocked.toString());
        }
    }, [boxesLocked, isDisplayMode]);

    // Save scaling settings to localStorage
    useEffect(() => {
        localStorage.setItem(SCALE_ENABLED_KEY, scaleEnabled.toString());
    }, [scaleEnabled]);

    useEffect(() => {
        localStorage.setItem(DESIGN_WIDTH_KEY, designWidth.toString());
    }, [designWidth]);

    // Handle canvas video stream setup and cleanup
    useEffect(() => {
        const isWebClient = isBrowserClient();
        const canvasStreamId = 'canvas-background'; // Unique ID for canvas video stream

        // Native app: video is not supported, silently skip
        if (isNative()) {
            if (canvasVideoRef.current) {
                canvasVideoRef.current.srcObject = null;
            }
            return;
        }

        // Background video disabled: never touch the camera.
        if (!canvasBackgroundVideoEnabled) {
            if (canvasVideoRef.current) {
                canvasVideoRef.current.srcObject = null;
            }
            return;
        }

        console.log('[Canvas Video Effect] Running - isWebClient:', isWebClient, 'deviceId:', canvasBackgroundVideoDeviceId, 'videoRelayManagerReady:', videoRelayManagerReady);

        let cancelled = false;

        const setupVideoStream = async (acquireRef = true) => {
            if (cancelled) return;

            // If no device ID is set, clean up and stop here
            if (!canvasBackgroundVideoDeviceId) {
                console.log('[Canvas Video Effect] No device ID set, skipping');
                if (canvasVideoRef.current) {
                    canvasVideoRef.current.srcObject = null;
                }
                return;
            }

            // Clean up any existing stream first (just clear the reference, don't stop tracks)
            // VideoRelayManager is responsible for managing track lifecycle
            if (canvasVideoRef.current && canvasVideoRef.current.srcObject) {
                canvasVideoRef.current.srcObject = null;
            }

            // Web client: Request video stream via WebRTC
            if (isWebClient) {
                if (!videoRelayManagerRef.current) {
                    // VideoRelayManager initializes when WebSocket connects
                    return;
                }
                console.log(`[Web Client] Requesting canvas video stream for device: ${canvasBackgroundVideoDeviceId}`);
                videoRelayManagerRef.current.requestVideoStream(canvasBackgroundVideoDeviceId, canvasStreamId, (stream) => {
                    console.log(`[Web Client] Received canvas video stream for device: ${canvasBackgroundVideoDeviceId}`);
                    canvasStreamRef.current = stream;
                    if (canvasVideoRef.current) {
                        canvasVideoRef.current.srcObject = stream;
                    }
                });
                return;
            }

            // Electron host: Get stream from VideoRelayManager (which manages device capture)
            if (videoRelayManagerRef.current) {
                console.log(`[Electron Host] Requesting canvas stream for device: ${canvasBackgroundVideoDeviceId}`);

                // Increment reference count for this device (initial acquisition only)
                if (acquireRef) {
                    videoRelayManagerRef.current.incrementDeviceRef(canvasBackgroundVideoDeviceId);
                }

                // Start broadcasting (will only capture once if not already broadcasting)
                try {
                    await videoRelayManagerRef.current.startBroadcasting(canvasBackgroundVideoDeviceId);
                } catch (error) {
                    console.error('[Electron Host] Failed to start canvas video:', error);
                    return;
                }

                // Get the stream from VideoRelayManager
                const stream = videoRelayManagerRef.current.getLocalStream(canvasBackgroundVideoDeviceId);

                if (stream && canvasVideoRef.current) {
                    canvasStreamRef.current = stream;
                    canvasVideoRef.current.srcObject = stream;
                    console.log(`[Electron Host] Set canvas video stream`);

                    // Retry once if the camera drops out (unplug/sleep).
                    stream.getVideoTracks().forEach(track => {
                        track.addEventListener('ended', () => {
                            if (cancelled || canvasRecoveryTimerRef.current) return;
                            canvasRecoveryTimerRef.current = setTimeout(() => {
                                canvasRecoveryTimerRef.current = null;
                                void setupVideoStream(false);
                            }, 1000);
                        }, { once: true });
                    });
                } else {
                    console.error(`[Electron Host] Failed to get stream for canvas device: ${canvasBackgroundVideoDeviceId}`);
                }
            }
        };

        setupVideoStream(true);

        // Reacquire when the device list changes (camera plugged back in, etc.).
        const handleCanvasDeviceChange = () => {
            void setupVideoStream(false);
        };
        if (!isWebClient && navigator.mediaDevices) {
            navigator.mediaDevices.addEventListener('devicechange', handleCanvasDeviceChange);
        }

        // Cleanup function
        return () => {
            cancelled = true;
            if (canvasRecoveryTimerRef.current) {
                clearTimeout(canvasRecoveryTimerRef.current);
                canvasRecoveryTimerRef.current = null;
            }
            if (!isWebClient && navigator.mediaDevices) {
                navigator.mediaDevices.removeEventListener('devicechange', handleCanvasDeviceChange);
            }
            canvasStreamRef.current = null;
            // Clear video element
            if (canvasVideoRef.current) {
                canvasVideoRef.current.srcObject = null;
            }

            // Cleanup WebRTC connections when device changes or component unmounts
            if (videoRelayManagerRef.current && canvasBackgroundVideoDeviceId) {
                if (isWebClient) {
                    console.log(`[Web Client] Closing canvas peer connection for device: ${canvasBackgroundVideoDeviceId}`);
                    videoRelayManagerRef.current.closePeerConnection(canvasBackgroundVideoDeviceId, canvasStreamId);
                } else {
                    console.log(`[Electron Host] Decrementing ref count for canvas device: ${canvasBackgroundVideoDeviceId}`);
                    videoRelayManagerRef.current.decrementDeviceRef(canvasBackgroundVideoDeviceId);
                }
            }
        };
    }, [canvasBackgroundVideoDeviceId, canvasBackgroundVideoEnabled, videoRelayManagerReady]);

    // Changing the ROI recreates the canvas <video>; reattach the stream.
    useEffect(() => {
        if (canvasVideoRef.current && canvasStreamRef.current && !canvasVideoRef.current.srcObject) {
            canvasVideoRef.current.srcObject = canvasStreamRef.current;
        }
    }, [canvasBackgroundVideoROI]);

    // Update scale factor when window resizes or settings change
    useEffect(() => {
        const updateScale = () => {
            if (effectiveScaleEnabled && typeof window !== 'undefined' && effectiveDesignWidth > 0) {
                setScale(window.innerWidth / effectiveDesignWidth);
            } else {
                setScale(1);
            }
        };

        updateScale();
        window.addEventListener('resize', updateScale);
        return () => window.removeEventListener('resize', updateScale);
    }, [effectiveScaleEnabled, effectiveDesignWidth]);

    // Keep canvas video crop math in sync with the viewport size.
    useEffect(() => {
        const updateViewport = () => {
            setViewportSize({ width: window.innerWidth, height: window.innerHeight });
        };
        updateViewport();
        window.addEventListener('resize', updateViewport);
        return () => window.removeEventListener('resize', updateViewport);
    }, []);

    // Forget the previous camera's dimensions when the canvas device changes.
    useEffect(() => {
        setCanvasVideoNaturalSize(null);
    }, [canvasBackgroundVideoDeviceId]);

    // Chromium device ids can change between sessions. On the host, re-link a
    // saved camera by its unique label while keeping the ROI intact.
    useEffect(() => {
        const cameraDevices = videoDevices.filter(device => device.kind !== 'ndi' && !isNdiDeviceId(device.deviceId));
        if (!isElectronPlatform() || cameraDevices.length === 0) return;

        const hasLayerWork = boxes.some(box => (box.layers || []).some(layer => {
            if (layer.type !== 'video' || !layer.deviceId) return false;
            // NDI source ids are stable (name based) — never relink them.
            if (isNdiDeviceId(layer.deviceId)) return false;
            if (!cameraDevices.some(device => device.deviceId === layer.deviceId)) {
                return !!layer.deviceLabel;
            }
            // Backfill a label for ids saved before labels existed.
            return !layer.deviceLabel;
        }));
        const canvasMatch = cameraDevices.find(device => device.deviceId === canvasBackgroundVideoDeviceId);
        const hasCanvasWork = !!canvasBackgroundVideoDeviceId && !isNdiDeviceId(canvasBackgroundVideoDeviceId) && (
            (!!canvasBackgroundVideoDeviceLabel &&
                !cameraDevices.some(device => device.deviceId === canvasBackgroundVideoDeviceId)) ||
            (!canvasBackgroundVideoDeviceLabel && !!canvasMatch)
        );

        if (!hasLayerWork && !hasCanvasWork) return;

        if (hasLayerWork) {
            setBoxes(prev => {
                let anyChanged = false;
                const next = prev.map(box => {
                    let boxChanged = false;
                    const layers = (box.layers || []).map(layer => {
                        if (layer.type !== 'video' || !layer.deviceId) return layer;
                        if (isNdiDeviceId(layer.deviceId)) return layer;
                        const current = cameraDevices.find(device => device.deviceId === layer.deviceId);

                        if (current) {
                            if (layer.deviceLabel) return layer;
                            boxChanged = true;
                            return { ...layer, deviceLabel: current.label };
                        }

                        if (!layer.deviceLabel) return layer;
                        const matches = cameraDevices.filter(device =>
                            !device.labelIsFallback && device.label === layer.deviceLabel
                        );
                        if (matches.length !== 1) return layer;

                        boxChanged = true;
                        return { ...layer, deviceId: matches[0].deviceId };
                    });

                    if (!boxChanged) return box;
                    anyChanged = true;
                    return { ...box, layers } as BoxData;
                });
                return anyChanged ? next : prev;
            });
        }

        if (hasCanvasWork) {
            if (canvasMatch && !canvasBackgroundVideoDeviceLabel) {
                setCanvasBackgroundVideoDeviceLabel(canvasMatch.label);
            } else {
                const matches = cameraDevices.filter(device =>
                    !device.labelIsFallback && device.label === canvasBackgroundVideoDeviceLabel
                );
                if (matches.length === 1) {
                    setCanvasBackgroundVideoDeviceId(matches[0].deviceId);
                }
            }
        }
    }, [boxes, videoDevices, canvasBackgroundVideoDeviceId, canvasBackgroundVideoDeviceLabel]);

    // Wrapper for setBoxesLocked that prevents changes in display mode
    const handleBoxesLockedChange = (locked: boolean) => {
        if (!isDisplayMode) {
            setBoxesLocked(locked);
        }
    };

    // Load connections from localStorage on component mount
    useEffect(() => {
        const savedConnections = localStorage.getItem(CONNECTIONS_STORAGE_KEY);
        if (savedConnections) {
            try {
                const parsed = JSON.parse(savedConnections);
                setConnections(parsed);
            } catch (error) {
                console.error('Failed to parse saved connections:', error);
            }
        }
    }, []);

    // Collect canvas variable names for fetching (memoized - otherwise a new object
    // is built on every render, because renders fire on every variable update)
    const canvasVariableNames = useMemo(() => {
        const allVariables: { [key: string]: string } = {};

        // Add canvas background color text if it exists
        if (canvasBackgroundColorText) {
            allVariables[canvasBackgroundColorText] = canvasBackgroundColorText;
        }

        // Add canvas variable colors
        if (canvasBackgroundVariableColors && Array.isArray(canvasBackgroundVariableColors)) {
            canvasBackgroundVariableColors.forEach(varColor => {
                registerConditionVariables(allVariables, varColor);
            });
        }

        return allVariables;
    }, [canvasBackgroundColorText, canvasBackgroundVariableColors]);


    // Collect all variable names from all boxes and canvas
    const allVariableNames = useMemo(() => {
        const allVariables: { [key: string]: string } = {};

        // Add canvas variable names
        Object.assign(allVariables, canvasVariableNames);

        // Add box variable names
        boxes.forEach(box => {
            // Add layer-based sources
            (box.layers || []).forEach(layer => {
                if (layer.type === 'text') {
                    if (layer.source) allVariables[layer.source] = layer.source;
                    if (layer.colorText) allVariables[layer.colorText] = layer.colorText;
                    (layer.variableColors || []).forEach(vc => registerConditionVariables(allVariables, vc));
                } else if (layer.type === 'color') {
                    if (layer.colorText) allVariables[layer.colorText] = layer.colorText;
                    (layer.variableColors || []).forEach(vc => registerConditionVariables(allVariables, vc));
                } else if (layer.type === 'image' || layer.type === 'video' || layer.type === 'url') {
                    const overlay = layer.overlay || ({} as any);
                    if (layer.type === 'image' && layer.imageSrc) allVariables[layer.imageSrc] = layer.imageSrc;
                    if (layer.type === 'url' && layer.urlSrc) allVariables[layer.urlSrc] = layer.urlSrc;
                    if (overlay.colorText) allVariables[overlay.colorText] = overlay.colorText;
                    if (overlay.sizeSource) allVariables[overlay.sizeSource] = overlay.sizeSource;
                    (overlay.variableColors || []).forEach(vc => registerConditionVariables(allVariables, vc));
                    (overlay.sizeVariableValues || []).forEach(vs => registerConditionVariables(allVariables, vs));
                }
            });

            // Add opacity and border sources
            if (box.opacitySource) allVariables[box.opacitySource] = box.opacitySource;
            if (box.borderColorText) allVariables[box.borderColorText] = box.borderColorText;

            // Add variable opacity variables
            if (box.opacityVariableValues && Array.isArray(box.opacityVariableValues)) {
                box.opacityVariableValues.forEach(varOpacity => registerConditionVariables(allVariables, varOpacity));
            }

            // Add variable border color variables
            if (box.borderVariableColors && Array.isArray(box.borderVariableColors)) {
                box.borderVariableColors.forEach(varColor => registerConditionVariables(allVariables, varColor));
            }

            // Add variable-driven numeric field sources (mask, radius, offsets,
            // font size, opacity, box frame, …)
            collectNumberSources(box).forEach(source => {
                allVariables[source] = source;
            });
        });

        // Register every individual variable reference parsed out of the collected sources,
        // so live per-variable lookups ("$(connection:name)" -> value) work for the preview.
        Object.keys(allVariables).forEach(sourceString => {
            parseVariables(sourceString).forEach(({ variable }) => {
                allVariables[`$(${variable})`] = `$(${variable})`;
            });
        });

        return allVariables;
    }, [boxes, canvasVariableNames]);

    // Detect if running in web client mode (not Electron, not native app)
    const isWebClient = isBrowserClient();

    // State for variables received via WebSocket (web clients only)
    const [receivedVariableValues, setReceivedVariableValues] = useState<{ [key: string]: string }>({});
    const [receivedVariableHtmlValues, setReceivedVariableHtmlValues] = useState<{ [key: string]: string }>({});

    // Use variable fetcher for all variables (Electron only - web clients get variables via WebSocket)
    const fetchedVariables = useVariableFetcher(
        isWebClient ? '' : companionBaseUrl, // Web clients don't fetch directly
        isWebClient ? {} : allVariableNames, // Web clients don't fetch - pass empty sources
        isWebClient ? [] : connections, // Web clients don't use connections
        refreshRateMs,
        isDragging
    );

    // Use either fetched (Electron) or received (web client) variables
    const allVariableValues = isWebClient ? receivedVariableValues : fetchedVariables.values;
    const allHtmlVariableValues = isWebClient ? receivedVariableHtmlValues : fetchedVariables.htmlValues;
    const allRawVariableValues = isWebClient ? receivedVariableValues : fetchedVariables.rawValues;

    // Broadcast variable updates to web clients (Electron only)
    useEffect(() => {
        const broadcastVariables = async () => {
            const isElectron = typeof window !== 'undefined' && (window as any).electronAPI;
            if (!isElectron) {
                return; // Only Electron app broadcasts variables
            }

            try {
                // @ts-ignore - electronAPI is available via preload script
                // Broadcast raw values so web clients can process markdown themselves
                await window.electronAPI?.webServer.updateVariables(allRawVariableValues, allHtmlVariableValues);
            } catch (error) {
                // Silently fail if web server is not available or not running
                console.debug('Variable broadcast failed:', error);
            }
        };

        broadcastVariables();
    }, [allRawVariableValues, allHtmlVariableValues]);

    // Update web server state when dashboard state changes
    useEffect(() => {
        const updateWebServer = async () => {
            const isElectron = typeof window !== 'undefined' && (window as any).electronAPI;
            if (!isElectron) {
                return; // Only Electron broadcasts to web server
            }

            try {
                const canvasSettings = {
                    canvasBackgroundColor,
                    canvasBackgroundColorText,
                    canvasBackgroundVariableColors,
                    canvasBackgroundImageOpacity,
                    canvasBackgroundImageSize,
                    canvasBackgroundImageWidth,
                    canvasBackgroundVideoEnabled,
                    canvasBackgroundVideoDeviceId,
                    canvasBackgroundVideoDeviceLabel,
                    canvasBackgroundVideoSize,
                    canvasBackgroundVideoROI,
                    refreshRateMs
                };

                // Collect all image references from dashboard state
                const imageRefs = new Set<string>();

                // Check canvas background
                if (canvasBackgroundColorText && canvasBackgroundColorText.startsWith('./src/assets/')) {
                    const filename = canvasBackgroundColorText.replace('./src/assets/', '');
                    imageRefs.add(filename);
                }

                // Check all boxes for background images (image layers)
                boxes.forEach(box => {
                    (box.layers || []).forEach(layer => {
                        if (layer.type === 'image' && layer.imageSrc && layer.imageSrc.startsWith('./src/assets/')) {
                            const filename = layer.imageSrc.replace('./src/assets/', '');
                            imageRefs.add(filename);
                        }
                    });
                });

                // Load image data for all referenced images
                const imageData: { [key: string]: string } = {};
                for (const filename of imageRefs) {
                    const data = await getImageFromDB(filename);
                    if (data) {
                        imageData[filename] = data;
                    }
                }

                const state = {
                    boxes,
                    pages,
                    canvasSettings,
                    connections,
                    companionBaseUrl,
                    variableValues: allVariableValues,
                    htmlVariableValues: allHtmlVariableValues,
                    imageData,
                    videoDevices: effectiveVideoDevices,
                    fontFamily,
                    scaleEnabled,
                    designWidth,
                    mainConnectionValid,
                    additionalConnectionValidities,
                    animationSettings: {
                        textAnimation,
                        backgroundImageAnimation,
                        colorAnimation,
                        animationDuration
                    },
                    isLicensed
                };

                // @ts-ignore - electronAPI is available via preload script
                await window.electronAPI?.webServer.updateState(state);
            } catch (error) {
                // Silently fail if web server is not available or not running
                console.debug('Web server update failed:', error);
            }
        };

        updateWebServer();
    }, [boxes, pages, canvasBackgroundColor, canvasBackgroundColorText, canvasBackgroundVariableColors, canvasBackgroundImageOpacity, canvasBackgroundImageSize, canvasBackgroundImageWidth, canvasBackgroundVideoEnabled, canvasBackgroundVideoDeviceId, canvasBackgroundVideoDeviceLabel, canvasBackgroundVideoSize, canvasBackgroundVideoROI, refreshRateMs, connections, companionBaseUrl, effectiveVideoDevices, fontFamily, scaleEnabled, designWidth, mainConnectionValid, additionalConnectionValidities, textAnimation, backgroundImageAnimation, colorAnimation, animationDuration, isLicensed]);


    // WebSocket sync for full app server (when running in browser)
    useEffect(() => {
        const isElectron = typeof window !== 'undefined' && (window as any).electronAPI;
        const isCapacitor = Capacitor.isNativePlatform();
        // If running in Electron, listen for state changes from browser clients
        if (isElectron) {
            (window as any).electronAPI.onSyncStateFromBrowser(async (stateData: any) => {

                // Don't update while dragging - prevents flicker from echoed updates
                if ((window as any).isDraggingBox) {
                    return;
                }

                // Set flag to prevent sending this update back
                // Use a timestamp to batch all state updates from this message
                const batchId = Date.now();
                (window as any).isReceivingUpdate = batchId;

                // Update all state from incoming browser data
                if (stateData.boxes) {
                    setBoxes(stateData.boxes);
                    localStorage.setItem(STORAGE_KEY, JSON.stringify(stateData.boxes));
                }

                if (stateData.animationSettings) {
                    const as = stateData.animationSettings;
                    if (as.textAnimation !== undefined) setTextAnimation(as.textAnimation);
                    if (as.backgroundImageAnimation !== undefined) setBackgroundImageAnimation(as.backgroundImageAnimation);
                    if (as.colorAnimation !== undefined) setColorAnimation(as.colorAnimation);
                    if (as.animationDuration !== undefined) setAnimationDuration(as.animationDuration);
                    localStorage.setItem(ANIMATION_STORAGE_KEY, JSON.stringify(stateData.animationSettings));
                }

                if (stateData.pages) {
                    const nextPages = sanitizePages(stateData.pages);
                    setPages(nextPages);
                    localStorage.setItem(PAGES_STORAGE_KEY, JSON.stringify(nextPages));
                }

                if (stateData.canvasSettings) {
                    const cs = stateData.canvasSettings;
                    if (cs.canvasBackgroundColor !== undefined) setCanvasBackgroundColor(cs.canvasBackgroundColor);
                    if (cs.canvasBackgroundColorText !== undefined) setCanvasBackgroundColorText(cs.canvasBackgroundColorText);
                    if (cs.canvasBackgroundVariableColors !== undefined) setCanvasBackgroundVariableColors(migrateVariableConditions(cs.canvasBackgroundVariableColors));
                    if (cs.canvasBackgroundImageOpacity !== undefined) setCanvasBackgroundImageOpacity(cs.canvasBackgroundImageOpacity);
                    if (cs.canvasBackgroundImageSize !== undefined) setCanvasBackgroundImageSize(cs.canvasBackgroundImageSize);
                    if (cs.canvasBackgroundImageWidth !== undefined) setCanvasBackgroundImageWidth(cs.canvasBackgroundImageWidth);
                    if (cs.canvasBackgroundVideoEnabled !== undefined) setCanvasBackgroundVideoEnabled(!!cs.canvasBackgroundVideoEnabled);
                    if (cs.canvasBackgroundVideoDeviceId !== undefined) {
                        setCanvasBackgroundVideoDeviceId(cs.canvasBackgroundVideoDeviceId);
                        setCanvasBackgroundVideoDeviceLabel(cs.canvasBackgroundVideoDeviceLabel || undefined);
                    }
                    if (cs.canvasBackgroundVideoSize !== undefined) setCanvasBackgroundVideoSize(cs.canvasBackgroundVideoSize);
                    if (cs.canvasBackgroundVideoROI !== undefined) setCanvasBackgroundVideoROI(cs.canvasBackgroundVideoROI);
                    if (cs.refreshRateMs !== undefined) setRefreshRateMs(cs.refreshRateMs);
                    localStorage.setItem(CANVAS_STORAGE_KEY, JSON.stringify(cs));
                }

                if (stateData.connections) {
                    setConnections(stateData.connections);
                    localStorage.setItem(CONNECTIONS_STORAGE_KEY, JSON.stringify(stateData.connections));
                }

                if (stateData.companionBaseUrl !== undefined) {
                    setCompanionBaseUrl(stateData.companionBaseUrl);
                    localStorage.setItem('companion_connection_url', stateData.companionBaseUrl);
                }

                if (stateData.fontFamily !== undefined) {
                    setFontFamily(stateData.fontFamily);
                    localStorage.setItem(FONT_STORAGE_KEY, stateData.fontFamily);
                    document.documentElement.style.setProperty('--box-font-family', `"${stateData.fontFamily}", system-ui, Avenir, Helvetica, Arial, sans-serif`);
                }

                // Store image data in IndexedDB
                if (stateData.imageData) {
                    for (const [filename, data] of Object.entries(stateData.imageData)) {
                        if (typeof data === 'string') {
                            await storeImageInDB(filename, data);
                        }
                    }
                }

                if (stateData.scaleEnabled !== undefined) {
                    setScaleEnabled(stateData.scaleEnabled);
                    localStorage.setItem(SCALE_ENABLED_KEY, stateData.scaleEnabled.toString());
                }

                if (stateData.designWidth !== undefined) {
                    setDesignWidth(stateData.designWidth);
                    localStorage.setItem(DESIGN_WIDTH_KEY, stateData.designWidth.toString());
                }

                // Clear the receiving flag after a short delay to ensure all state updates are processed
                setTimeout(() => {
                    if ((window as any).isReceivingUpdate === batchId) {
                        (window as any).isReceivingUpdate = false;
                    }
                }, 100);
            });
        }

        // If running in browser (not Electron and not Capacitor), connect to WebSocket
        if (!isElectron && !isCapacitor) {

            const connectWebSocket = () => {
                // Close existing WebSocket if it exists
                if (webSocketRef.current && webSocketRef.current.readyState !== WebSocket.CLOSED) {
                    webSocketRef.current.close();
                }

                const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
                // Include the current path so server knows if this is /control or read-only
                const path = window.location.pathname.startsWith('/control') ? '/control' : '/';
                const wsUrl = `${protocol}//${window.location.host}${path}`;

                const ws = new WebSocket(wsUrl);
                webSocketRef.current = ws;

                ws.onopen = () => {
                    setIsConnected(true);

                    // Initialize VideoRelayManager for web clients
                    if (!videoRelayManagerRef.current) {
                        videoRelayManagerRef.current = new VideoRelayManager(false); // false = web client
                    }
                    videoRelayManagerRef.current.setWebSocket(ws);
                    setVideoRelayManagerReady(true); // Trigger re-render of Box components

                    // Clear reconnect interval if it exists
                    if (reconnectIntervalRef.current) {
                        clearInterval(reconnectIntervalRef.current);
                        reconnectIntervalRef.current = null;
                    }
                };

                ws.onmessage = async (event) => {
                    try {
                        const message = JSON.parse(event.data);

                        if (message.type === 'variableUpdate' && message.data) {
                            // Receive variable updates from Electron app
                            const { variableValues, variableHtmlValues } = message.data;
                            setReceivedVariableValues(variableValues);
                            setReceivedVariableHtmlValues(variableHtmlValues);
                            return;
                        }

                        if (message.type === 'stateUpdate' && message.data) {
                            const data = message.data;

                            // If user is actively dragging, ignore incoming updates completely
                            if ((window as any).isDraggingBox) {
                                return;
                            }

                            // Mark that we've received initial state
                            hasReceivedInitialStateRef.current = true;

                            // Set flag to prevent sending this update back
                            // Use a timestamp to batch all state updates from this message
                            const batchId = Date.now();
                            (window as any).isReceivingUpdate = batchId;

                            // Update boxes
                            if (data.boxes) {
                                setBoxes(data.boxes);
                                localStorage.setItem(STORAGE_KEY, JSON.stringify(data.boxes));
                            }

                            // Update pages
                            if (data.pages) {
                                const nextPages = sanitizePages(data.pages);
                                setPages(nextPages);
                                localStorage.setItem(PAGES_STORAGE_KEY, JSON.stringify(nextPages));
                            }

                            // Update canvas settings
                            if (data.canvasSettings) {
                                const cs = data.canvasSettings;
                                if (cs.canvasBackgroundColor !== undefined) setCanvasBackgroundColor(cs.canvasBackgroundColor);
                                if (cs.canvasBackgroundColorText !== undefined) setCanvasBackgroundColorText(cs.canvasBackgroundColorText);
                                if (cs.canvasBackgroundVariableColors !== undefined) setCanvasBackgroundVariableColors(migrateVariableConditions(cs.canvasBackgroundVariableColors));
                                if (cs.canvasBackgroundImageOpacity !== undefined) setCanvasBackgroundImageOpacity(cs.canvasBackgroundImageOpacity);
                                if (cs.canvasBackgroundImageSize !== undefined) setCanvasBackgroundImageSize(cs.canvasBackgroundImageSize);
                                if (cs.canvasBackgroundImageWidth !== undefined) setCanvasBackgroundImageWidth(cs.canvasBackgroundImageWidth);
                                if (cs.canvasBackgroundVideoEnabled !== undefined) setCanvasBackgroundVideoEnabled(!!cs.canvasBackgroundVideoEnabled);
                                if (cs.canvasBackgroundVideoDeviceId !== undefined) {
                        setCanvasBackgroundVideoDeviceId(cs.canvasBackgroundVideoDeviceId);
                        setCanvasBackgroundVideoDeviceLabel(cs.canvasBackgroundVideoDeviceLabel || undefined);
                    }
                                if (cs.canvasBackgroundVideoSize !== undefined) setCanvasBackgroundVideoSize(cs.canvasBackgroundVideoSize);
                                if (cs.canvasBackgroundVideoROI !== undefined) setCanvasBackgroundVideoROI(cs.canvasBackgroundVideoROI);
                                if (cs.refreshRateMs !== undefined) setRefreshRateMs(cs.refreshRateMs);
                                localStorage.setItem(CANVAS_STORAGE_KEY, JSON.stringify(cs));
                            }

                            // Update connections (web clients don't save to localStorage - they're just remote views)
                            if (data.connections) {
                                setConnections(data.connections);
                            }

                            // Update companion base URL (web clients don't save to localStorage - they're just remote views)
                            if (data.companionBaseUrl !== undefined) {
                                setCompanionBaseUrl(data.companionBaseUrl);
                            }

                            // Update font family (web clients don't save to localStorage - they're just remote views)
                            if (data.fontFamily !== undefined) {
                                setFontFamily(data.fontFamily);
                                document.documentElement.style.setProperty('--box-font-family', `"${data.fontFamily}", system-ui, Avenir, Helvetica, Arial, sans-serif`);
                                injectWebClientFontFace(data.fontFamily);
                            }

                            // Store image data in IndexedDB
                            if (data.imageData) {
                                for (const [filename, imageData] of Object.entries(data.imageData)) {
                                    if (typeof imageData === 'string') {
                                        await storeImageInDB(filename, imageData);
                                    }
                                }
                            }

                            // Update scaling settings
                            if (data.scaleEnabled !== undefined) {
                                setScaleEnabled(data.scaleEnabled);
                                localStorage.setItem(SCALE_ENABLED_KEY, data.scaleEnabled.toString());
                            }

                            if (data.designWidth !== undefined) {
                                setDesignWidth(data.designWidth);
                                localStorage.setItem(DESIGN_WIDTH_KEY, data.designWidth.toString());
                            }

                            // Update variable values (initial state)
                            if (data.variableValues) {
                                setReceivedVariableValues(data.variableValues);
                            }
                            if (data.htmlVariableValues) {
                                setReceivedVariableHtmlValues(data.htmlVariableValues);
                            }

                            // Update connection validities
                            if (data.mainConnectionValid !== undefined) {
                                setMainConnectionValid(data.mainConnectionValid);
                            }
                            if (data.additionalConnectionValidities) {
                                setAdditionalConnectionValidities(data.additionalConnectionValidities);
                            }

                            // Video inputs are owned by the host — mirror its device list.
                            if (data.videoDevices) {
                                setSyncedVideoDevices(data.videoDevices);
                            }

                            // Update license state (web clients are read-only views — do not write to localStorage)
                            if (data.isLicensed !== undefined) {
                                setIsLicensed(data.isLicensed);
                            }

                            // Update animation settings (web clients don't save to localStorage - they're remote views)
                            if (data.animationSettings) {
                                const as = data.animationSettings;
                                if (as.textAnimation !== undefined) setTextAnimation(as.textAnimation);
                                if (as.backgroundImageAnimation !== undefined) setBackgroundImageAnimation(as.backgroundImageAnimation);
                                if (as.colorAnimation !== undefined) setColorAnimation(as.colorAnimation);
                                if (as.animationDuration !== undefined) setAnimationDuration(as.animationDuration);
                            }

                            // Clear the receiving flag after a short delay to ensure all state updates are processed
                            setTimeout(() => {
                                if ((window as any).isReceivingUpdate === batchId) {
                                    (window as any).isReceivingUpdate = false;
                                }
                            }, 100);
                        }
                    } catch (error) {
                        console.error('❌ Error processing WebSocket message:', error);
                    }
                };

                ws.onerror = (error) => {
                    console.error('❌ WebSocket error:', error);
                    setIsConnected(false);
                };

                ws.onclose = () => {
                    setIsConnected(false);

                    // Start reconnection attempts
                    if (!reconnectIntervalRef.current) {
                        reconnectIntervalRef.current = setInterval(() => {
                            connectWebSocket();
                        }, 3000);
                    }
                };

                // Store WebSocket instance for sending changes (also accessible via ref)
                (window as any).fullAppServerWS = ws;
            };

            connectWebSocket();

            return () => {
                if (reconnectIntervalRef.current) {
                    clearInterval(reconnectIntervalRef.current);
                    reconnectIntervalRef.current = null;
                }
                if (webSocketRef.current && webSocketRef.current.readyState === WebSocket.OPEN) {
                    webSocketRef.current.close();
                }
                webSocketRef.current = null;
                // Cleanup video relay manager
                if (videoRelayManagerRef.current) {
                    videoRelayManagerRef.current.cleanup();
                    videoRelayManagerRef.current = null;
                }
            };
        } else if (isElectron) {
            // Initialize VideoRelayManager for Electron host
            videoRelayManagerRef.current = new VideoRelayManager(true); // true = Electron host
            videoRelayManagerRef.current.setExternalStreamProvider({
                has: (deviceId: string) => isNdiDeviceId(deviceId),
                acquire: (deviceId: string) => ndiInputManager.acquire(deviceId),
                release: (deviceId: string) => ndiInputManager.release(deviceId),
            });
            videoRelayManagerRef.current.setupElectronHostSignaling();
            setVideoRelayManagerReady(true); // Trigger re-render of Box components
        }
    }, []);

    // Electron host: a web client asked us to enumerate video devices (so its
    // camera picker can list the host's cameras). The permission prompt, when
    // still needed, appears on this machine.
    useEffect(() => {
        const api = (window as any).electronAPI;
        if (!api?.onRequestVideoDevices) return;

        const handler = api.onRequestVideoDevices(() => {
            refreshVideoDevices();
        });

        return () => {
            api.offRequestVideoDevices?.(handler);
        };
    }, [refreshVideoDevices]);

    // Electron host: web views relay Companion button presses here so the host
    // can perform the POST (browsers often can't reach Companion directly).
    useEffect(() => {
        const api = (window as any).electronAPI;
        if (!api?.onCompanionButtonPress) return;

        const handler = api.onCompanionButtonPress((data: { boxId?: string }) => {
            const boxId = data?.boxId;
            if (!boxId) return;

            const {
                boxes: currentBoxes,
                connections: currentConnections,
                companionBaseUrl: currentBaseUrl,
            } = companionPressStateRef.current;

            const box = currentBoxes.find(b => b.id === boxId);
            if (!box) {
                console.warn('Received Companion button press for unknown box:', boxId);
                return;
            }

            void pressCompanionButton(box, currentBaseUrl, currentConnections);
        });

        return () => {
            api.offCompanionButtonPress?.(handler);
        };
    }, []);

    // Send state changes from browser to Electron via WebSocket
    useEffect(() => {
        const isElectron = typeof window !== 'undefined' && (window as any).electronAPI;

        // Don't send while dragging
        if (isDragging) {
            return;
        }

        // Don't send until we've received initial state from Electron (prevents sending stale values on connect)
        if (!isElectron && !hasReceivedInitialStateRef.current) {
            return;
        }

        // Don't echo back updates we just received from Electron
        if (!isElectron && (window as any).isReceivingUpdate) {
            return;
        }

        if (!isElectron && (window as any).fullAppServerWS) {
            const ws = (window as any).fullAppServerWS;

            if (ws.readyState === WebSocket.OPEN) {
                const stateData = {
                    boxes,
                    pages,
                    canvasSettings: {
                        canvasBackgroundColor,
                        canvasBackgroundColorText,
                        canvasBackgroundVariableColors,
                        canvasBackgroundImageOpacity,
                        canvasBackgroundImageSize,
                        canvasBackgroundImageWidth,
                        canvasBackgroundVideoEnabled,
                        canvasBackgroundVideoDeviceId,
                        canvasBackgroundVideoDeviceLabel,
                        canvasBackgroundVideoSize,
                        canvasBackgroundVideoROI,
                        refreshRateMs
                    },
                    connections,
                    companionBaseUrl,
                    fontFamily,
                    scaleEnabled,
                    designWidth,
                    animationSettings: {
                        textAnimation,
                        backgroundImageAnimation,
                        colorAnimation,
                        animationDuration
                    }
                };

                ws.send(JSON.stringify({
                    type: 'stateChange',
                    data: stateData
                }));
            }
        }
    }, [boxes, pages, canvasBackgroundColor, canvasBackgroundColorText, canvasBackgroundVariableColors, canvasBackgroundImageOpacity, canvasBackgroundImageSize, canvasBackgroundImageWidth, canvasBackgroundVideoEnabled, canvasBackgroundVideoDeviceId, canvasBackgroundVideoDeviceLabel, canvasBackgroundVideoSize, canvasBackgroundVideoROI, refreshRateMs, connections, companionBaseUrl, fontFamily, scaleEnabled, designWidth, textAnimation, backgroundImageAnimation, colorAnimation, animationDuration, isDragging]);

    // Canvas color resolution function (same as Box component)
    const resolveCanvasColor = (variableColors: VariableColor[], colorText: string, fallbackColor: string) => {
        // 1. Check variable colors first - find first matching variable that evaluates to true
        if (variableColors && Array.isArray(variableColors)) {
            for (const varColor of variableColors) {
                if (varColor && varColor.variable && varColor.value) {
                    const leftValue = resolveOperand(varColor.variable, allVariableValues);
                    const rightValue = resolveOperand(varColor.value, allVariableValues);
                    if (evaluateComparison(leftValue, varColor.operator, rightValue)) {
                        return varColor.color;
                    }
                }
            }
        }

        // 2. If no variable colors match, check if colorText has a value
        if (colorText && colorText.trim()) {
            return allVariableValues[colorText] || colorText;
        }

        // 3. Fall back to the picker color
        return fallbackColor;
    };

    // Calculate the actual canvas background color
    const actualCanvasBackgroundColor = resolveCanvasColor(
        canvasBackgroundVariableColors,
        canvasBackgroundColorText,
        canvasBackgroundColor
    );

    // Check if the resolved color is an image (http/https URL, data URL, or ends with image extensions)
    const isImageUrl = (value: string) => {
        if (!value || typeof value !== 'string') return false;
        try {
            // Check for HTTP URLs
            if (value.startsWith('http://') || value.startsWith('https://')) return true;
            // Check for base64 data URLs
            if (value.startsWith('data:image/')) return true;
            // Check for image extensions
            return /\.(jpg|jpeg|png|gif|webp|svg|bmp)$/i.test(value);
        } catch (error) {
            console.error('Error in isImageUrl:', error);
            return false;
        }
    };

    // State for loaded background image
    const [loadedBackgroundImage, setLoadedBackgroundImage] = useState<string | null>(null);

    // IndexedDB helper functions for App.tsx
    const storeImageInDB = async (filename: string, base64Data: string): Promise<void> => {
        const request = indexedDB.open('CompanionDashboardImages', 3);
        return new Promise((resolve, reject) => {
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const transaction = db.transaction(['images'], 'readwrite');
                const store = transaction.objectStore('images');
                const imageData = { id: filename, data: base64Data };
                store.put(imageData);
                transaction.oncomplete = () => resolve();
                transaction.onerror = () => reject(transaction.error);
            };
            request.onupgradeneeded = (event) => {
                const db = (event.target as IDBOpenDBRequest).result;
                if (!db.objectStoreNames.contains('images')) {
                    db.createObjectStore('images', { keyPath: 'id' });
                }
            };
        });
    };

    const getImageFromDB = async (filename: string): Promise<string | null> => {
        try {
            const request = indexedDB.open('CompanionDashboardImages', 3);
            return new Promise((resolve) => {
                request.onerror = () => resolve(null); // Gracefully handle errors
                request.onsuccess = () => {
                    const db = request.result;
                    // Check if object store exists
                    if (!db.objectStoreNames.contains('images')) {
                        resolve(null);
                        return;
                    }

                    try {
                        const transaction = db.transaction(['images'], 'readonly');
                        const store = transaction.objectStore('images');
                        const getRequest = store.get(filename);

                        getRequest.onerror = () => resolve(null);
                        getRequest.onsuccess = () => {
                            const result = getRequest.result;
                            resolve(result ? result.data : null);
                        };
                    } catch (transactionError) {
                        console.error('IndexedDB transaction error:', transactionError);
                        resolve(null);
                    }
                };
                request.onupgradeneeded = (event) => {
                    const db = (event.target as IDBOpenDBRequest).result;
                    if (!db.objectStoreNames.contains('images')) {
                        db.createObjectStore('images', { keyPath: 'id' });
                    }
                };
            });
        } catch (error) {
            console.error('IndexedDB error:', error);
            return null;
        }
    };

    // Effect to load background image from IndexedDB when needed
    useEffect(() => {
        const loadBackgroundImage = async () => {
            if (actualCanvasBackgroundColor && typeof actualCanvasBackgroundColor === 'string' && actualCanvasBackgroundColor.startsWith('./src/assets/background_')) {
                const filename = actualCanvasBackgroundColor.split('/').pop();
                if (filename) {
                    // Try IndexedDB first
                    let cachedBase64 = await getImageFromDB(filename);
                    // Fallback to localStorage
                    if (!cachedBase64) {
                        cachedBase64 = localStorage.getItem(`window_${windowId}_cached_bg_${filename}`);
                    }
                    setLoadedBackgroundImage(cachedBase64);
                }
            } else {
                setLoadedBackgroundImage(null);
            }
        };

        loadBackgroundImage();
    }, [actualCanvasBackgroundColor]);

    // Generate background style with layered backgrounds
    const getCanvasBackgroundStyle = () => {
        const baseColor = resolveCanvasColor(
            canvasBackgroundVariableColors,
            canvasBackgroundColorText,
            canvasBackgroundColor
        );

        const opacity = canvasBackgroundImageOpacity / 100;

        // Determine background-size based on sizing mode
        let backgroundSize: string;
        let backgroundPosition: string;

        if (canvasBackgroundImageSize === 'cover') {
            backgroundSize = 'cover';
            backgroundPosition = 'center';
        } else if (canvasBackgroundImageSize === 'contain') {
            backgroundSize = 'contain';
            backgroundPosition = 'top left';
        } else { // width - apply scale factor if scaling is enabled
            const scaledWidth = effectiveScaleEnabled ? canvasBackgroundImageWidth * scale : canvasBackgroundImageWidth;
            backgroundSize = `${scaledWidth}px auto`;
            backgroundPosition = 'top left';
        }

        // Check if the resolved background color is actually an image URL
        if (isImageUrl(actualCanvasBackgroundColor)) {
            let imageUrl = actualCanvasBackgroundColor;

            // Check if this is a cached image reference and we have loaded data
            if (actualCanvasBackgroundColor && typeof actualCanvasBackgroundColor === 'string' && actualCanvasBackgroundColor.startsWith('./src/assets/background_') && loadedBackgroundImage) {
                imageUrl = loadedBackgroundImage;
            }

            return {
                backgroundColor: canvasBackgroundColor, // Always use the solid color picker value as base
                position: 'relative' as const,
                '--canvas-background-image': `url("${imageUrl}")`,
                '--canvas-background-opacity': opacity,
                '--canvas-background-size': backgroundSize,
                '--canvas-background-position': backgroundPosition
            };
        }

        // If there's a manually uploaded background image, use it
        if (loadedBackgroundImage && typeof loadedBackgroundImage === 'string') {
            return {
                backgroundColor: canvasBackgroundColor, // Always use the solid color picker value as base
                position: 'relative' as const,
                '--canvas-background-image': `url(${loadedBackgroundImage})`,
                '--canvas-background-opacity': opacity,
                '--canvas-background-size': backgroundSize,
                '--canvas-background-position': backgroundPosition
            };
        }

        return {
            backgroundColor: baseColor
        };
    };

    const createNewBox = () => {
        setBoxes((prev) => [...prev, buildDefaultBox(30, 60, currentPageId)]);
    };


    // Handle find and replace
    const handleFindReplace = (findText: string, replaceText: string, targetBoxIds: string[]) => {
        setBoxes(prev => prev.map(box => {
            if (!targetBoxIds.includes(box.id)) return box;

            // Create a copy of the box to modify
            const updatedBox = { ...box };

            // Helper function to replace text in a string
            const replaceInString = (str: string | undefined): string => {
                if (!str) return '';
                return str.split(findText).join(replaceText);
            };

            const replaceConditions = (arr?: any[]) =>
                (arr || []).map((c: any) => ({
                    ...c,
                    variable: replaceInString(c.variable),
                    value: replaceInString(c.value)
                }));

            // Replace in all layers
            updatedBox.layers = (box.layers || []).map(layer => {
                if (layer.type === 'text') {
                    return {
                        ...layer,
                        source: replaceInString(layer.source),
                        colorText: replaceInString(layer.colorText),
                        variableColors: replaceConditions(layer.variableColors),
                    };
                }
                if (layer.type === 'color') {
                    return {
                        ...layer,
                        colorText: replaceInString(layer.colorText),
                        variableColors: replaceConditions(layer.variableColors),
                    };
                }
                // Image, video, and URL layers (overlay-based)
                const overlay = layer.overlay;
                return {
                    ...layer,
                    ...(layer.type === 'image' ? { imageSrc: replaceInString(layer.imageSrc) } : {}),
                    ...(layer.type === 'url' ? { urlSrc: replaceInString(layer.urlSrc) } : {}),
                    overlay: {
                        ...overlay,
                        colorText: replaceInString(overlay.colorText),
                        sizeSource: replaceInString(overlay.sizeSource),
                        variableColors: replaceConditions(overlay.variableColors),
                        sizeVariableValues: replaceConditions(overlay.sizeVariableValues),
                    },
                };
            });

            // Box-level sources
            updatedBox.opacitySource = replaceInString(box.opacitySource);
            updatedBox.borderColorText = replaceInString(box.borderColorText);
            updatedBox.borderVariableColors = replaceConditions(box.borderVariableColors);
            updatedBox.opacityVariableValues = replaceConditions(box.opacityVariableValues);

            return updatedBox;
        }));
    };

    // Handle keyboard shortcuts
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            // Open find and replace with Cmd+Shift+F (Mac) or Ctrl+Shift+F (Windows/Linux)
            if (event.key === 'f' && (event.metaKey || event.ctrlKey) && event.shiftKey) {
                event.preventDefault();
                setFindReplaceModalOpen(true);
            }
            // Don't process other shortcuts if find/replace modal is open
            else if (findReplaceModalOpen) {
                return;
            }
            // Cut / copy / paste selected boxes (in-app clipboard, works across pages)
            else if ((event.metaKey || event.ctrlKey) && !event.shiftKey && ['c', 'x', 'v'].includes(event.key.toLowerCase())) {
                const target = event.target as HTMLElement | null;
                const isTextEditing = !!target && (
                    target.isContentEditable ||
                    target.tagName === 'INPUT' ||
                    target.tagName === 'TEXTAREA' ||
                    target.tagName === 'SELECT'
                );
                // Let the browser handle native copy/paste while editing text.
                if (isTextEditing) return;

                const key = event.key.toLowerCase();

                if (key === 'c') {
                    if (selectedBoxIds.length === 0) return;
                    event.preventDefault();
                    copySelectedBoxes();
                    return;
                }

                if (key === 'x') {
                    if (selectedBoxIds.length === 0 || isDisplayMode || boxesLocked) return;
                    event.preventDefault();
                    cutSelectedBoxes();
                    return;
                }

                // Paste into the currently visible page
                if (isDisplayMode || boxesLocked) return;
                if (boxClipboardRef.current.length === 0) return;
                event.preventDefault();
                pasteBoxes();
            }
            // Duplicate selected boxes with Cmd+D (Mac) or Ctrl+D (Windows/Linux)
            else if (event.key === 'd' && (event.metaKey || event.ctrlKey) && selectedBoxIds.length > 0) {
                event.preventDefault();
                event.stopPropagation();

                const duplicatedBoxes = boxes
                    .filter(b => selectedBoxIds.includes(b.id))
                    .map(box => cloneBoxForPage(box, box.pageId));

                setBoxes(prev => [...prev, ...duplicatedBoxes]);
                // Select only the newly duplicated boxes (use setTimeout so the new boxes exist first)
                setTimeout(() => {
                    setSelectedBoxIds(duplicatedBoxes.map(b => b.id));
                }, 0);
            }
            // Delete selected boxes
            else if (selectedBoxIds.length > 0 && (event.key === 'Backspace' || event.key === 'Delete')) {
                // Prevent default behavior (like navigating back in browser)
                event.preventDefault();
                // Delete all selected boxes
                setBoxes((prev) => prev.filter((b) => !selectedBoxIds.includes(b.id)));
                setSelectedBoxIds([]);
            }
            // Clear selection with Escape
            else if (event.key === 'Escape' && selectedBoxIds.length > 0) {
                event.preventDefault();
                setSelectedBoxIds([]);
            }
            // Nudge selected boxes with arrow keys (matches modal X/Y pixel editing)
            else if (!boxesLocked && selectedBoxIds.length > 0 && (
                event.key === 'ArrowUp' ||
                event.key === 'ArrowDown' ||
                event.key === 'ArrowLeft' ||
                event.key === 'ArrowRight'
            )) {
                // Ignore when typing in form fields so arrow keys keep working for text editing
                const target = event.target as HTMLElement | null;
                if (target && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
                    return;
                }
                event.preventDefault();
                const distance = event.shiftKey ? 10 : 1;
                const deltaX = event.key === 'ArrowLeft' ? -distance : event.key === 'ArrowRight' ? distance : 0;
                const deltaY = event.key === 'ArrowUp' ? -distance : event.key === 'ArrowDown' ? distance : 0;

                setBoxes(prev => prev.map(b => {
                    if (!selectedBoxIds.includes(b.id) || isBoxTranslateDriven(b)) {
                        return b;
                    }
                    const displayPos = getDisplayPosition(b.frame.translate, b.frame.width, b.frame.height, b.anchorPoint);
                    const newDisplayPos: [number, number] = [
                        Math.round(displayPos[0] + deltaX),
                        Math.round(displayPos[1] + deltaY)
                    ];
                    return {
                        ...b,
                        frame: {
                            ...b.frame,
                            translate: getInternalPosition(newDisplayPos, b.frame.width, b.frame.height, b.anchorPoint)
                        }
                    };
                }));
            }
            // Create new box with Cmd+N (Mac) or Ctrl+N (Windows/Linux)
            else if (event.key === 'n' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                createNewBox();
            }
            // Toggle settings menu with Cmd+, (Mac) or Ctrl+, (Windows/Linux) - disabled in display mode
            else if (event.key === ',' && (event.metaKey || event.ctrlKey) && !isDisplayMode) {
                event.preventDefault();
                settingsMenuRef.current?.toggle();
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [selectedBoxIds, findReplaceModalOpen, boxes, boxesLocked, isDisplayMode, effectiveCurrentPageId]);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey) setIsModifierHeld(true);
        };
        const handleKeyUp = (e: KeyboardEvent) => {
            if (!e.metaKey && !e.ctrlKey && !e.shiftKey) setIsModifierHeld(false);
        };
        document.addEventListener('keydown', handleKeyDown);
        document.addEventListener('keyup', handleKeyUp);
        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            document.removeEventListener('keyup', handleKeyUp);
        };
    }, []);

    const canvasStyle = getCanvasBackgroundStyle();
    const hasBackgroundImage = isImageUrl(actualCanvasBackgroundColor) || (loadedBackgroundImage && typeof loadedBackgroundImage === 'string');

    // Boxes that can participate in group drag/resize. Variable-driven geometry
    // stays selected but is excluded — the variables own those values.
    const groupMoveableBoxes = selectedBoxIds
        .map(id => boxes.find(b => b.id === id))
        .filter((b): b is BoxData => !!b && !isBoxGeometryDriven(b));

    // Check if we're running in browser (for disconnection overlay)
    // Show overlay when running in browser (both / and /control) and disconnected
    const isElectron = typeof window !== 'undefined' && (window as any).electronAPI;
    const isCapacitorPlatform = Capacitor.isNativePlatform();
    const showDisconnectOverlay = !isElectron && !isCapacitorPlatform && !isConnected && !isNdiOutputMode;

    return (
        <div
            className={`canvas-container ${hasBackgroundImage ? 'has-background-image' : ''}`}
            style={{
                minHeight: '100vh',
                width: '100%',
                ...canvasStyle
            }}>
            {!isNdiOutputMode && <TitleBar />}

            {/* Canvas background video */}
            {!isNative() && canvasBackgroundVideoEnabled && canvasBackgroundVideoDeviceId && (() => {
                const roi = canvasBackgroundVideoROI;

                const handleLoadedMetadata = (event: React.SyntheticEvent<HTMLVideoElement>) => {
                    const video = event.currentTarget;
                    if (video.videoWidth > 0 && video.videoHeight > 0) {
                        setCanvasVideoNaturalSize({ width: video.videoWidth, height: video.videoHeight });
                    }
                };

                if (!roi) {
                    // No ROI - simple case, use objectFit directly
                    return (
                        <video
                            ref={canvasVideoRef}
                            autoPlay
                            playsInline
                            muted
                            onLoadedMetadata={handleLoadedMetadata}
                            style={{
                                position: 'fixed',
                                top: 0,
                                left: 0,
                                width: '100vw',
                                height: '100vh',
                                objectFit: canvasBackgroundVideoSize || 'cover',
                                pointerEvents: 'none',
                                zIndex: 0
                            }}
                        />
                    );
                }

                const crop = computeRoiCropLayout(
                    viewportSize.width,
                    viewportSize.height,
                    canvasVideoNaturalSize?.width ?? 1920,
                    canvasVideoNaturalSize?.height ?? 1080,
                    roi,
                    canvasBackgroundVideoSize || 'cover'
                );

                return (
                    <div style={{
                        position: 'fixed',
                        top: 0,
                        left: 0,
                        width: '100vw',
                        height: '100vh',
                        pointerEvents: 'none',
                        zIndex: 0
                    }}>
                        <div style={{
                            position: 'absolute',
                            left: `${crop.left}%`,
                            top: `${crop.top}%`,
                            width: `${crop.width}%`,
                            height: `${crop.height}%`,
                            overflow: 'hidden',
                            pointerEvents: 'none'
                        }}>
                            <video
                                ref={canvasVideoRef}
                                autoPlay
                                playsInline
                                muted
                                onLoadedMetadata={handleLoadedMetadata}
                                style={{
                                    position: 'absolute',
                                    width: `${100 / roi.width * 100}%`,
                                    height: `${100 / roi.height * 100}%`,
                                    left: `${-roi.x / roi.width * 100}%`,
                                    top: `${-roi.y / roi.height * 100}%`,
                                    objectFit: 'fill',
                                    pointerEvents: 'none'
                                }}
                            />
                        </div>
                    </div>
                );
            })()}

            {/* Disconnection overlay - shown when running in browser and disconnected */}
            {showDisconnectOverlay && (
                <div style={{
                    position: 'fixed',
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    backgroundColor: 'rgba(0, 0, 0, 0.95)',
                    backdropFilter: 'blur(10px)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    zIndex: 10000,
                    pointerEvents: 'all'
                }}>
                    <div style={{
                        backgroundColor: '#262626',
                        border: '2px solid #61BAFA',
                        borderRadius: '12px',
                        padding: '40px 60px',
                        maxWidth: '500px',
                        textAlign: 'center',
                        boxShadow: '0 8px 32px rgba(97, 186, 250, 0.2)',
                        fontFamily: '"Work Sans", system-ui, Avenir, Helvetica, Arial, sans-serif'
                    }}>
                        <h2 style={{
                            color: '#61BAFA',
                            margin: '0 0 20px 0',
                            fontSize: '28px',
                            fontWeight: '700',
                            letterSpacing: '0.5px',
                            textTransform: 'uppercase'
                        }}>Connection Lost</h2>
                        <p style={{
                            color: '#61BAFA',
                            margin: 0,
                            fontSize: '14px',
                            opacity: 0.8,
                            textTransform: 'uppercase'
                        }}>
                            Attempting to reconnect...
                        </p>
                    </div>
                </div>
            )}

            <FindReplaceModal
                isOpen={findReplaceModalOpen}
                onClose={() => setFindReplaceModalOpen(false)}
                boxes={boxes}
                selectedBoxIds={selectedBoxIds}
                onReplace={handleFindReplace}
            />

            {licensingModalOpen && (
                <LicensingModal
                    onClose={() => setLicensingModalOpen(false)}
                    skipCountdown={licensingModalSkipCountdown}
                />
            )}

            <SettingsMenu
                ref={settingsMenuRef}
                onNewBox={createNewBox}
                connectionUrl={companionBaseUrl}
                onConnectionUrlChange={setCompanionBaseUrl}
                onConnectionsChange={setConnections}
                mainConnectionValid={mainConnectionValid}
                onMainConnectionValidChange={setMainConnectionValid}
                additionalConnectionValidities={additionalConnectionValidities}
                onAdditionalConnectionValiditiesChange={setAdditionalConnectionValidities}
                onConfigRestore={handleConfigRestore}
                onDeleteAllBoxes={deleteAllBoxes}
                canvasBackgroundColor={canvasBackgroundColor}
                canvasBackgroundColorText={canvasBackgroundColorText}
                canvasBackgroundVariableColors={canvasBackgroundVariableColors}
                onCanvasBackgroundColorChange={setCanvasBackgroundColor}
                onCanvasBackgroundColorTextChange={setCanvasBackgroundColorText}
                onCanvasBackgroundVariableColorsChange={setCanvasBackgroundVariableColors}
                canvasBackgroundImageOpacity={canvasBackgroundImageOpacity}
                onCanvasBackgroundImageOpacityChange={setCanvasBackgroundImageOpacity}
                canvasBackgroundImageSize={canvasBackgroundImageSize}
                onCanvasBackgroundImageSizeChange={setCanvasBackgroundImageSize}
                canvasBackgroundImageWidth={canvasBackgroundImageWidth}
                onCanvasBackgroundImageWidthChange={setCanvasBackgroundImageWidth}
                canvasBackgroundVideoEnabled={canvasBackgroundVideoEnabled}
                onCanvasBackgroundVideoEnabledChange={setCanvasBackgroundVideoEnabled}
                canvasBackgroundVideoDeviceId={canvasBackgroundVideoDeviceId}
                onCanvasBackgroundVideoDeviceIdChange={setCanvasBackgroundVideoDeviceId}
                canvasBackgroundVideoDeviceLabel={canvasBackgroundVideoDeviceLabel}
                onCanvasBackgroundVideoDeviceLabelChange={setCanvasBackgroundVideoDeviceLabel}
                canvasBackgroundVideoSize={canvasBackgroundVideoSize}
                onCanvasBackgroundVideoSizeChange={setCanvasBackgroundVideoSize}
                canvasBackgroundVideoROI={canvasBackgroundVideoROI}
                onCanvasBackgroundVideoROIChange={setCanvasBackgroundVideoROI}
                videoDevices={effectiveVideoDevices}
                refreshVideoDevices={handleRefreshVideoDevices}
                refreshRateMs={refreshRateMs}
                onRefreshRateMsChange={setRefreshRateMs}
                fontFamily={fontFamily}
                onFontFamilyChange={setFontFamily}
                boxesLocked={boxesLocked}
                onBoxesLockedChange={handleBoxesLockedChange}
                isDisplayMode={isDisplayMode}
                scaleEnabled={scaleEnabled}
                onScaleEnabledChange={setScaleEnabled}
                designWidth={designWidth}
                onDesignWidthChange={setDesignWidth}
                onPageScaleChange={handlePageScaleChange}
                onPageNdiChange={handlePageNdiChange}
                ndiAvailable={ndiAvailable}
                ndiError={ndiError}
                ndiOutputStatus={ndiOutputStatus}
                textAnimation={textAnimation}
                onTextAnimationChange={setTextAnimation}
                backgroundImageAnimation={backgroundImageAnimation}
                onBackgroundImageAnimationChange={setBackgroundImageAnimation}
                colorAnimation={colorAnimation}
                onColorAnimationChange={setColorAnimation}
                animationDuration={animationDuration}
                onAnimationDurationChange={setAnimationDuration}
                pages={pages}
                isLicensed={isLicensed}
            />
            <div
                ref={canvasWrapperRef}
                onContextMenu={handleCanvasContextMenu}
                style={{
                    transform: `scale(${scale})`,
                    transformOrigin: 'top left',
                    width: effectiveScaleEnabled ? `${effectiveDesignWidth}px` : '100%',
                    minHeight: '100vh',
                    position: 'relative'
                }}>
                {boxes.filter(box => box.pageId === effectiveCurrentPageId).length === 0 ? (
                    <div style={{
                        position: 'fixed',
                        top: '0',
                        left: '0',
                        width: '100%',
                        height: '100%',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        pointerEvents: 'none',
                        backgroundColor: 'rgba(0,0,0,.9)',
                        zIndex: 1,
                    }}>
                        <img
                            src={dashboardLogo}
                            alt="Dashboard"
                            style={{
                                width: '500px',
                                height: 'auto',
                                opacity: 0.2,
                                filter: 'grayscale(100%)'
                            }}
                        />
                        <div style={{
                            position: 'fixed',
                            bottom: '32px',
                            left: '120px',
                            color: '#FFF',
                            fontSize: '14px',
                            fontWeight: '500',
                            opacity: .5,
                        }}>
                            Open the menu to add boxes!
                        </div>
                    </div>
                ) : (
                    boxes.filter(box => box.pageId === effectiveCurrentPageId).map((box) => (
                        <Box
                            key={box.id}
                            boxData={box}
                            isSelected={selectedBoxIds.includes(box.id)} // Pass down selection state
                            isMultiSelect={selectedBoxIds.length > 1} // Hide individual Moveable when multi-select
                            onSelect={(event) => {
                                // Multi-select with Cmd/Ctrl/Shift key
                                if (event?.metaKey || event?.ctrlKey || event?.shiftKey) {
                                    setSelectedBoxIds(prev =>
                                        prev.includes(box.id)
                                            ? prev.filter(id => id !== box.id) // Toggle off if already selected
                                            : [...prev, box.id] // Add to selection
                                    );
                                } else {
                                    // Single select (replace selection)
                                    setSelectedBoxIds([box.id]);
                                }
                            }}
                            onDeselect={handleBoxDeselect} // Clear all selections
                            onContextMenu={(event) => handleBoxContextMenu(event, box.id)}
                            onBoxUpdate={handleBoxUpdate}
                            onDelete={handleBoxDelete}
                            onDuplicate={duplicateBox}
                            companionBaseUrl={companionBaseUrl}
                            connections={connections}
                            refreshRateMs={refreshRateMs}
                            isDragging={isDragging}
                            onDragStart={handleDragStart}
                            onDragEnd={handleDragEnd}
                            boxesLocked={boxesLocked}
                            centralVariableValues={allVariableValues}
                            videoRelayManager={videoRelayManagerRef.current}
                            videoRelayManagerReady={videoRelayManagerReady}
                            videoDevices={effectiveVideoDevices}
                            refreshVideoDevices={handleRefreshVideoDevices}
                            animationSettings={animationSettings}
                            boxRef={(el) => {
                                if (el) {
                                    boxRefsMap.current[box.id] = el;
                                } else {
                                    delete boxRefsMap.current[box.id];
                                }
                            }}
                            pages={pages}
                        />
                    ))
                )}

                {/* Group Moveable for multi-select */}
                {!boxesLocked && selectedBoxIds.length > 1 && groupMoveableBoxes.length >= 1 && (
                    <Moveable
                        className={isModifierHeld ? 'pointer-passthrough' : ''}
                        target={groupMoveableBoxes
                            .map(box => boxRefsMap.current[box.id])
                            .filter((el): el is HTMLDivElement => el !== null)}
                        draggable
                        resizable
                        snappable
                        snapThreshold={15}
snapDirections={{ top: true, left: true, bottom: true, right: true }}
                        verticalGuidelines={gridLines.verticalGridLines}
                        horizontalGuidelines={gridLines.horizontalGridLines}
                        useResizeObserver={true}
                        useMutationObserver={true}
                        touchAction="none"
                        dragContainer={document.body}
                        preventDefault={true}
                        stopDragging={false}
                        onDragGroupStart={() => {
                            setIsDragging(true);
                        }}
                        onDragGroup={(e) => {
                            e.events.forEach((ev) => {
                                const target = ev.target as HTMLDivElement;
                                target.style.transform = ev.transform;
                            });
                        }}
                        onDragGroupEnd={(e) => {
                            setIsDragging(false);
                            // Update all box positions
                            e.events.forEach((ev) => {
                                const target = ev.target as HTMLDivElement;
                                const boxId = selectedBoxIds.find(id => boxRefsMap.current[id] === target);
                                if (boxId) {
                                    const box = boxes.find(b => b.id === boxId);
                                    if (box) {
                                        const newFrame = {
                                            ...box.frame,
                                            translate: [ev.lastEvent.beforeTranslate[0], ev.lastEvent.beforeTranslate[1]] as [number, number]
                                        };
                                        setBoxes(prev => prev.map(b =>
                                            b.id === boxId ? { ...b, frame: newFrame } : b
                                        ));
                                    }
                                }
                            });
                        }}
                        onResizeGroupStart={() => {
                            setIsDragging(true);
                        }}
                        onResizeGroup={(e) => {
                            e.events.forEach((ev) => {
                                const target = ev.target as HTMLDivElement;
                                target.style.width = `${ev.width}px`;
                                target.style.height = `${ev.height}px`;
                                target.style.transform = ev.drag.transform;
                            });
                        }}
                        onResizeGroupEnd={(e) => {
                            setIsDragging(false);
                            // Update all box sizes and positions
                            e.events.forEach((ev) => {
                                const target = ev.target as HTMLDivElement;
                                const boxId = selectedBoxIds.find(id => boxRefsMap.current[id] === target);
                                if (boxId) {
                                    const box = boxes.find(b => b.id === boxId);
                                    if (box && ev.lastEvent) {
                                        const newFrame = {
                                            translate: [ev.lastEvent.drag.beforeTranslate[0], ev.lastEvent.drag.beforeTranslate[1]] as [number, number],
                                            width: ev.lastEvent.width,
                                            height: ev.lastEvent.height
                                        };
                                        setBoxes(prev => prev.map(b =>
                                            b.id === boxId ? { ...b, frame: newFrame } : b
                                        ));
                                    }
                                }
                            });
                        }}
                    />
                )}
            </div>

            {/* Page tabs - hide if viewing specific page via ?page= parameter */}
            {!hasPageParamInUrl && (
                <PageTabs
                    pages={pages}
                    currentPageId={effectiveCurrentPageId}
                    onPageChange={handlePageChange}
                    onPageAdd={handlePageAdd}
                    onPageRename={handlePageRename}
                    onPageDelete={handlePageDelete}
                    onPageDuplicate={handlePageDuplicate}
                    visible={showPageTabs}
                    readOnly={isDisplayMode}
                />
            )}

            {contextMenu && (
                <BoxContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    variant={contextMenu.variant}
                    canCut={selectedBoxIds.length > 0}
                    canCopy={selectedBoxIds.length > 0}
                    canPaste={boxClipboardRef.current.length > 0}
                    onNewBox={handleContextNewBox}
                    onCut={handleContextCut}
                    onCopy={handleContextCopy}
                    onPaste={handleContextPaste}
                    onClose={closeContextMenu}
                />
            )}

            {toastMessage && !isNdiOutputMode && (
                <div className="app-toast">{toastMessage}</div>
            )}
        </div >
    );
}

