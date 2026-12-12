import { app, BrowserWindow, ipcMain, Menu, shell, session } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import DashboardWebServer from './webServer.js';
import NdiService from './ndiService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = process.env.NODE_ENV === 'development';

// Catch uncaught errors from Bonjour mDNS service conflicts
// The bonjour-service library throws errors from callbacks which aren't caught by try/catch
process.on('uncaughtException', (error) => {
    if (error.message && error.message.includes('Service name is already in use')) {
        // This is expected when multiple dashboard instances use the same hostname
        console.warn('⚠️  mDNS hostname conflict detected (service name already in use on network)');

        // Mark all running web servers as having mDNS conflicts
        windowWebServers.forEach((webServer, windowId) => {
            if (webServer.isServerRunning()) {
                webServer.mdnsConflict = true;
                console.warn('⚠️  Marked webServer for window', windowId, 'as having mDNS conflict');
            }
        });
        return;
    }
    // For other errors, log and potentially re-throw
    console.error('Uncaught exception:', error);
    // Uncomment the next line if you want the app to crash on other uncaught exceptions
    // throw error;
});

// Path to store window states
const windowStateFile = path.join(app.getPath('userData'), 'window-states.json');
const licenseFile = path.join(app.getPath('userData'), 'license.json');

function loadStoredLicense() {
    try {
        const data = fs.readFileSync(licenseFile, 'utf8');
        return JSON.parse(data).licenseKey || null;
    } catch { return null; }
}

function saveStoredLicense(key) {
    try {
        fs.writeFileSync(licenseFile, JSON.stringify({ licenseKey: key }, null, 2));
    } catch (error) { console.error('Failed to save license:', error); }
}

function clearStoredLicense() {
    try {
        if (fs.existsSync(licenseFile)) fs.unlinkSync(licenseFile);
    } catch (error) { console.error('Failed to clear license:', error); }
}

const isMac = process.platform === 'darwin';


// Default window dimensions
const defaultWindowState = {
    width: 1200,
    height: 1000,
    x: undefined,
    y: undefined,
    isMaximized: false
};

// Track all windows and their web servers
let windows = new Map();
let windowWebServers = new Map(); // windowId -> webServer instance
let windowCounter = 0;
let windowAlwaysOnTopStates = new Map(); // windowId -> boolean

// NDI: inputs are bridged to the renderer, outputs render each enabled page in
// a hidden offscreen window served by that window's local web server.
const ndiService = new NdiService({ ensureWebServer: ensureWebServerRunning });

function ensureWebServerRunning(windowId) {
    const webServer = windowWebServers.get(windowId);
    if (!webServer) throw new Error('No web server found for this window');
    if (webServer.isServerRunning()) {
        return Promise.resolve({ port: webServer.getPort() });
    }

    const savedStates = loadWindowStates();
    const saved = savedStates.find(state => state && String(state.id) === String(windowId));
    const port = saved?.webServer?.port || (8100 + windowId - 1);
    const hostname = saved?.webServer?.hostname || 'dashboard';

    try {
        webServer.start(port, hostname);
    } catch (error) {
        return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const timer = setInterval(() => {
            if (webServer.isServerRunning()) {
                clearInterval(timer);
                saveWindowStates();
                resolve({ port: webServer.getPort() });
            } else if (Date.now() - startedAt > 5000) {
                clearInterval(timer);
                reject(new Error(`Could not start the local web server on port ${port}`));
            }
        }, 100);
    });
}

function loadWindowStates() {
    try {
        console.log('Loading window states from:', windowStateFile);
        const data = fs.readFileSync(windowStateFile, 'utf8');
        console.log('Raw window state data:', data);
        const states = JSON.parse(data);
        const result = Array.isArray(states) ? states : [states]; // Handle old single window format
        console.log('Parsed window states:', result);
        return result;
    } catch (error) {
        console.log('Failed to load window states:', error.message);
        return [];
    }
}

function saveWindowStates() {
    try {
        console.log('Saving window states. Current windows:', windows.size);
        const states = Array.from(windows.values()).map(window => {
            if (window && !window.isDestroyed()) {
                const bounds = window.getBounds();
                const isMaximized = window.isMaximized();
                const webServer = windowWebServers.get(window.windowId);
                const state = {
                    ...bounds,
                    isMaximized,
                    id: window.windowId,
                    alwaysOnTop: windowAlwaysOnTopStates.get(window.windowId) || false,
                    webServer: webServer ? {
                        isRunning: webServer.isServerRunning(),
                        port: webServer.getPort(),
                        hostname: webServer.getHostname()
                    } : null
                };
                console.log('Saving window state:', state);
                return state;
            }
            return null;
        }).filter(Boolean);

        console.log('Final states to save:', states);
        fs.writeFileSync(windowStateFile, JSON.stringify(states, null, 2));
        console.log('Window states saved successfully');
    } catch (error) {
        console.error('Failed to save window states:', error);
    }
}

function createWindow(windowState = null) {
    const state = windowState || { ...defaultWindowState };

    // Use existing window ID if restoring, otherwise create new one
    let windowId;
    if (windowState && windowState.id) {
        windowId = windowState.id;
        // Make sure windowCounter is at least as high as restored IDs
        windowCounter = Math.max(windowCounter, windowId);
    } else {
        windowId = ++windowCounter;
    }

    // Offset new windows slightly so they don't overlap exactly
    if (!windowState && windows.size > 0) {
        state.x = (state.x || 100) + (windows.size * 30);
        state.y = (state.y || 100) + (windows.size * 30);
    }

    const window = new BrowserWindow({
        width: state.width,
        height: state.height,
        frame: !isMac,
        titleBarStyle: isMac ? 'customButtonsOnHover' : undefined,
        x: state.x,
        y: state.y,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            enableRemoteModule: false,
            backgroundThrottling: false,
            preload: path.join(__dirname, 'preload.js'),
            additionalArguments: [`--window-id=${windowId}`]
        }
    });

    // Store window ID for tracking and create dedicated web servers
    window.windowId = windowId;
    windows.set(windowId, window);

    // Create a dedicated web server for this window with state change callback
    const webServer = new DashboardWebServer((stateData) => {
        // When browser sends state changes via /full, update Electron's localStorage and broadcast
        console.log('Received state change from /full browser client');

        // Send the state data to the renderer process to update localStorage
        window.webContents.send('sync-state-from-browser', stateData);
    }, window, (key) => {
        // When a web client activates a license, persist it and notify the Electron renderer
        saveStoredLicense(key);
        if (!window.isDestroyed()) {
            window.webContents.send('license-activated-from-web', key);
        }
    }, () => {
        // A web client asked for the host's camera list
        if (!window.isDestroyed()) {
            window.webContents.send('request-video-devices-from-browser');
        }
    }); // Pass window reference for WebRTC signaling
    windowWebServers.set(windowId, webServer);

    // Restore maximized state
    if (state.isMaximized) {
        window.maximize();
    }

    // Set fullscreen in kiosk mode
    const isKioskMode = process.argv.includes('--kiosk-mode');
    if (isKioskMode) {
        window.setFullScreen(true);
    }

    // Restore always on top state
    if (state.alwaysOnTop) {
        window.setAlwaysOnTop(true);
        windowAlwaysOnTopStates.set(windowId, true);
    }

    // Save window states when any window changes
    const saveState = () => {
        saveWindowStates();
    };

    window.on('resize', saveState);
    window.on('move', saveState);
    window.on('maximize', saveState);
    window.on('unmaximize', saveState);

    // Update menu when window focus changes
    window.on('focus', () => {
        createMenu();
    });

    // Don't save on individual window close - it interferes with web server state
    // State is already saved when web servers start/stop

    // Clean up when window is closed
    window.on('closed', () => {
        ndiService.disposeWindow(windowId);

        // Stop and clean up the web server for this window
        const webServer = windowWebServers.get(windowId);
        if (webServer && webServer.isServerRunning()) {
            webServer.stop();
        }
        windowWebServers.delete(windowId);
        windowAlwaysOnTopStates.delete(windowId);

        windows.delete(windowId);
        console.log('Window closed and cleaned up, remaining windows:', windows.size);
    });

    // Load the app
    if (isDev) {
        window.loadURL('http://localhost:5173'); // Vite dev server
        if (windows.size === 1) { // Only open DevTools for first window
            window.webContents.openDevTools();
        }
    } else {
        window.loadFile(path.join(__dirname, '../dist/index.html'));
    }

    // Restore web server if it was running when the window was closed
    if (windowState && windowState.webServer) {
        console.log('Window has web server state:', windowState.webServer);
        if (windowState.webServer.isRunning) {
            console.log('Restoring web server for window', windowId, 'on port', windowState.webServer.port);

            // Wait for the window to finish loading before starting the web server
            window.webContents.once('did-finish-load', () => {
                console.log('Window finished loading, starting web server');
                const webServer = windowWebServers.get(windowId);
                if (webServer) {
                    setTimeout(() => {
                        const port = windowState.webServer.port;
                        const hostname = windowState.webServer.hostname || 'dashboard';
                        console.log('Starting restored web server on port', port, 'with hostname', hostname);
                        try {
                            webServer.start(port, hostname);
                            console.log('Web server restoration completed');
                        } catch (error) {
                            console.error('Failed to start restored web server:', error);
                        }
                    }, 2000); // Increased delay to ensure React app is ready
                } else {
                    console.error('No web server instance found for window', windowId);
                }
            });
        } else {
            console.log('Web server was not running when window was closed');
        }
    } else {
        console.log('No web server state found for this window');
    }

    return window;
}

// Toggle always on top for the focused window
function toggleAlwaysOnTop() {
    const focusedWindow = BrowserWindow.getFocusedWindow();
    if (focusedWindow && focusedWindow.windowId) {
        const currentState = windowAlwaysOnTopStates.get(focusedWindow.windowId) || false;
        const newState = !currentState;

        focusedWindow.setAlwaysOnTop(newState);
        windowAlwaysOnTopStates.set(focusedWindow.windowId, newState);

        // Update the menu to reflect the new state
        createMenu();

        // Save window states
        saveWindowStates();
    }
}

// Create application menu
function createMenu() {
    const focusedWindow = BrowserWindow.getFocusedWindow();
    const isAlwaysOnTop = focusedWindow && focusedWindow.windowId ?
        (windowAlwaysOnTopStates.get(focusedWindow.windowId) || false) : false;

    const template = [
        {
            label: 'File',
            submenu: [
                {
                    label: 'New Window',
                    click: () => {
                        createWindow();
                    }
                },
                { type: 'separator' },
                {
                    label: 'Close Window',
                    accelerator: 'CmdOrCtrl+W',
                    role: 'close'
                }
            ]
        },
        {
            label: 'Edit',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'selectall' }
            ]
        },
        {
            label: 'View',
            submenu: [
                { role: 'reload' },
                { role: 'forceReload' },
                { role: 'toggleDevTools' },
                { type: 'separator' },
                { role: 'resetZoom' },
                { role: 'zoomIn' },
                { role: 'zoomOut' },
                { type: 'separator' },
                { role: 'togglefullscreen' }
            ]
        },
        {
            label: 'Window',
            submenu: [
                { role: 'minimize' },
                { role: 'close' },
                { type: 'separator' },
                {
                    label: 'Always on top',
                    type: 'checkbox',
                    checked: isAlwaysOnTop,
                    click: toggleAlwaysOnTop
                }
            ]
        }
    ];

    if (isMac) {
        template.unshift({
            label: app.getName(),
            submenu: [
                { role: 'about' },
                { type: 'separator' },
                {
                    label: 'New Window',
                    click: () => {
                        createWindow();
                    }
                },
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideothers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' }
            ]
        });

        // macOS Window menu
        template[4].submenu = [
            { role: 'close' },
            { role: 'minimize' },
            { role: 'zoom' },
            { type: 'separator' },
            { role: 'front' },
            { type: 'separator' },
            {
                label: 'Always on top',
                type: 'checkbox',
                checked: isAlwaysOnTop,
                click: toggleAlwaysOnTop
            }
        ];
    }

    const helpMenu = {
        label: 'Help',
        submenu: [
            {
                label: 'Licenses & notices',
                click: () => {
                    const packagedDir = path.join(process.resourcesPath, 'licenses');
                    const devDir = path.join(__dirname, '..', 'licenses');
                    const target = fs.existsSync(packagedDir)
                        ? packagedDir
                        : (fs.existsSync(devDir) ? devDir : path.join(__dirname, '..', 'LICENSE.txt'));
                    void shell.openPath(target).then((error) => {
                        if (error) console.warn('Failed to open licenses:', error);
                    });
                }
            },
            {
                label: 'NDI® information',
                click: () => { void shell.openExternal('https://ndi.video/'); }
            }
        ]
    };
    if (!isMac) {
        helpMenu.submenu.push({ type: 'separator' }, {
            label: 'About Companion Dashboard',
            click: () => app.showAboutPanel()
        });
    }
    template.push(helpMenu);

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
}

app.whenReady().then(() => {
    // Set up permission handler for camera and microphone access
    // This is required for Windows and provides explicit permission control
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
        // Allow camera and microphone permissions for getUserMedia
        if (permission === 'media') {
            callback(true);
        } else {
            callback(false);
        }
    });

    app.setAboutPanelOptions({
        applicationName: 'Companion Dashboard',
        applicationVersion: app.getVersion(),
        copyright: 'Created by Tom Hillmeyer / Creativeland, LLC',
        credits: 'Independent from Bitfocus and Bitfocus Companion.\n\nNDI® is a registered trademark of Vizrt NDI AB.\nhttps://ndi.video/',
        website: 'https://ndi.video/',
    });

    ndiService.registerIpc(ipcMain);

    createMenu();

    // Restore saved windows or create a default one
    const savedStates = loadWindowStates();
    console.log('App starting. Found', savedStates.length, 'saved window states');
    if (savedStates.length > 0) {
        console.log('Restoring windows...');
        savedStates.forEach((state, index) => {
            console.log(`Creating window ${index + 1} with state:`, state);
            createWindow(state);
        });
    } else {
        console.log('No saved states, creating default window');
        createWindow();
    }

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });

    // Auto-start web server in kiosk mode (for headless installations)
    const isKioskMode = process.argv.includes('--kiosk-mode');
    if (isKioskMode) {
        console.log('Kiosk mode detected - auto-starting web server on port 80');
        setTimeout(() => {
            const windows = BrowserWindow.getAllWindows();
            if (windows.length > 0) {
                const webServer = getWebServerForWindow({ sender: windows[0].webContents });
                try {
                    webServer.start(80, 'dashboard');
                    console.log('Web server auto-started successfully');
                } catch (error) {
                    console.error('Failed to auto-start web server:', error);
                }
            }
        }, 1000);
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

// Helper function to get web server for the calling window
function getWebServerForWindow(event) {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (!senderWindow || !senderWindow.windowId) {
        throw new Error('Could not identify sender window');
    }

    const webServer = windowWebServers.get(senderWindow.windowId);
    if (!webServer) {
        throw new Error('No web server found for this window');
    }

    return webServer;
}

// Helper function to find available port starting from a base port
async function findAvailablePort(startPort, windowId) {
    const basePort = startPort || (8100 + windowId - 1); // Start from 8100, 8101, 8102, etc.

    // For now, just return the calculated port based on window ID
    // In a production app, you'd want to check if the port is actually available
    return basePort;
}

// IPC handlers for web server (per-window)
ipcMain.handle('web-server-start', async (event, port, hostname) => {
    try {
        const webServer = getWebServerForWindow(event);
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        // Auto-assign port based on window ID if not specified
        const targetPort = port || await findAvailablePort(8100, senderWindow.windowId);

        webServer.start(targetPort, hostname);

        // Wait for server to actually start before saving states
        setTimeout(() => {
            console.log('Web server started, saving window states');
            saveWindowStates();
        }, 100); // Small delay to ensure server is running

        return { success: true, port: webServer.getPort() };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('web-server-stop', async (event) => {
    try {
        const webServer = getWebServerForWindow(event);
        webServer.stop();

        // Save window states when web server stops
        console.log('Web server stopped, saving window states');
        saveWindowStates();

        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('web-server-status', async (event, pages) => {
    try {
        const webServer = getWebServerForWindow(event);
        return {
            isRunning: webServer.isServerRunning(),
            port: webServer.getPort(),
            hostname: webServer.getHostname(),
            endpoints: webServer.isServerRunning() ? webServer.getEndpoints(pages) : [],
            mdnsConflict: webServer.hasMDNSConflict()
        };
    } catch (error) {
        return {
            isRunning: false,
            port: null,
            hostname: null,
            endpoints: [],
            mdnsConflict: false
        };
    }
});

ipcMain.handle('web-server-update-state', async (event, state) => {
    try {
        const webServer = getWebServerForWindow(event);
        webServer.updateState(state);

        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

// Handler to update variable values from Electron app to web clients
ipcMain.handle('web-server-update-variables', async (event, variableValues, variableHtmlValues) => {
    try {
        const webServer = getWebServerForWindow(event);
        if (webServer && webServer.isServerRunning()) {
            webServer.updateVariables(variableValues, variableHtmlValues);
        }
        return { success: true };
    } catch (error) {
        console.error('Failed to update variables:', error);
        return { success: false, error: error.message };
    }
});

// Handler to send WebRTC signaling from Electron host to web clients
ipcMain.handle('web-server-send-webrtc-signal', async (event, data) => {
    try {
        const webServer = getWebServerForWindow(event);
        if (webServer && webServer.isServerRunning()) {
            webServer.sendWebRTCSignal(data);
        }
        return { success: true };
    } catch (error) {
        console.error('Failed to send WebRTC signal:', error);
        return { success: false, error: error.message };
    }
});

// Handler to open URLs in external browser
ipcMain.handle('open-external', async (event, url) => {
    try {
        await shell.openExternal(url);
        return { success: true };
    } catch (error) {
        console.error('Failed to open external URL:', error);
        return { success: false, error: error.message };
    }
});

// Handler to get system fonts with detailed info
ipcMain.handle('get-system-fonts', async () => {
    try {
        const fontList = await import('font-list');
        const fonts = await fontList.getFonts2({ disableQuoting: true });
        return fonts;
    } catch (error) {
        console.error('Failed to get system fonts:', error);
        return [];
    }
});

// License IPC handlers
ipcMain.handle('license-save', async (_event, key) => {
    saveStoredLicense(key);
    return { success: true };
});

ipcMain.handle('license-load', async () => {
    return { key: loadStoredLicense() };
});

ipcMain.handle('license-clear', async () => {
    clearStoredLicense();
    return { success: true };
});

// Clean up on app quit
app.on('before-quit', (event) => {
    console.log('App is quitting. Current windows:', windows.size);

    ndiService.destroy();

    // Don't save states here - they're already saved when web servers start/stop
    // This prevents overwriting the correct web server states

    // Stop all web servers
    console.log('Stopping web servers on quit');
    windowWebServers.forEach(webServer => {
        if (webServer.isServerRunning()) {
            console.log('Stopping web server on port', webServer.getPort());
            webServer.stop();
        }
    });

});