// Background script for Browser Assistant
importScripts('editor-bridge.js', 'detached-panel-background.js', 'presentation-workspace.js');
if (typeof initPresentationWorkspaceBackground === 'function') initPresentationWorkspaceBackground();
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
        const retiredKeys = new Set([
            'assistantMobileEnabled',
            'assistantMobileToken',
            'assistantMobilePublicUrl',
            'assistantErpCloudGatewaySync',
            'assistantErpEnabled',
            'assistantErpToken',
            'assistantErpOrigins',
            'assistantErpLastSync',
        ]);
        const keys = Object.keys(await storage.get()).filter(key =>
            key === 'assistantJournalReminderConfig'
            || key.startsWith('assistantJournalReminder:')
            || retiredKeys.has(key));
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
    if (typeof request.action === 'string' && request.action.startsWith('presentation:')) {
        if (sender.id !== chrome.runtime.id) {
            sendResponse({ok: false, error: 'Blocked untrusted presentation workspace request.'});
            return false;
        }
        if (typeof handlePresentationWorkspaceMessage === 'function') {
            return handlePresentationWorkspaceMessage(request, sendResponse);
        }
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
    if (request.action === 'pasteEditorCode') {
        let senderUrl: URL | null = null;
        try { senderUrl = new URL(sender.url || sender.tab?.url || ''); } catch { /* Invalid sender rejected below. */ }
        if (!sender.tab?.id || sender.id !== chrome.runtime.id || !senderUrl
            || !['https:', 'http:'].includes(senderUrl.protocol)
            || typeof request.code !== 'string' || !request.code || request.code.length > 100000
            || (request.targetFile !== undefined && request.targetFile !== null && (typeof request.targetFile !== 'string' || request.targetFile.length > 200 || request.targetFile.includes('..')))
            || (request.language !== undefined && request.language !== null && (typeof request.language !== 'string' || request.language.length > 40))
            || (request.workspace !== undefined && request.workspace !== null && (typeof request.workspace !== 'string' || !/^[a-z0-9]{1,32}$/i.test(request.workspace)))) {
            sendResponse({ ok: false, error: 'Invalid editor paste request.' });
            return false;
        }
        const args: [string, string | null, string | null] = [
            request.code,
            request.targetFile ?? null,
            request.language ?? null,
        ];
        const runPasteInTab = async (tabId: number): Promise<AssistantMessageResponse | null> => {
            const results = await chrome.scripting.executeScript({
                target: { tabId, allFrames: true },
                world: 'MAIN',
                func: browserAssistantPasteEditor,
                args,
            });
            const frameResults = results.map(entry => entry.result as AssistantMessageResponse | null | undefined).filter((item): item is AssistantMessageResponse => Boolean(item));
            return frameResults.find(item => item.ok) || frameResults[0] || null;
        };
        (async () => {
            const direct = await runPasteInTab(sender.tab.id);
            if (direct) return direct;
            if (senderUrl.origin === 'https://learning.ccbp.in' && typeof chrome.tabs?.query === 'function') {
                const questionId = senderUrl.pathname.match(/^\/question\/([a-f0-9-]{36})\/?$/i)?.[1];
                const tabs = await chrome.tabs.query({ windowId: sender.tab.windowId });
                const isCcbpIde = (tab: chrome.tabs.Tab) => {
                    try {
                        const url = new URL(tab.url || tab.pendingUrl || '');
                        return (url.origin === 'https://learning.ccbp.in' && /^\/ide\/[a-z0-9]+\/?$/i.test(url.pathname))
                            || (url.origin === 'https://ide.ccbp.in' && /^\/playground\/[a-z0-9]+\/?$/i.test(url.pathname));
                    } catch { return false; }
                };
                let matches = tabs.filter(tab => {
                    if (!tab.id || tab.id === sender.tab.id || !isCcbpIde(tab)) return false;
                    try {
                        const url = new URL(tab.url || tab.pendingUrl || '');
                        if (questionId && url.searchParams.get('q_id') === questionId) return true;
                        if (request.workspace && url.pathname.split('/')[2] === request.workspace) return true;
                        return false;
                    } catch { return false; }
                });
                if (!matches.length) {
                    matches = tabs.filter(tab => tab.id && tab.id !== sender.tab.id && isCcbpIde(tab));
                }
                if (matches.length === 1) {
                    const ideTab = matches[0];
                    let res = await runPasteInTab(ideTab.id);
                    if (res && !res.ok && res.needsActiveTab && typeof chrome.tabs?.update === 'function') {
                        if (typeof ideTab.windowId === 'number') {
                            await chrome.windows?.update?.(ideTab.windowId, { focused: true }).catch(() => {});
                        }
                        await chrome.tabs.update(ideTab.id, { active: true });
                        await new Promise(resolve => setTimeout(resolve, 150));
                        res = await runPasteInTab(ideTab.id);
                    }
                    return res || { ok: false, error: 'CCBP IDE editor is still loading. Switch to the IDE tab and try Paste.' };
                }
                if (matches.length > 1) {
                    return { ok: false, error: 'Multiple CCBP IDE tabs are open. Focus the target IDE tab and press Paste.' };
                }
            }
            return { ok: false, error: 'No active code editor or CCBP IDE found. Open the IDE or click the editor first.' };
        })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
        return true;
    }
    if (request.action === 'codingEditor') {
        let protocol = '';
        try { protocol = new URL(sender.url).protocol; } catch { /* Invalid senders are rejected below. */ }
        if (!sender.tab || sender.id !== chrome.runtime.id || !['https:', 'http:'].includes(protocol)
            || !['read', 'write', 'readProject', 'writeProject', 'inspect', 'inspectAny'].includes(request.operation)
            || (request.operation.endsWith('Project') && new URL(sender.url).origin !== 'https://learning.ccbp.in')) {
            sendResponse({ ok: false, error: 'Editor access is not authorized.' });
            return false;
        }
        if (request.operation === 'inspect') {
            chrome.scripting.executeScript({target:{tabId:sender.tab.id,frameIds:[sender.frameId || 0]},world:'MAIN',
                func:browserAssistantInspectEditor,args:[request.selector]})
                .then(results => sendResponse(results[0]?.result || {ok:false,error:'Editor unavailable.'}))
                .catch(error => sendResponse({ok:false,error:error.message}));
            return true;
        }
        if (request.operation === 'inspectAny') {
            chrome.scripting.executeScript({target:{tabId:sender.tab.id,allFrames:true},world:'MAIN',
                func:browserAssistantInspectEditor,args:['']})
                .then(results => {
                    const hits = results
                        .map(entry => entry.result as AssistantMessageResponse | undefined)
                        .filter((item): item is AssistantMessageResponse => Boolean(item?.ok));
                    sendResponse(hits.length === 1 ? hits[0] : {ok:false,error:hits.length > 1 ? 'Multiple editors are open.' : 'Editor unavailable.'});
                })
                .catch(error => sendResponse({ok:false,error:error.message}));
            return true;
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
                '/agent/sessions/heartbeat': ['POST'],
                '/agent/memory/experiences': ['GET'],
                '/agent/memory/omnimind/health': ['GET'],
                '/agent/memory/omnimind/tasks': ['GET'],
            };
            const path = typeof request.path === 'string' ? request.path : '';
            const method = request.method || 'POST';
            const taskMatch = /^\/agent\/tasks\/[a-zA-Z0-9_-]{1,64}(?:\/(approve|cancel|pause|resume|step|recover|report|omnimind-save|omnimind-checkpoint))?$/.test(path);
            const sessionDeleteMatch = /^\/agent\/sessions\/[a-zA-Z0-9_-]{4,64}$/.test(path) && method === 'DELETE';
            const memoryDeleteMatch = /^\/agent\/memory\/experiences\/[a-zA-Z0-9_-]{4,64}$/.test(path) && method === 'DELETE';
            const routeAllowed = allowedAgentRoutes[path]?.includes(method)
                || sessionDeleteMatch
                || memoryDeleteMatch
                || (taskMatch && (method === 'GET' || (method === 'POST' && /\/(approve|cancel|pause|resume|step|recover|omnimind-save|omnimind-checkpoint)$/.test(path))));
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

    // Unknown action — respond immediately so the sender doesn't hang
    sendResponse({ error: `Unknown action: ${request.action}` });
    return false;
});
