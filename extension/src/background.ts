// Background script for Browser Assistant
importScripts('editor-bridge.js', 'detached-panel-background.js');
// A local build writes its release marker after all the scripts are ready.
// Read the files from Chrome's own extension folder, independently of FastAPI.
let updateCheckRunning = false;
let lastWorkspaceCheck = -Infinity;
function parseIpv4Host(hostname: string): number[] | null {
    const clean = hostname.replace(/\.$/, '').toLowerCase();
    if (/^\d+$/.test(clean)) {
        const num = Number(clean);
        if (!Number.isInteger(num) || num < 0 || num > 0xFFFFFFFF) return null;
        return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255];
    }
    const parts = clean.split('.');
    if (parts.length !== 4) return null;
    const octets: number[] = [];
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        octets.push(n);
    }
    return octets;
}

function normalizeHostForSsrf(hostname: string): string {
    return hostname.replace(/^\[|\]$/g, '').split('%')[0].replace(/\.$/, '').toLowerCase();
}

function isLoopbackHost(hostname: string): boolean {
    const host = normalizeHostForSsrf(hostname);
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const ipv4 = parseIpv4Host(host);
    return Boolean(ipv4 && ipv4[0] === 127);
}

function isPrivateOrBlockedHost(hostname: string): 'loopback' | 'private' | null {
    const host = normalizeHostForSsrf(hostname);
    if (!host) return 'private';
    if (isLoopbackHost(host)) return 'loopback';
    if (host === '0.0.0.0' || host === '::' || host === '::0' || host === '0:0:0:0:0:0:0:0'
        || host.endsWith('.local') || host.endsWith('.internal')
        || host === 'metadata' || host === 'metadata.google.internal') {
        return 'private';
    }
    const ipv4 = parseIpv4Host(host);
    if (ipv4) {
        const [a, b] = ipv4;
        if (a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
            || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224) {
            return 'private';
        }
        return null;
    }
    if (host.includes(':')) {
        if (host.startsWith('::ffff:')) {
            const mapped = host.slice(7);
            const mappedIpv4 = parseIpv4Host(mapped);
            if (mappedIpv4) return isPrivateOrBlockedHost(mappedIpv4.join('.'));
            const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
            if (hexMatch) {
                const hi = parseInt(hexMatch[1], 16);
                const lo = parseInt(hexMatch[2], 16);
                return isPrivateOrBlockedHost(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
            }
            return 'private';
        }
        if (host.startsWith('64:ff9b:') || /^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host) || /^ff[0-9a-f]{2}:/i.test(host)) {
            return 'private';
        }
    }
    return null;
}

async function isErpEnabled(): Promise<boolean> {
    if (!chrome.storage?.local) return false;
    const saved = await chrome.storage.local.get('assistantErpEnabled');
    return saved?.assistantErpEnabled === true;
}

async function isMobileEnabled(): Promise<boolean> {
    if (!chrome.storage?.local) return false;
    const saved = await chrome.storage.local.get('assistantMobileEnabled');
    return saved?.assistantMobileEnabled === true;
}

async function erpOrMobileConnection(scope: 'erp' | 'mobile'): Promise<{url: string; token: string}> {
    const base = await backendConnection();
    if (!chrome.storage?.local) return {url: base.url, token: ''};
    const key = scope === 'erp' ? 'assistantErpToken' : 'assistantMobileToken';
    const saved = await chrome.storage.local.get([key, 'assistantMobilePublicUrl', 'assistantErpCloudGatewaySync']);
    const token = typeof saved[key] === 'string' ? saved[key].trim() : '';
    let url = base.url;
    if (saved.assistantErpCloudGatewaySync === true && typeof saved.assistantMobilePublicUrl === 'string' && saved.assistantMobilePublicUrl.trim()) {
        let parsed: URL;
        try {
            parsed = new URL(saved.assistantMobilePublicUrl.trim());
        } catch {
            throw Error('Invalid Mobile Gateway URL in Mobile Connection settings.');
        }
        const blocked = isPrivateOrBlockedHost(parsed.hostname);
        const allowHttpLocal = parsed.protocol === 'http:' && blocked === 'loopback';
        if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash
            || (parsed.protocol !== 'https:' && !allowHttpLocal) || blocked === 'private') {
            throw Error('Mobile Gateway URL must be a plain HTTPS host (private/metadata hosts blocked).');
        }
        url = parsed.origin;
    }
    return {url, token};
}

async function isAgenticEnabled(): Promise<boolean> {
    if (!chrome.storage?.local) return false;
    const saved = await chrome.storage.local.get('assistantAgenticEnabled');
    return saved?.assistantAgenticEnabled === true;
}

async function agenticConnection(): Promise<{url: string; token: string}> {
    const base = await backendConnection();
    if (!chrome.storage?.local) return {url: base.url, token: ''};
    const saved = await chrome.storage.local.get(['assistantAgenticToken']);
    const agentToken = typeof saved.assistantAgenticToken === 'string' ? saved.assistantAgenticToken.trim() : '';
    return {url: base.url, token: agentToken};
}

const LOCAL_BACKEND_URL = 'http://127.0.0.1:8000';

async function backendConnection() {
    if (!chrome.storage?.local) return {url: LOCAL_BACKEND_URL, token: ''};
    const saved = await chrome.storage.local.get(['assistantBackendUrl', 'assistantBackendToken']);
    const rawUrl = typeof saved.assistantBackendUrl === 'string' ? saved.assistantBackendUrl.trim() : '';
    const token = typeof saved.assistantBackendToken === 'string' ? saved.assistantBackendToken.trim() : '';
    if (!rawUrl) return {url: LOCAL_BACKEND_URL, token: ''};
    let parsed: URL;
    try { parsed = new URL(rawUrl); }
    catch { throw Error('Invalid backend URL. Open Backend connection and save a valid server URL.'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    const cleanHost = normalizeHostForSsrf(parsed.hostname);
    if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)
        || (!local && parsed.protocol !== 'https:') || parsed.pathname !== '/' || parsed.search || parsed.hash
        || cleanHost === '169.254.169.254' || cleanHost === 'metadata' || cleanHost.endsWith('.internal')) {
        throw Error('Use a plain HTTPS backend URL, or an HTTP loopback URL for a local server.');
    }
    return {url: parsed.origin, token};
}
async function workspaceVersionFile(file: string) {
    const response = await fetch(`${chrome.runtime.getURL(file)}?workspace=${Date.now()}`, {
        cache: 'no-store', signal: AbortSignal.timeout(4000),
    });
    return response.ok ? (await response.json()).version : null;
}
async function checkWorkspaceUpdate() {
    if (updateCheckRunning || Date.now() - lastWorkspaceCheck < 2500) return;
    updateCheckRunning = true;
    lastWorkspaceCheck = Date.now();
    let preparedAny = false;
    try {
        const current = chrome.runtime.getManifest().version;
        const ready = await workspaceVersionFile('workspace-release.json');
        if (typeof ready !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(ready) || ready === current) return;
        if (await workspaceVersionFile('manifest.json') !== ready) return;
        const tabs = (await chrome.tabs.query({})).filter(tab=>/^https?:\/\//.test(tab.url || ''));
        const states = await Promise.all(tabs.map(async tab=>{
            try {return {tab,state:await chrome.tabs.sendMessage(tab.id,{action:'assistantUpdateStatus'},{frameId:0})};}
            catch {return {tab,state:null};}
        }));
        if (states.some(item=>item.state?.busy)) return;
        for (const {tab,state} of states) {
            if (!state) continue;
            const prepared = await chrome.tabs.sendMessage(tab.id,{action:'assistantPrepareUpdate'},{frameId:0});
            if (!prepared?.ready) {await attachUpdatedPanels();return;}
            preparedAny = true;
        }
        await rememberDetachedPanelForUpdate(ready);
        chrome.runtime.reload();
    } catch {
        // A tab can navigate between the idle and prepare checks.
        if (preparedAny) await attachUpdatedPanels();
    }
    finally {updateCheckRunning=false;}
}
async function attachUpdatedPanels() {
    const manifest=chrome.runtime.getManifest();
    const tabs=(await chrome.tabs.query({})).filter(tab=>/^https?:\/\//.test(tab.url || ''));
    for(const tab of tabs) {
        try {
            const existing=await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>Boolean(document.getElementById('assistant-root'))});
            if(existing[0]?.result) continue;
            for(const group of manifest.content_scripts) {
                await chrome.scripting.insertCSS({target:{tabId:tab.id},files:group.css || []});
                await chrome.scripting.executeScript({target:{tabId:tab.id},files:group.js});
            }
        } catch { /* Chrome may restrict particular sites; leave them alone. */ }
    }
}
chrome.alarms.create('assistant-workspace-update',{periodInMinutes:0.5});
chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name !== 'assistant-workspace-update') return;
    void checkWorkspaceUpdate();
    void updateJournalBadge();
});
chrome.runtime.onInstalled.addListener(details => {
    void attachUpdatedPanels().then(() => restoreDetachedPanelAfterUpdate()).catch(() => {});
    if (details.reason === 'update') void clearRetiredReminderSettings();
});

async function clearRetiredReminderSettings() {
    try {
        const storage = chrome.storage.local;
        const keys = Object.keys(await storage.get()).filter(key =>
            key === 'assistantJournalReminderConfig' || key.startsWith('assistantJournalReminder:'));
        if (keys.length) await storage.remove(keys);
    } catch (error) {
        console.warn('Could not remove retired journal reminder settings.', error);
    }
}

let journalBadgeRevision = 0;
function activeJournalTimers(data: AssistantJournalTimerData, now = Date.now()): AssistantJournalTimer[] {
    const prefix = 'assistantJournalTimer:';
    const timers = new Map<string, number>();
    const last = data.assistantJournalTimer;
    if (typeof last?.path === 'string') timers.set(last.path.replace(/\/$/, ''), last.deadline);
    for (const [key, deadline] of Object.entries(data)) {
        if (key.startsWith(prefix) && typeof deadline === 'number') timers.set(key.slice(prefix.length), deadline);
    }
    return [...timers].filter(([path, deadline]) => /^\/modules\/reflective-journal\/[^/]+$/.test(path) &&
        Number.isFinite(deadline) && deadline > now && !data[`assistantJournalConfirmed:${path}`])
        .map(([path, deadline]) => ({path, deadline})).sort((a, b) => a.deadline - b.deadline);
}

async function updateJournalBadge() {
    const storage = chrome.storage?.local;
    if (!storage || !chrome.action) return;
    const revision = ++journalBadgeRevision;
    try {
        const timers = activeJournalTimers(await storage.get<AssistantJournalTimerData>());
        const remaining = timers[0]?.deadline - Date.now();
        if (revision !== journalBadgeRevision) return;
        const minutes = Math.ceil(remaining / 60000);
        const active = Number.isFinite(minutes) && minutes > 0;
        const text = active ? (remaining < 60000 ? '<1m' : minutes > 999 ? '999+' : `${minutes}m`) : '';
        await Promise.all([
            chrome.action.setBadgeText({text}),
            chrome.action.setBadgeBackgroundColor({color: '#111315'}),
            chrome.action.setTitle({title: active ? `Browser Assistant · ${timers.length > 1 ? 'Next journal' : 'Journal'}: about ${minutes} min left` : 'Browser Assistant'}),
        ]);
    } catch { /* Retry when the timer changes or on the next alarm. */ }
}

chrome.storage?.local.onChanged?.addListener(changes => {
    if (Object.keys(changes).some(key => key.startsWith('assistantJournalTimer') || key.startsWith('assistantJournalConfirmed:'))) {
        void updateJournalBadge();
    }
});
void updateJournalBadge();

// Browser-level shortcuts from manifest.commands. They still work when a site
// swallows keydown events or focus sits in a subframe.
chrome.commands?.onCommand.addListener(async (command: string) => {
    const match = /^panel-(open|close|vision|minimal)$/.exec(command);
    if (!match) return;
    const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    if (!tab?.id) return;
    try { await chrome.tabs.sendMessage(tab.id, {action: `panel:${match[1]}`}, {frameId: 0}); }
    catch { /* Not a page the assistant can run on. */ }
});

chrome.runtime.onMessage.addListener((request: AssistantMessage, sender, sendResponse) => {
    if (!request || typeof request.action !== 'string') {
        sendResponse({error:'Invalid extension message'}); return false;
    }
    if (request.action === 'checkWorkspaceUpdate' && sender.id === chrome.runtime.id) {
        sendResponse({ok:true});
        void checkWorkspaceUpdate();
        return false;
    }
    if (['panel:open', 'panel:snapshot', 'panel:action', 'panel:return', 'panel:target-status'].includes(request.action)) {
        if (request.action === 'panel:snapshot' && sender.id === chrome.runtime.id) void checkWorkspaceUpdate();
        return browserAssistantDetachedMessage(request, sender, sendResponse);
    }
    if (request.action === 'journalCountdowns' && sender.id === chrome.runtime.id) {
        chrome.storage.local.get<AssistantJournalTimerData>().then(data => sendResponse(activeJournalTimers(data)))
            .catch(() => sendResponse([]));
        return true;
    }
    if (request.action === 'questionImage') {
        let url;
        let senderUrl: URL | null = null;
        try { url=new URL(request.url); } catch {}
        try { senderUrl=new URL(sender.url || sender.tab?.url || ''); } catch {}
        if (sender.id !== chrome.runtime.id || !sender.tab || !/^https?:/.test(sender.url || '')
            || !url || !['https:','http:'].includes(url.protocol) || url.username || url.password) {
            sendResponse({error:'Question image access is not authorized.'}); return false;
        }
        const hostBlock = isPrivateOrBlockedHost(url.hostname);
        if (hostBlock === 'private' || (hostBlock === 'loopback' && !(senderUrl && isLoopbackHost(senderUrl.hostname)))) {
            sendResponse({error:'Private or loopback question image addresses are not authorized.'});
            return false;
        }
        (async()=>{
            const response=await fetch(url.href,{credentials:'omit',redirect:'error',signal:AbortSignal.timeout(10000)});
            if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('Question image download failed.');
            if (Number(response.headers.get('content-length')) > 10000000) throw new Error('Question image is too large.');
            const reader=response.body.getReader(); const parts=[]; let size=0;
            while (true) {
                const {done,value}=await reader.read();if(done)break;
                size+=value.length;if(size>10000000){await reader.cancel();throw new Error('Question image is too large.');}parts.push(value);
            }
            let binary='';for(const part of parts)for(let i=0;i<part.length;i+=8192)binary+=String.fromCharCode(...part.subarray(i,i+8192));
            return {dataUrl:`data:${response.headers.get('content-type').split(';')[0]};base64,${btoa(binary)}`};
        })().then(sendResponse).catch(error=>sendResponse({error:error.message}));
        return true;
    }
    if (request.action === 'mcqSnippets') {
        let allowed = false;
        // Chrome's document URL may retain the route where this SPA first
        // loaded. This read-only bridge must also work after in-page navigation
        // and on review routes. Keep the exact portal origin and sender checks;
        // use the tab URL only for a top frame with no document URL.
        try {
            const topFrame = sender.frameId === undefined || sender.frameId === 0;
            const url = new URL(sender.url || (topFrame ? sender.tab?.url : ''));
            allowed = url.origin === 'https://learning.ccbp.in';
        } catch {}
        if (!sender.tab || sender.id !== chrome.runtime.id || !allowed) {sendResponse({ok:false,error:'Full snippet access is unavailable on this page/frame.'});return false;}
        chrome.scripting.executeScript({target:{tabId:sender.tab.id,frameIds:[sender.frameId || 0]},world:'MAIN',func:browserAssistantReadMcqSnippets})
            .then(results=>sendResponse(results[0]?.result || {ok:false,error:(results[0] as typeof results[0] & { error?: { message?: string } })?.error?.message || 'The snippet reader returned no result. The page may still be loading.'}))
            .catch(error=>sendResponse({ok:false,error:error.message}));
        return true;
    }
    if (request.action === 'orderingDrag') {
        if (!sender.tab || sender.id !== chrome.runtime.id || !sender.url?.startsWith('https://learning.ccbp.in/')) {
            sendResponse({ ok: false }); return false;
        }
        chrome.scripting.executeScript({
            target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] }, world: 'MAIN',
            func: browserAssistantOrderingDrag, args: [request.prompt, request.options, request.from, request.to],
        }).then(results => sendResponse(results[0]?.result || { ok: false }))
            .catch(error => sendResponse({ ok: false, error: error.message }));
        return true;
    }
    if (['focusOnlineIde','inspectOnlineIde','runOnlineIde','onlineIdeStatus'].includes(request.action)) {
        const questionPath = /^\/question\/([a-f0-9-]{36})\/?$/i;
        let questionId;
        try {
            const page = new URL(sender.tab.url || sender.url);
            const source = new URL(sender.url);
            if (page.origin === 'https://learning.ccbp.in' && source.origin === page.origin) {
                questionId = page.pathname.match(questionPath)?.[1];
            }
        } catch { /* Only a portal question tab can request its IDE. */ }
        if (!questionId || sender.id !== chrome.runtime.id || sender.frameId > 0) {
            sendResponse({ok:false,error:'Online IDE access requires the portal question tab.'});
            return false;
        }
        (async () => {
            const tabs = await chrome.tabs.query({windowId: sender.tab.windowId});
            const matches = tabs.filter(tab => {
                try {
                    const url = new URL(tab.url || tab.pendingUrl);
                    return url.origin === 'https://learning.ccbp.in' && /^\/ide\/[a-z0-9]+\/?$/i.test(url.pathname)
                        && url.searchParams.get('q_id') === questionId;
                } catch { return false; }
            });
            const ide = matches.find(tab => tab.active) || matches[0];
            if (request.action !== 'focusOnlineIde') {
                if (!ide || matches.length !== 1) return {ok:false,error:'A unique IDE tab for this question is required.'};
                const workspace = new URL(ide.url || ide.pendingUrl).pathname.split('/')[2];
                if (request.workspace !== workspace || !/^[a-z0-9]{6,24}$/i.test(workspace)
                    || request.token?.length !== 36 || !/^[a-f0-9-]{36}$/.test(request.token || '')) return {ok:false,error:'The portal submit command and IDE workspace do not match.'};
                if (request.action !== 'onlineIdeStatus' && !ide.active) {
                    return {ok:false,error:'Keep the matching IDE tab active while inspecting or updating its code.'};
                }
                const validFile = typeof request.targetFile === 'string'
                    && request.targetFile === request.targetFile.trim()
                    && !request.targetFile.includes('..')
                    && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.js$/.test(request.targetFile);
                if (request.targetFile !== undefined && !validFile) {
                    return {ok:false,error:'A safe JavaScript filename in the current workspace is required.'};
                }
                if (request.action === 'runOnlineIde' && (!ide.active || typeof request.code !== 'string'
                    || !request.code.trim() || new TextEncoder().encode(request.code).length > 12000
                    || !validFile || typeof request.expected !== 'string'
                    || new TextEncoder().encode(request.expected).length > 12000)) {
                    return {ok:false,error:'A verified target filename and original source are required; source must be at most 12 KB.'};
                }
                const results = await chrome.scripting.executeScript({target:{tabId:ide.id,allFrames:true},world:'MAIN',
                    func:browserAssistantOnlineIde,
                    args:[request.action,workspace,questionId,request.token,request.action === 'runOnlineIde' ? request.code : null,
                        request.targetFile,request.action === 'runOnlineIde' ? request.expected : null]});
                const frameResults = results.map(entry=>entry.result).filter(Boolean);
                return frameResults.length === 1 ? frameResults[0] : {ok:false,retry:true,error:'The IDE workspace is still opening.'};
            }
            if (ide && !ide.active) await chrome.tabs.update(ide.id, {active:true});
            return {ok:true,found:Boolean(ide)};
        })().then(sendResponse).catch(error=>sendResponse({ok:false,error:error.message}));
        return true;
    }
    if (request.action === 'codingEditor') {
        let protocol = '';
        try { protocol = new URL(sender.url).protocol; } catch { /* Invalid senders are rejected below. */ }
        if (!sender.tab || sender.id !== chrome.runtime.id || !['https:', 'http:'].includes(protocol)
            || !['read', 'write', 'readProject', 'writeProject'].includes(request.operation)
            || (request.operation.endsWith('Project') && new URL(sender.url).origin !== 'https://learning.ccbp.in')) {
            sendResponse({ ok: false, error: 'Editor access is not authorized.' });
            return false;
        }
        chrome.scripting.executeScript({
            target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] }, world: 'MAIN',
            func: browserAssistantEditor, args: [request.operation, request.selector, request.expected ?? null, request.value ?? null],
        }).then(results => sendResponse(results[0]?.result || { ok: false, error: 'Editor unavailable.' }))
            .catch(error => sendResponse({ ok: false, error: error.message }));
        return true;
    }
    if (request.action === "captureVisibleTab") {
        if (sender.id !== chrome.runtime.id || !sender.tab || !/^https?:\/\//.test(sender.url || sender.tab.url || '')) {
            sendResponse({error:'Screenshot access is not authorized.'}); return false;
        }
        // A tab can lose focus while capture is queued. Never capture another
        // tab/window and send that screenshot with the requesting page's URL.
        const activeTab = () => chrome.tabs.query({active:true,windowId:sender.tab.windowId});
        const isTarget = active => active.length === 1 && active[0].id === sender.tab.id
            && (!request.url || active[0].url === request.url);
        activeTab().then(active => {
            if (!isTarget(active)) {
                sendResponse({error:'The requesting tab is no longer active. Focus it and try Vision Scan again.'}); return;
            }
            chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" }, (dataUrl) => {
            if (chrome.runtime.lastError) {
                console.error("Capture failed:", chrome.runtime.lastError.message);
                sendResponse({ error: chrome.runtime.lastError.message });
            } else {
                void activeTab().then(current => sendResponse(isTarget(current) ? {dataUrl}
                    : {error:'The selected tab changed during capture. Try Vision Scan again.'}))
                    .catch(() => sendResponse({error:'Could not verify the active screenshot tab.'}));
            }
            });
        }).catch(()=>sendResponse({error:'Could not verify the active screenshot tab.'}));
        return true; // Keep the message channel open for async response
    }

    if (request.action === "apiRequest") {
        const allowedMethods = {'/health':['GET'],'/solve':['POST'],'/solve-vision':['POST'],
            '/history':['GET','POST','DELETE'],'/automation-history':['GET','PUT'],'/journal':['POST']};
        const method = request.method || 'POST';
        if (sender.id !== chrome.runtime.id || !allowedMethods[request.path]?.includes(method)) {
            sendResponse({ error: "Blocked API sender, path or method" });
            return false;
        }
        let body;
        try { body = request.body === undefined ? undefined : JSON.stringify(request.body); }
        catch { sendResponse({error:'Invalid API request body'}); return false; }
        // Chrome documents an API pulse for bounded long-running operations.
        // Keep only an active inference request alive; never run an idle timer.
        const longRequest = ['/solve','/solve-vision','/journal'].includes(request.path);
        const keepAlive = longRequest && typeof chrome.runtime.getPlatformInfo === 'function'
            ? setInterval(()=>chrome.runtime.getPlatformInfo(()=>{ void chrome.runtime.lastError; }),25000) : null;
        const sendToBackend = ({url, token}: {url: string; token: string}) => fetch(`${url}${request.path}`, {
            signal: AbortSignal.timeout(['/solve', '/solve-vision', '/journal'].includes(request.path) ? 360000 : 8000),
            method,
            headers: { "Content-Type": "application/json", ...(token ? {Authorization: `Bearer ${token}`} : {}) },
            body,
            redirect: 'error',
        });
        const backendRequest = chrome.storage?.local
            ? backendConnection().then(sendToBackend)
            : sendToBackend({url: LOCAL_BACKEND_URL, token: ''});
        backendRequest
            .then(async (response) => {
                const text = await response.text();
                let data;
                try { data = text ? JSON.parse(text) : {}; }
                catch { data = { detail: text || "Unexpected server response" }; }
                sendResponse({ ok: response.ok, status: response.status, data });
            })
            .catch(error => sendResponse({ error: error.name === 'TimeoutError' ? 'Backend request timed out.'
                : /backend URL|Backend connection|loopback URL/.test(error.message) ? error.message
                : 'Backend is offline. Check the configured server.' }))
            .finally(()=>{if(keepAlive !== null)clearInterval(keepAlive);});
        return true;
    }

    if (request.action.startsWith('agent:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({error: 'Blocked Agentic sender'});
            return false;
        }
        if (request.action === 'agent:status') {
            (async () => {
                const enabled = await isAgenticEnabled();
                const saved = chrome.storage?.local ? await chrome.storage.local.get(['assistantAgenticOrigins']) : {};
                const origins = Array.isArray(saved?.assistantAgenticOrigins) ? saved.assistantAgenticOrigins : [];
                return {ok: true, enabled, origins};
            })().then(sendResponse).catch(error => sendResponse({error: error.message}));
            return true;
        }
        if (request.action === 'agent:bootstrap') {
            (async () => {
                if (!sender.tab?.id || !/^https?:/.test(sender.url || sender.tab.url || '')) {
                    return {ok: false, enabled: false, error: 'Agentic bootstrap requires a web tab.'};
                }
                if (!(await isAgenticEnabled())) {
                    return {ok: true, enabled: false};
                }
                await chrome.scripting?.executeScript({
                    target: {tabId: sender.tab.id, frameIds: [sender.frameId || 0]},
                    files: ['agentic-policy.js', 'agentic-extractor.js', 'agentic-executor.js', 'agentic-monitor.js'],
                });
                return {ok: true, enabled: true};
            })().then(sendResponse).catch(error => sendResponse({ok: false, error: error.message}));
            return true;
        }
        if (request.action === 'agent:api') {
            const allowedAgentRoutes: Record<string, string[]> = {
                '/agent/status': ['GET'],
                '/agent/plan': ['POST'],
                '/agent/tasks': ['GET', 'POST'],
            };
            const path = typeof request.path === 'string' ? request.path : '';
            const method = request.method || 'POST';
            const taskMatch = /^\/agent\/tasks\/[a-zA-Z0-9_-]{1,64}(?:\/(approve|cancel|pause|resume|step))?$/.test(path);
            const routeAllowed = allowedAgentRoutes[path]?.includes(method)
                || (taskMatch && (method === 'GET' || (method === 'POST' && /\/(approve|cancel|pause|resume|step)$/.test(path))));
            if (!routeAllowed) {
                sendResponse({error: 'Blocked Agentic API path or method'});
                return false;
            }
            (async () => {
                if (!(await isAgenticEnabled())) {
                    return {ok: false, status: 403, error: 'Agentic mode is disabled.'};
                }
                const {url, token} = await agenticConnection();
                if (!token) {
                    return {ok: false, status: 401, error: 'Agentic API token is required in popup settings.'};
                }
                let body: string | undefined;
                try { body = request.body === undefined ? undefined : JSON.stringify(request.body); }
                catch { return {error: 'Invalid Agentic request body'}; }
                const response = await fetch(`${url}${path}`, {
                    signal: AbortSignal.timeout(60000),
                    method,
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${token}`,
                    },
                    body,
                    redirect: 'error',
                });
                const text = await response.text();
                let data;
                try { data = text ? JSON.parse(text) : {}; }
                catch { data = {detail: text || 'Unexpected Agentic server response'}; }
                return {ok: response.ok, status: response.status, data};
            })().then(sendResponse).catch(error => sendResponse({
                error: error.name === 'TimeoutError' ? 'Agentic request timed out.'
                    : /backend URL|Backend connection|loopback URL/.test(error.message) ? error.message
                    : 'Agentic backend is unavailable.',
            }));
            return true;
        }
    }

    if (request.action.startsWith('erp:') || request.action.startsWith('mobile:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({error: 'Blocked ERP/Mobile sender'});
            return false;
        }
        if (request.action === 'erp:status') {
            (async () => {
                const enabled = await isErpEnabled();
                const mobileEnabled = await isMobileEnabled();
                const saved = chrome.storage?.local
                    ? await chrome.storage.local.get(['assistantErpOrigins', 'assistantErpLastSync'])
                    : {};
                const origins = Array.isArray(saved?.assistantErpOrigins) ? saved.assistantErpOrigins : [];
                return {ok: true, enabled, mobileEnabled, origins, lastSync: saved?.assistantErpLastSync || null};
            })().then(sendResponse).catch(error => sendResponse({ok: false, error: error.message}));
            return true;
        }
        if (request.action === 'erp:sync') {
            (async () => {
                if (!(await isErpEnabled())) {
                    return {ok: false, status: 403, error: 'ERP monitoring is disabled.'};
                }
                let senderOrigin = '';
                let cleanSenderUrl = '';
                try {
                    const parsed = new URL(sender.url || sender.tab?.url || '');
                    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid origin');
                    senderOrigin = parsed.origin.toLowerCase();
                    cleanSenderUrl = `${parsed.origin}${parsed.pathname || '/'}`;
                } catch {
                    return {ok: false, status: 403, error: 'ERP sync requires an authorized web tab.'};
                }
                const saved = chrome.storage?.local ? await chrome.storage.local.get(['assistantErpOrigins']) : {};
                const allowed = Array.isArray(saved?.assistantErpOrigins) ? saved.assistantErpOrigins : [];
                if (!allowed.includes(senderOrigin)) {
                    return {ok: false, status: 403, error: 'Origin is not opted in for ERP monitoring.'};
                }
                const {url, token} = await erpOrMobileConnection('erp');
                if (!token) {
                    return {ok: false, status: 401, error: 'ERP API token is required in Mobile Connection settings.'};
                }
                const rawItems = Array.isArray(request.items) ? request.items.slice(0, 100) : [];
                const cleanItems = rawItems.map((entry: any) => ({
                    title: String(entry?.title || '').slice(0, 300),
                    subject: String(entry?.subject || 'General').slice(0, 200),
                    due_at: entry?.due_at ? String(entry.due_at).slice(0, 120) : null,
                    deadline: entry?.deadline ? String(entry.deadline).slice(0, 120) : null,
                    status: String(entry?.status || 'Pending').slice(0, 80),
                    url: String(entry?.url || cleanSenderUrl).split(/[?#]/)[0].slice(0, 2048),
                    ...(entry?.assignment_id ? {assignment_id: String(entry.assignment_id).slice(0, 120)} : {}),
                }));
                const response = await fetch(`${url}/erp/sync/local`, {
                    signal: AbortSignal.timeout(20000),
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
                    body: JSON.stringify({origin_url: cleanSenderUrl, items: cleanItems}),
                    redirect: 'error',
                });
                const text = await response.text();
                let data;
                try { data = text ? JSON.parse(text) : {}; }
                catch { data = {detail: text || 'Unexpected ERP server response'}; }
                if (response.ok && chrome.storage?.local) {
                    await chrome.storage.local.set({
                        assistantErpLastSync: {
                            origin: senderOrigin,
                            discovered_count: data?.discovered_count ?? cleanItems.length,
                            new_count: data?.new_count ?? 0,
                            syncedAt: new Date().toISOString(),
                        },
                    }).catch(() => {});
                }
                return {ok: response.ok, status: response.status, data};
            })().then(sendResponse).catch(error => sendResponse({ok: false, error: error.message}));
            return true;
        }
        if (request.action === 'mobile:api') {
            const path = typeof request.path === 'string' ? request.path : '';
            const method = request.method || 'GET';
            const erpRoutes: Record<string, string[]> = {
                '/erp/status': ['GET'],
                '/erp/submissions': ['GET'],
                '/erp/sync/cloud': ['POST'],
                '/erp/reminders/tick': ['POST'],
            };
            const mobileRoutes: Record<string, string[]> = {
                '/mobile/pairing/start': ['POST'],
                '/mobile/devices': ['GET'],
                '/mobile/preferences': ['GET', 'PUT'],
                '/mobile/summary': ['GET'],
                '/mobile/notifications': ['GET'],
            };
            const devActionMatch = /^\/mobile\/devices\/[a-zA-Z0-9_-]{1,64}(?:\/test)?$/.test(path);
            const isErpRoute = Boolean(erpRoutes[path]?.includes(method));
            const isMobileRoute = Boolean(
                mobileRoutes[path]?.includes(method)
                || (devActionMatch && ((path.endsWith('/test') && method === 'POST') || (!path.endsWith('/test') && method === 'DELETE'))),
            );
            if (!isErpRoute && !isMobileRoute) {
                sendResponse({ok: false, error: 'Blocked ERP/Mobile API path or method'});
                return false;
            }
            (async () => {
                const enabled = isErpRoute ? await isErpEnabled() : await isMobileEnabled();
                if (!enabled) {
                    return {ok: false, status: 403, error: 'ERP/Mobile reminders are disabled.'};
                }
                const {url, token} = await erpOrMobileConnection(isErpRoute ? 'erp' : 'mobile');
                if (!token) {
                    return {ok: false, status: 401, error: `${isErpRoute ? 'ERP' : 'Mobile'} API token is required in settings.`};
                }
                let body: string | undefined;
                if (method !== 'GET' && method !== 'DELETE' && request.body !== undefined) {
                    body = JSON.stringify(request.body);
                }
                const response = await fetch(`${url}${path}`, {
                    signal: AbortSignal.timeout(20000),
                    method,
                    headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
                    body,
                    redirect: 'error',
                });
                const text = await response.text();
                let data;
                try { data = text ? JSON.parse(text) : {}; }
                catch { data = {detail: text || 'Unexpected server response'}; }
                return {ok: response.ok, status: response.status, data};
            })().then(sendResponse).catch(error => sendResponse({ok: false, error: error.message}));
            return true;
        }
    }

    // Unknown action — respond immediately so the sender doesn't hang
    sendResponse({ error: `Unknown action: ${request.action}` });
    return false;
});
