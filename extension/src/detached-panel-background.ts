/* A single window and explicit source tab survive service-worker suspension. */
interface DetachedPanelSession {
    windowId: number;
    targetTabId: number;
    token: string;
}

const DETACHED_PANEL_KEY = 'assistantDetachedPanel';
const DETACHED_PANEL_MODE = 'assistantPanelMode';
const DETACHED_UPDATE_KEY = 'assistantDetachedPanelUpdate';
const detachedPage = () => chrome.runtime.getURL('detached-panel.html');
let detachedPanelQueue: Promise<unknown> = Promise.resolve();

function serializeDetachedPanel<T>(action: () => Promise<T>): Promise<T> {
    const result = detachedPanelQueue.then(action);
    detachedPanelQueue = result.catch(() => undefined);
    return result;
}

async function detachedPanelSession(): Promise<DetachedPanelSession | undefined> {
    return (await chrome.storage.session.get<{[DETACHED_PANEL_KEY]?: DetachedPanelSession}>(DETACHED_PANEL_KEY))[DETACHED_PANEL_KEY];
}

function messagePanelTab(tabId: number, message: object) {
    return chrome.tabs.sendMessage(tabId, message, {frameId: 0});
}

async function releasePanelTab(session: DetachedPanelSession) {
    await messagePanelTab(session.targetTabId, {action: 'assistantPanelDetach', token: session.token})
        .catch(() => undefined);
}

async function openDetachedPanel(tabId: number, restore?: chrome.windows.CreateData) {
    const tab = await chrome.tabs.get(tabId);
    if ((!restore && !tab.active) || !/^https?:\/\//.test(tab.url || '')) {
        throw Error('Open the toolbar on the web tab you want to control.');
    }
    const ready = await messagePanelTab(tabId, {action: 'assistantPanelPing'}).catch(() => null);
    if (!ready?.ok) throw Error('Refresh the web tab to load Browser Assistant, then try again.');

    let previous = await detachedPanelSession();
    const existing = previous && await chrome.windows.get(previous.windowId, {populate: true}).catch(() => null);
    if (previous && !existing?.tabs?.some(item => (item.url || item.pendingUrl) === detachedPage())) {
        await releasePanelTab(previous);
        await chrome.storage.session.remove(DETACHED_PANEL_KEY);
        previous = undefined;
    }

    const created = previous ? undefined : await chrome.windows.create({
        url: detachedPage(), type: 'popup', width: 420, height: 690, focused: true, ...restore,
    });
    const windowId = previous?.windowId ?? created?.id;
    if (windowId === undefined) throw Error('Chrome could not open the separate panel.');
    try {
        if (previous && previous.targetTabId !== tabId) await releasePanelTab(previous);
        const session = previous?.targetTabId === tabId ? previous : {windowId, targetTabId: tabId, token: crypto.randomUUID()};
        await chrome.storage.session.set({[DETACHED_PANEL_KEY]: session});
        await chrome.storage.local.set({[DETACHED_PANEL_MODE]: 'separate'});
        if (previous) {
            const updateData: chrome.windows.UpdateInfo = {focused: true, state: 'normal'};
            if (restore) {
                if (typeof restore.left === 'number' && Number.isFinite(restore.left)) updateData.left = Math.round(restore.left);
                if (typeof restore.top === 'number' && Number.isFinite(restore.top)) updateData.top = Math.round(restore.top);
                if (typeof restore.width === 'number' && Number.isFinite(restore.width) && restore.width >= 200) updateData.width = Math.round(restore.width);
                if (typeof restore.height === 'number' && Number.isFinite(restore.height) && restore.height >= 200) updateData.height = Math.round(restore.height);
            }
            await chrome.windows.update(windowId, updateData);
        }
    } catch (error) {
        if (created?.id !== undefined) {
            await chrome.storage.session.remove(DETACHED_PANEL_KEY).catch(() => undefined);
            await chrome.windows.remove(created.id).catch(() => undefined);
        }
        throw error;
    }
    return {ok: true};
}

async function rememberDetachedPanelForUpdate(version: string) {
    const session = await detachedPanelSession();
    if (!session) return;
    const panel = await chrome.windows.get(session.windowId).catch(() => null);
    if (!panel) return;
    const hasNormalBounds = (!panel.state || panel.state === 'normal')
        && typeof panel.left === 'number' && Number.isFinite(panel.left)
        && typeof panel.top === 'number' && Number.isFinite(panel.top)
        && typeof panel.width === 'number' && Number.isFinite(panel.width) && panel.width >= 200
        && typeof panel.height === 'number' && Number.isFinite(panel.height) && panel.height >= 200;
    const bounds: chrome.windows.CreateData = hasNormalBounds
        ? {left: Math.round(panel.left!), top: Math.round(panel.top!), width: Math.round(panel.width!), height: Math.round(panel.height!)}
        : {width: 420, height: 690};
    await chrome.storage.local.set({[DETACHED_UPDATE_KEY]: {
        version, targetTabId: session.targetTabId, bounds,
    }});
}

async function restoreDetachedPanelAfterUpdate() {
    const stored = (await chrome.storage.local.get<{
        [DETACHED_UPDATE_KEY]?: {version: string; targetTabId: number; bounds?: chrome.windows.CreateData};
    }>(DETACHED_UPDATE_KEY))[DETACHED_UPDATE_KEY];
    if (!stored) return;
    await chrome.storage.local.remove(DETACHED_UPDATE_KEY);
    if (stored.version !== chrome.runtime.getManifest().version) return;
    const raw = stored.bounds || {};
    const safeBounds: chrome.windows.CreateData = {focused: false};
    if (typeof raw.width === 'number' && Number.isFinite(raw.width) && raw.width >= 200) safeBounds.width = Math.round(raw.width);
    if (typeof raw.height === 'number' && Number.isFinite(raw.height) && raw.height >= 200) safeBounds.height = Math.round(raw.height);
    if (typeof raw.left === 'number' && Number.isFinite(raw.left) && raw.left > -10000) safeBounds.left = Math.round(raw.left);
    if (typeof raw.top === 'number' && Number.isFinite(raw.top) && raw.top > -10000) safeBounds.top = Math.round(raw.top);
    await serializeDetachedPanel(() => openDetachedPanel(stored.targetTabId, safeBounds));
}

function browserAssistantDetachedMessage(request: AssistantMessage, sender: chrome.runtime.MessageSender, reply: (data: unknown) => void) {
    if (sender.id !== chrome.runtime.id) {reply({error: 'Extension sender required.'}); return false;}
    void serializeDetachedPanel(async () => {
        if (request.action === 'panel:open' && sender.url === chrome.runtime.getURL('popup.html')) {
            if (!Number.isInteger(request.targetTabId)) throw Error('Choose a web tab first.');
            return openDetachedPanel(request.targetTabId);
        }

        const session = await detachedPanelSession();
        if (request.action === 'panel:target-status' && sender.tab && sender.frameId === 0) {
            return {token: session?.targetTabId === sender.tab.id ? session.token : ''};
        }
        if (sender.url !== detachedPage() || !session || sender.tab?.windowId !== session.windowId) {
            throw Error('Open the separate panel from the Browser Assistant toolbar on a web tab.');
        }

        if (request.action === 'panel:return') {
            await chrome.storage.local.set({[DETACHED_PANEL_MODE]: 'floating'});
            await chrome.storage.session.remove(DETACHED_PANEL_KEY);
            await releasePanelTab(session);
            await chrome.windows.remove(session.windowId).catch(() => undefined);
            return {ok: true};
        }

        const tab = await chrome.tabs.get(session.targetTabId).catch(() => null);
        if (!tab) throw Error('The selected tab was closed. Open the toolbar on another web tab to reconnect.');
        if (!/^https?:\/\//.test(tab.url || '')) throw Error('Return to a webpage in the selected tab.');
        if (request.action === 'panel:action' && request.token !== session.token) {
            throw Error('The selected tab changed. Try the control again.');
        }

        const response = await messagePanelTab(tab.id, {
            action: request.action === 'panel:snapshot' ? 'assistantPanelSnapshot' : 'assistantPanelAction',
            token: session.token, panelControl: request.panelControl, operation: request.operation, value: request.value,
        }).catch(() => null);
        if (!response) throw Error('Waiting for Browser Assistant in the selected tab. Refresh that tab if needed.');
        return {...response, token: session.token, title: tab.title || new URL(tab.url).hostname, active: tab.active};
    }).then(reply, error => reply({error: error.message}));
    return true;
}

chrome.windows.onRemoved.addListener(windowId => {
    void serializeDetachedPanel(async () => {
        const session = await detachedPanelSession();
        if (session?.windowId !== windowId) return;
        await chrome.storage.session.remove(DETACHED_PANEL_KEY);
        await releasePanelTab(session);
    }).catch(() => {});
});
