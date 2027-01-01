// Minimal default-dormant bootstrap for Phase 2 Agentic V3.
// Exits with zero DOM/network side effects when assistantAgenticEnabled !== true.
(function () {
    if (!chrome.storage?.local) return;
    let bootRequested = false;

    async function syncAgenticActivation() {
        try {
            const saved = await chrome.storage.local.get(['assistantAgenticEnabled']);
            if (saved?.assistantAgenticEnabled === true) {
                if (window.BrowserAssistantAgenticMonitor) {
                    await window.BrowserAssistantAgenticMonitor.mount();
                    return;
                }
                if (!bootRequested) {
                    bootRequested = true;
                    const res = await chrome.runtime.sendMessage({action: 'agent:bootstrap'}).catch(() => null);
                    if (!res?.ok) bootRequested = false;
                }
            } else {
                bootRequested = false;
                window.BrowserAssistantAgenticMonitor?.unmount();
            }
        } catch { /* Extension reload or restricted context is ignored safely. */ }
    }

    chrome.storage.local.onChanged?.addListener(changes => {
        if ('assistantAgenticEnabled' in changes) {
            void syncAgenticActivation();
        }
    });

    void syncAgenticActivation();
})();
