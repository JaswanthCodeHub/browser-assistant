// Background script for Browser Assistant
importScripts('editor-bridge.js', 'detached-panel-background.js');
// A local build writes its release marker after all the scripts are ready.
// Read the files from Chrome's own extension folder, independently of FastAPI.
let updateCheckRunning = false;
let lastWorkspaceCheck = -Infinity;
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
    if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)
        || (!local && parsed.protocol !== 'https:') || parsed.pathname !== '/' || parsed.search || parsed.hash) {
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
const attachingTabs = new Set<number>();

async function cleanupAndAttachTab(tabId: number) {
    const manifest = chrome.runtime.getManifest();
    const groups = manifest?.content_scripts || [];
    if (!groups.length || !chrome.scripting?.executeScript) return false;
    if (attachingTabs.has(tabId)) return false;
    attachingTabs.add(tabId);
    try {
        const ping = await chrome.tabs.sendMessage(tabId, {action: 'assistantPanelPing'}, {frameId: 0}).catch(() => null);
        if (ping?.ok) return false;
        await chrome.scripting.executeScript({
            target: {tabId},
            func: () => {
                document.dispatchEvent(new CustomEvent('browser-assistant-cleanup'));
                for (const id of ['assistant-root', 'assistant-journal', 'assistant-journal-countdown-badge', 'assistant-automation-notice']) {
                    document.getElementById(id)?.remove();
                }
            },
        });
        for (const group of groups) {
            if (group.css?.length) {
                await chrome.scripting.insertCSS({target: {tabId}, files: group.css});
            }
            if (group.js?.length) {
                await chrome.scripting.executeScript({target: {tabId}, files: group.js});
            }
        }
        return true;
    } catch {
        /* Chrome may restrict particular sites; leave them alone. */
        return false;
    } finally {
        attachingTabs.delete(tabId);
    }
}

async function ensureTabAttached(tabId: number) {
    if (!Number.isInteger(tabId) || !chrome.scripting?.executeScript) return;
    try {
        const tab = await chrome.tabs.get(tabId);
        if (!/^https?:\/\//.test(tab?.url || '')) return;
        await cleanupAndAttachTab(tabId);
    } catch { /* Tab may have closed or be restricted. */ }
}

async function attachUpdatedPanels() {
    if (!chrome.scripting?.executeScript) return;
    const tabs = (await chrome.tabs.query({})).filter(tab => /^https?:\/\//.test(tab.url || ''));
    await Promise.all(tabs.map(tab => cleanupAndAttachTab(tab.id)));
}
let activeAttachAndRestore: Promise<void> | null = null;
function ensurePanelsAttachedAndRestored() {
    if (!activeAttachAndRestore) {
        activeAttachAndRestore = attachUpdatedPanels()
            .then(() => restoreDetachedPanelAfterUpdate())
            .catch(() => {})
            .finally(() => { activeAttachAndRestore = null; });
    }
    return activeAttachAndRestore;
}

chrome.alarms.create('assistant-workspace-update',{periodInMinutes:0.5});
chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name !== 'assistant-workspace-update') return;
    void checkWorkspaceUpdate();
    void updateJournalBadge();
});
chrome.runtime.onInstalled.addListener(details => {
    void ensurePanelsAttachedAndRestored();
    if (details.reason === 'update') void clearRetiredReminderSettings();
});
chrome.runtime.onStartup?.addListener(() => {
    void ensurePanelsAttachedAndRestored();
});
chrome.tabs?.onActivated?.addListener(info => {
    void ensureTabAttached(info.tabId);
});
chrome.windows?.onFocusChanged?.addListener(windowId => {
    if (!chrome.tabs?.query || windowId === -1) return;
    void chrome.tabs.query({active: true, windowId}).then(tabs => {
        if (tabs[0]?.id !== undefined) return ensureTabAttached(tabs[0].id);
    }).catch(() => {});
});
if (chrome.scripting?.executeScript && chrome.tabs?.query) {
    void ensurePanelsAttachedAndRestored();
}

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
    if (request.action === 'history:open') {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({error: 'History access is not authorized.'}); return false;
        }
        chrome.tabs.create({url: chrome.runtime.getURL('history.html')})
            .then(() => sendResponse({ok: true}))
            .catch(() => sendResponse({error: 'Could not open saved history. Try again from the assistant.'}));
        return true;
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
        try { url=new URL(request.url); } catch {}
        if (sender.id !== chrome.runtime.id || !sender.tab || !/^https?:/.test(sender.url || '')
            || !url || !['https:','http:'].includes(url.protocol) || url.username || url.password) {
            sendResponse({error:'Question image access is not authorized.'}); return false;
        }
        (async()=>{
            const response=await fetch(url.href,{credentials:'omit',signal:AbortSignal.timeout(10000)});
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
            '/ask':['POST'],
            '/history':['GET','POST','DELETE'],'/automation-history':['GET','PUT'],'/journal':['POST']};
        const method = request.method || 'POST';
        if (sender.id !== chrome.runtime.id || !allowedMethods[request.path]?.includes(method)) {
            sendResponse({ error: "Blocked API sender, path or method" });
            return false;
        }
        // History contains scans from other websites. Never return it to a
        // content script where the webpage can observe the assistant's DOM.
        const readsPrivateHistory = (request.path === '/history' && ['GET', 'DELETE'].includes(method))
            || (request.path === '/automation-history' && method === 'GET');
        if (readsPrivateHistory && sender.url !== chrome.runtime.getURL('history.html')) {
            sendResponse({error: 'Open the extension history page to view or clear saved history.'});
            return false;
        }
        let body;
        try { body = request.body === undefined ? undefined : JSON.stringify(request.body); }
        catch { sendResponse({error:'Invalid API request body'}); return false; }
        // Chrome documents an API pulse for bounded long-running operations.
        // Keep only an active inference request alive; never run an idle timer.
        const longRequest = ['/solve','/solve-vision','/journal','/ask'].includes(request.path);
        const keepAlive = longRequest && typeof chrome.runtime.getPlatformInfo === 'function'
            ? setInterval(()=>chrome.runtime.getPlatformInfo(()=>{ void chrome.runtime.lastError; }),25000) : null;
        const requestTimeoutMs = longRequest ? 360000 : 8000;
        const doFetch = async () => {
            const connection = await backendConnection();
            const send = () => fetch(`${connection.url}${request.path}`, {
                signal: AbortSignal.timeout(requestTimeoutMs), method,
                headers: {"Content-Type": "application/json",
                    ...(connection.token ? {Authorization: `Bearer ${connection.token}`} : {})},
                body,
                // A redirect must never move a private request to another server.
                redirect: 'error',
            });
            try {
                return await send();
            } catch (firstError) {
                if (firstError?.name === 'TimeoutError') throw firstError;
                await new Promise(resolve => setTimeout(resolve, 600));
                return send();
            }
        };
        doFetch()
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

    // Unknown action — respond immediately so the sender doesn't hang
    sendResponse({ error: `Unknown action: ${request.action}` });
    return false;
});
