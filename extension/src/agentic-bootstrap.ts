// Minimal default-dormant bootstrap for Phase 2 Agentic V3.
// Exits with zero DOM/network side effects when assistantAgenticEnabled !== true.
(function () {
    if (!chrome.storage?.local) return;
    let bootRequested = false;

    async function syncAgenticActivation() {
        try {
            const privacyKey = window.BrowserAssistantPrivacy?.STATE_KEY || 'assistantPrivacyState';
            const saved = await chrome.storage.local.get(['assistantAgenticEnabled', privacyKey]);
            const rawPrivacy = saved?.[privacyKey] as { aiPaused?: boolean; phase?: string; automationEnabled?: boolean } | undefined;
            const paused = window.BrowserAssistantPrivacy?.isPaused
                ? window.BrowserAssistantPrivacy.isPaused(rawPrivacy)
                : Boolean(rawPrivacy?.aiPaused || (rawPrivacy?.phase && rawPrivacy.phase !== 'NORMAL' && rawPrivacy.phase !== 'COLLABORATIVE_ACTIVE'));
            const collabAutoBlocked = rawPrivacy?.phase === 'COLLABORATIVE_ACTIVE' && rawPrivacy?.automationEnabled === false;
            if (paused || collabAutoBlocked) {
                bootRequested = false;
                if (window.BrowserAssistantAgenticMonitor?.enforcePrivacyPause) {
                    window.BrowserAssistantAgenticMonitor.enforcePrivacyPause();
                } else {
                    window.BrowserAssistantAgenticMonitor?.unmount();
                }
                return;
            }
            if (saved?.assistantAgenticEnabled === true) {
                if (window.BrowserAssistantAgenticMonitor) {
                    await window.BrowserAssistantAgenticMonitor.mount();
                    return;
                }
                if (!bootRequested) {
                    bootRequested = true;
                    await chrome.runtime.sendMessage({action: 'agent:bootstrap'}).catch(() => {
                        bootRequested = false;
                    });
                }
            } else {
                bootRequested = false;
                window.BrowserAssistantAgenticMonitor?.unmount();
            }
        } catch { /* Extension reload or restricted context is ignored safely. */ }
    }

    chrome.storage.local.onChanged?.addListener(changes => {
        const privacyKey = window.BrowserAssistantPrivacy?.STATE_KEY || 'assistantPrivacyState';
        if ('assistantAgenticEnabled' in changes || privacyKey in changes) {
            void syncAgenticActivation();
        }
    });

    void syncAgenticActivation();
})();
