import express from 'express';
import { WebSocketServer } from 'ws';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import fs from 'fs';
import { Bonjour } from 'bonjour-service';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class DashboardWebServer {
    constructor(onStateChange, electronWindow, onLicenseActivated = null, onVideoDevicesRequest = null) {
        this.app = express();
        this.server = null;
        this.wss = null;
        this.port = 8100;
        this.isRunning = false;
        this.clients = new Set();
        this.fullAppClients = new Set(); // Separate tracking for full app clients
        this.onStateChange = onStateChange; // Callback for bidirectional sync from full app
        this.electronWindow = electronWindow; // Reference to Electron window for WebRTC signaling
        this.onLicenseActivated = onLicenseActivated; // Callback when web client activates a license
        this.onVideoDevicesRequest = onVideoDevicesRequest; // Callback when a web client asks for the host's camera list
        this.bonjour = null;
        this.bonjourService = null;
        this.mdnsConflict = false; // Track mDNS hostname conflicts
        this.mdnsPublished = false; // Track if mDNS was successfully published
        this.systemFonts = null; // Cache system fonts
        this.fontIndex = null; // Map<familyName, filePath>, built lazily
        this.currentState = {
            boxes: [],
            pages: [],
            canvasSettings: {},
            connections: [],
            imageData: {},
            variableValues: {},  // Raw variable values
            variableHtmlValues: {},  // HTML-processed variable values
            isLicensed: false
        };
    }

    // Pick the best variant from font-finder results (regular weight, .ttf/.otf preferred over .ttc)
    _getVariantPriority(variant) {
        let score = 0;
        if (variant.style === 'regular') score -= 100;
        else if (variant.style && variant.style.toLowerCase().includes('italic')) score += 100;
        else if (variant.style === 'bold') score += 10;
        const weightDiff = Math.abs((variant.weight || 400) - 400);
        score += weightDiff / 10;
        const ext = path.extname(variant.path || '').toLowerCase();
        if (ext === '.ttf' || ext === '.otf') score -= 20;
        if (ext === '.ttc') score += 20;
        return score;
    }

    // Build family name → best file path index using font-finder
    async _buildFontIndex() {
        if (this.fontIndex) return this.fontIndex;
        const index = new Map();
        try {
            const fontFinder = await import('font-finder');
            const fontsByFamily = await fontFinder.default.list({ concurrency: 8 });
            for (const [familyName, variants] of Object.entries(fontsByFamily)) {
                if (!variants || variants.length === 0) continue;
                const best = variants.sort((a, b) => this._getVariantPriority(a) - this._getVariantPriority(b))[0];
                if (best?.path) index.set(familyName, best.path);
            }
        } catch (error) {
            console.error('[WebServer] Failed to build font index:', error);
        }
        this.fontIndex = index;
        return index;
    }

    start(port = 80, hostname = 'dashboard') {
        if (this.isRunning) {
            console.log('Web server already running');
            return;
        }

        this.port = port;
        this.hostname = hostname;
        
        // Enable CORS
        this.app.use(cors());

        // Convenience redirect: the display view is the root URL. Older docs
        // and links sometimes used /display (or /Display).
        this.app.get('/display', (req, res) => {
            res.redirect('/');
        });
        
        // API endpoint to get current dashboard state
        this.app.get('/api/dashboard-state', (req, res) => {
            res.json(this.currentState);
        });
        
        // API endpoint to serve individual images
        this.app.get('/api/image/:filename', (req, res) => {
            const filename = req.params.filename;
            const imageData = this.currentState.imageData[filename];

            if (!imageData) {
                return res.status(404).json({ error: 'Image not found' });
            }

            // Extract base64 data and mime type
            const matches = imageData.match(/^data:([^;]+);base64,(.+)$/);
            if (!matches) {
                return res.status(400).json({ error: 'Invalid image data' });
            }

            const mimeType = matches[1];
            const base64Data = matches[2];
            const buffer = Buffer.from(base64Data, 'base64');

            res.setHeader('Content-Type', mimeType);
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.send(buffer);
        });

        // API endpoint to get system fonts from Electron host
        this.app.get('/api/fonts', async (req, res) => {
            try {
                // Cache fonts to avoid repeated font-list calls
                if (!this.systemFonts) {
                    const fontList = await import('font-list');
                    this.systemFonts = await fontList.getFonts2({ disableQuoting: true });
                }
                res.json(this.systemFonts);
            } catch (error) {
                console.error('Failed to get system fonts:', error);
                res.status(500).json({ error: 'Failed to get system fonts' });
            }
        });

        // Serve a system font file by family name so web clients can load fonts not installed on their machine
        this.app.get('/api/fonts/file', async (req, res) => {
            const family = req.query.family;
            if (!family || typeof family !== 'string') {
                return res.status(400).json({ error: 'family parameter required' });
            }

            const index = await this._buildFontIndex();
            const filePath = index.get(family);
            if (!filePath) {
                return res.status(404).json({ error: 'Font not found' });
            }

            // Security: resolved path must have a font extension and exist on disk
            const resolved = path.resolve(filePath);
            const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2', '.ttc']);
            if (!FONT_EXTS.has(path.extname(resolved).toLowerCase()) || !fs.existsSync(resolved)) {
                return res.status(403).json({ error: 'Access denied' });
            }

            const ext = path.extname(resolved).toLowerCase();
            const mimeTypes = {
                '.ttf': 'font/truetype', '.ttc': 'font/truetype',
                '.otf': 'font/opentype',
                '.woff': 'font/woff', '.woff2': 'font/woff2'
            };
            res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.sendFile(resolved);
        });

        // Receive license key activation from web client and forward to Electron host
        this.app.post('/api/license', express.json(), async (req, res) => {
            const { licenseKey } = req.body || {};
            if (!licenseKey || typeof licenseKey !== 'string') {
                return res.status(400).json({ error: 'licenseKey required' });
            }
            if (this.onLicenseActivated) {
                await this.onLicenseActivated(licenseKey.trim());
            }
            res.json({ success: true });
        });

        const distPath = path.join(__dirname, '../dist');

        // Serve static assets from dist (CSS, JS, images, etc.)
        this.app.use('/assets', express.static(path.join(distPath, 'assets')));

        // Serve other static files from dist root (like registerSW.js, dashboard.png)
        this.app.use(express.static(distPath, {
            index: false // Don't auto-serve index.html for static files
        }));

        // Serve the read-only locked view at root
        // Supports ?page=<page-slug> parameter to filter to specific page
        this.app.get('/', (req, res) => {
            res.sendFile(path.join(distPath, 'index.html'));
        });

        // Serve the full interactive app at /control
        this.app.use('/control', express.static(distPath));

        // SPA fallback for /control routes
        this.app.use('/control', (req, res) => {
            res.sendFile(path.join(distPath, 'index.html'));
        });
        
        // Start HTTP server
        this.server = this.app.listen(port, '0.0.0.0', () => {
            console.log(`Dashboard web server running on http://localhost:${port}`);
            this.isRunning = true;

            // Publish mDNS service with automatic conflict resolution
            if (this.hostname) {
                this.publishMDNSWithRetry(this.hostname);
            }
        });

        // Setup WebSocket server
        this.wss = new WebSocketServer({ server: this.server });
        
        this.wss.on('connection', (ws, req) => {
            // Check if this is a full app client or read-only client based on URL
            const isFullAppClient = req.url && req.url.includes('/control');

            // Assign unique ID to this client for WebRTC signaling
            ws.clientId = `client_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            console.log(`Client connected to dashboard web server (${isFullAppClient ? 'full app' : 'read-only'}) with ID:`, ws.clientId);

            if (isFullAppClient) {
                this.fullAppClients.add(ws);
            } else {
                this.clients.add(ws);
            }

            // Send current state to new client (both use same React app now)
            ws.send(JSON.stringify({
                type: 'stateUpdate',
                data: this.currentState
            }));

            // Handle messages from clients
            ws.on('message', (message) => {
                try {
                    const data = JSON.parse(message.toString());
                    console.log('Received message from client:', data.type);

                    // Handle state changes from full app clients
                    if (isFullAppClient && data.type === 'stateChange' && this.onStateChange) {
                        this.onStateChange(data.data);
                    }

                    // A full app client wants the host's camera list (the host
                    // may show the OS permission prompt on this machine).
                    if (isFullAppClient && data.type === 'request-video-devices' && this.onVideoDevicesRequest) {
                        this.onVideoDevicesRequest();
                    }

                    // Companion button presses from any web view (display or
                    // control) are performed by the Electron host, which is the
                    // device that can reach Companion.
                    if (data.type === 'press-companion-button' && typeof data.boxId === 'string') {
                        if (this.electronWindow && !this.electronWindow.isDestroyed()) {
                            console.log('Forwarding Companion button press to Electron host:', data.boxId, 'from client:', ws.clientId);
                            this.electronWindow.webContents.send('companion-button-press', {
                                boxId: data.boxId,
                                clientId: ws.clientId,
                            });
                        }
                    }

                    // Handle WebRTC signaling for video relay
                    if (data.type === 'webrtc-offer' || data.type === 'webrtc-answer' || data.type === 'webrtc-ice-candidate' || data.type === 'request-video-stream') {
                        // Forward WebRTC signaling to Electron host, including client ID
                        if (this.electronWindow && !this.electronWindow.isDestroyed()) {
                            console.log('Forwarding WebRTC message to Electron host:', data.type, 'from client:', ws.clientId);
                            // Add client ID to the message so Electron knows which client to respond to
                            const messageWithClientId = { ...data, clientId: ws.clientId };
                            this.electronWindow.webContents.send('webrtc-signaling', messageWithClientId);
                        }
                    }
                } catch (error) {
                    console.error('Error processing WebSocket message:', error);
                }
            });

            ws.on('close', () => {
                console.log(`Client disconnected from dashboard web server (${isFullAppClient ? 'full app' : 'read-only'})`);
                if (isFullAppClient) {
                    this.fullAppClients.delete(ws);
                } else {
                    this.clients.delete(ws);
                }
                this.notifyClientDisconnected(ws);
            });

            ws.on('error', (error) => {
                console.error('WebSocket error:', error);
                if (isFullAppClient) {
                    this.fullAppClients.delete(ws);
                } else {
                    this.clients.delete(ws);
                }
                this.notifyClientDisconnected(ws);
            });
        });
        
        this.server.on('error', (error) => {
            if (error.code === 'EADDRINUSE') {
                console.error(`Port ${port} is already in use`);
            } else {
                console.error('Server error:', error);
            }
        });
    }

    // Publish mDNS service with graceful conflict handling
    publishMDNSWithRetry(baseHostname) {
        // Wrap entire mDNS setup in try-catch to prevent any errors from crashing the server
        try {
            // Create Bonjour instance if not exists
            if (!this.bonjour) {
                this.bonjour = new Bonjour();
            }

            // Assume no conflict initially
            this.mdnsConflict = false;

            try {
                // Publish the service
                this.bonjourService = this.bonjour.publish({
                    name: baseHostname,
                    type: 'http',
                    port: this.port,
                    host: `${baseHostname}.local`,
                    txt: {
                        service: 'Companion Dashboard'
                    }
                });

                // Attach error handler immediately - this catches async errors
                this.bonjourService.on('error', (error) => {
                    // Wrap error handler to prevent errors from propagating
                    try {
                        if (error.message && error.message.includes('already in use')) {
                            console.warn(`⚠️  mDNS hostname "${baseHostname}.local" is already in use on the network`);
                            console.warn(`⚠️  Web server is running but won't be accessible via ${baseHostname}.local`);
                            console.warn(`⚠️  Use IP address endpoints below instead, or choose a different hostname`);
                            this.mdnsConflict = true;
                        } else {
                            console.error('mDNS service error:', error);
                            this.mdnsConflict = true;
                        }
                    } catch (innerError) {
                        console.error('Error in mDNS error handler:', innerError);
                        this.mdnsConflict = true;
                    }
                });

                const portSuffix = this.port === 80 ? '' : `:${this.port}`;
                console.log(`mDNS service published: ${baseHostname}.local${portSuffix}`);

                // The error might be thrown asynchronously - check service status after it has time to publish
                // Wait 1000ms to give the service time to publish successfully
                // Only mark as published if confirmed successful
                setTimeout(() => {
                    try {
                        console.log('🔍 Checking mDNS status after 1000ms:');
                        console.log('  - bonjourService exists:', !!this.bonjourService);
                        console.log('  - bonjourService.published:', this.bonjourService?.published);
                        console.log('  - bonjourService.activated:', this.bonjourService?.activated);
                        console.log('  - bonjourService.destroyed:', this.bonjourService?.destroyed);
                        console.log('  - current mdnsConflict:', this.mdnsConflict);

                        // Check if service successfully published
                        const isPublished = this.bonjourService && this.bonjourService.published === true;
                        const isDestroyed = !this.bonjourService || this.bonjourService.destroyed;

                        if (isPublished && !isDestroyed) {
                            // Successfully published!
                            console.log(`✅ mDNS hostname "${baseHostname}.local" successfully published`);
                            this.mdnsPublished = true;
                            this.mdnsConflict = false;

                            // Notify renderer to refetch endpoints now that mDNS is confirmed
                            if (this.electronWindow && !this.electronWindow.isDestroyed()) {
                                this.electronWindow.webContents.send('mdns-status-changed');
                            }
                        } else if (!isPublished && !this.mdnsConflict) {
                            // Failed to publish - likely a conflict
                            console.warn(`⚠️  mDNS hostname "${baseHostname}.local" is already in use on the network`);
                            console.warn(`⚠️  Web server is running but won't be accessible via ${baseHostname}.local`);
                            console.warn(`⚠️  Use IP address endpoints below instead, or choose a different hostname`);
                            this.mdnsConflict = true;
                            this.mdnsPublished = false;

                            // Notify renderer to refetch endpoints
                            if (this.electronWindow && !this.electronWindow.isDestroyed()) {
                                this.electronWindow.webContents.send('mdns-status-changed');
                            }
                        }
                    } catch (checkError) {
                        console.error('Error checking mDNS service status:', checkError);
                        this.mdnsConflict = true;
                        this.mdnsPublished = false;
                    }
                }, 1000);

            } catch (error) {
                // Synchronous errors during publish
                console.warn(`⚠️  mDNS hostname "${baseHostname}.local" is already in use on the network`);
                console.warn(`⚠️  Web server is running but won't be accessible via ${baseHostname}.local`);
                console.warn(`⚠️  Use IP address endpoints below instead, or choose a different hostname`);
                this.mdnsConflict = true;
                this.bonjourService = null;
            }
        } catch (outerError) {
            // Catch any errors from the entire mDNS setup process
            console.error('Fatal error in mDNS setup (server will continue without mDNS):', outerError);
            this.mdnsConflict = true;
            this.bonjourService = null;
            this.bonjour = null;
        }
    }

    // Get mDNS conflict status
    hasMDNSConflict() {
        return this.mdnsConflict === true;
    }

    stop() {
        if (!this.isRunning) {
            return;
        }

        // Close all WebSocket connections (both read-only and full app)
        this.clients.forEach(client => {
            client.close();
        });
        this.clients.clear();

        this.fullAppClients.forEach(client => {
            client.close();
        });
        this.fullAppClients.clear();
        
        // Unpublish mDNS service
        if (this.bonjourService) {
            try {
                this.bonjourService.stop();
                this.bonjourService = null;
                console.log('mDNS service unpublished');
            } catch (error) {
                console.error('Failed to unpublish mDNS service:', error);
            }
        }

        // Destroy Bonjour instance
        if (this.bonjour) {
            try {
                this.bonjour.destroy();
                console.log('Bonjour instance destroyed');
            } catch (error) {
                console.error('Failed to destroy Bonjour instance:', error);
            } finally {
                this.bonjour = null;
            }
        }

        // Close WebSocket server
        if (this.wss) {
            this.wss.close();
        }

        // Close HTTP server
        if (this.server) {
            this.server.close(() => {
                console.log('Dashboard web server stopped');
                this.isRunning = false;
                this.mdnsConflict = false; // Reset conflict flag when server stops
                this.mdnsPublished = false; // Reset published flag when server stops
            });
        }
    }
    
    updateState(newState) {
        this.currentState = { ...this.currentState, ...newState };

        // Broadcast to all clients (both display and control now use same React app)
        const message = JSON.stringify({
            type: 'stateUpdate',
            data: this.currentState
        });

        // Broadcast to display view clients (/)
        this.clients.forEach(client => {
            if (client.readyState === client.OPEN) {
                client.send(message);
            }
        });

        // Broadcast to control view clients (/control)
        this.fullAppClients.forEach(client => {
            if (client.readyState === client.OPEN) {
                client.send(message);
            }
        });
    }

    // Update variable values (called by Electron app's variable fetcher)
    updateVariables(variableValues, variableHtmlValues) {
        this.currentState.variableValues = variableValues;
        this.currentState.variableHtmlValues = variableHtmlValues;

        // Broadcast variable update to all clients
        const message = JSON.stringify({
            type: 'variableUpdate',
            data: {
                variableValues,
                variableHtmlValues
            }
        });

        // Broadcast to display view clients (/)
        this.clients.forEach(client => {
            if (client.readyState === client.OPEN) {
                client.send(message);
            }
        });

        // Broadcast to control view clients (/control)
        this.fullAppClients.forEach(client => {
            if (client.readyState === client.OPEN) {
                client.send(message);
            }
        });
    }
    
    isServerRunning() {
        return this.isRunning;
    }
    
    getPort() {
        return this.port;
    }

    getHostname() {
        return this.hostname || 'dashboard';
    }

    getNetworkInterfaces() {
        const interfaces = os.networkInterfaces();
        const addresses = [];

        // Add localhost
        addresses.push({
            name: 'Localhost',
            address: '127.0.0.1',
            url: `http://127.0.0.1:${this.port}`
        });

        // Add all network interfaces
        Object.keys(interfaces).forEach(name => {
            const nets = interfaces[name];
            if (nets) {
                nets.forEach(net => {
                    // Skip internal interfaces and IPv6 addresses for simplicity
                    if (net.family === 'IPv4' && !net.internal) {
                        addresses.push({
                            name: name,
                            address: net.address,
                            url: `http://${net.address}:${this.port}`
                        });
                    }
                });
            }
        });

        return addresses;
    }

    // Convert page name to URL slug
    pageNameToSlug(name) {
        return name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-') // Replace non-alphanumeric with hyphens
            .replace(/^-+|-+$/g, ''); // Trim hyphens from start/end
    }

    // Get page-specific endpoints
    getPageEndpoints(pages) {
        if (!pages || pages.length === 0) return [];

        const interfaces = os.networkInterfaces();
        const endpoints = [];

        pages.forEach(page => {
            const slug = this.pageNameToSlug(page.name);
            const pageEndpoints = [];

            // Add localhost
            pageEndpoints.push({
                name: 'Localhost',
                address: '127.0.0.1',
                url: `http://127.0.0.1:${this.port}/page/${slug}`,
                pageName: page.name,
                pageId: page.id
            });

            // Add all network interfaces
            Object.keys(interfaces).forEach(name => {
                const nets = interfaces[name];
                if (nets) {
                    nets.forEach(net => {
                        if (net.family === 'IPv4' && !net.internal) {
                            pageEndpoints.push({
                                name: name,
                                address: net.address,
                                url: `http://${net.address}:${this.port}/page/${slug}`,
                                pageName: page.name,
                                pageId: page.id
                            });
                        }
                    });
                }
            });

            endpoints.push({
                page: page,
                slug: slug,
                endpoints: pageEndpoints
            });
        });

        return endpoints;
    }
    
    // Tell the host renderer that a web client's video relay connections can be
    // torn down (NDI output windows and browser clients are transient).
    notifyClientDisconnected(ws) {
        if (!ws?.clientId) return;
        if (!this.electronWindow || this.electronWindow.isDestroyed()) return;
        this.electronWindow.webContents.send('webrtc-client-disconnected', { clientId: ws.clientId });
    }

    // Send WebRTC signaling from Electron host to specific web client
    sendWebRTCSignal(data) {
        const { clientId, ...messageData } = data;
        const message = JSON.stringify(messageData);

        if (!clientId) {
            console.error('WebRTC message missing clientId, cannot route to specific client');
            return;
        }

        console.log('Sending WebRTC message to client:', clientId, 'type:', data.type);

        // Find and send to the specific client
        let found = false;
        this.clients.forEach(client => {
            if (client.clientId === clientId && client.readyState === client.OPEN) {
                client.send(message);
                found = true;
            }
        });

        this.fullAppClients.forEach(client => {
            if (client.clientId === clientId && client.readyState === client.OPEN) {
                client.send(message);
                found = true;
            }
        });

        if (!found) {
            console.warn('Client not found for WebRTC message:', clientId);
        }
    }

    getEndpoints(pages) {
        const baseUrls = this.getNetworkInterfaces();
        const endpoints = [];

        // Add .local mDNS endpoint ONLY if successfully published (confirmed working)
        if (this.hostname && this.mdnsPublished && !this.mdnsConflict) {
            const portSuffix = this.port === 80 ? '' : `:${this.port}`;
            const localUrl = `http://${this.hostname}.local${portSuffix}`;
            endpoints.push({
                url: localUrl,
                type: 'read-only',
                label: 'All Pages (Read-Only)'
            });
            endpoints.push({
                url: `${localUrl}/control`,
                type: 'full-app',
                label: 'Full Control'
            });

            // Add page-specific endpoints (using query parameters)
            if (pages && pages.length > 0) {
                pages.forEach(page => {
                    const slug = this.pageNameToSlug(page.name);
                    endpoints.push({
                        url: `${localUrl}?page=${slug}`,
                        type: 'page',
                        label: `${page.name} (Read-Only)`,
                        pageId: page.id,
                        pageName: page.name
                    });
                });
            }
        }

        baseUrls.forEach(base => {
            // Add read-only endpoint
            endpoints.push({
                url: base.url,
                type: 'read-only',
                label: 'All Pages (Read-Only)'
            });
            // Add full app endpoint
            endpoints.push({
                url: `${base.url}/control`,
                type: 'full-app',
                label: 'Full Control'
            });

            // Add page-specific endpoints (using query parameters)
            if (pages && pages.length > 0) {
                pages.forEach(page => {
                    const slug = this.pageNameToSlug(page.name);
                    endpoints.push({
                        url: `${base.url}?page=${slug}`,
                        type: 'page',
                        label: `${page.name} (Read-Only)`,
                        pageId: page.id,
                        pageName: page.name
                    });
                });
            }
        });

        return endpoints;
    }
}

export default DashboardWebServer;