// Mobile Connection & Smart ERP Sync controls for the Extension Popup.
// Features remain disabled by default until opted in.
(function () {
    const enabledInput = document.querySelector<HTMLInputElement>('#erp-mobile-enabled');
    const erpTokenInput = document.querySelector<HTMLInputElement>('#erp-token');
    const mobileTokenInput = document.querySelector<HTMLInputElement>('#mobile-token');
    const mobilePublicUrlInput = document.querySelector<HTMLInputElement>('#mobile-public-url');
    const syncToCloudInput = document.querySelector<HTMLInputElement>('#mobile-sync-to-cloud');
    const saveSettingsBtn = document.querySelector<HTMLButtonElement>('#save-erp-mobile');
    const settingsStatusEl = document.getElementById('erp-mobile-settings-status');

    const authorizeOriginBtn = document.querySelector<HTMLButtonElement>('#erp-authorize-origin-btn');
    const authorizedOriginsEl = document.getElementById('erp-authorized-origins');
    const erpSyncStatusEl = document.getElementById('erp-sync-status');
    const erpSyncNowBtn = document.querySelector<HTMLButtonElement>('#erp-sync-now-btn');

    const connStatusEl = document.getElementById('mobile-connection-status');
    const generateQrBtn = document.querySelector<HTMLButtonElement>('#mobile-generate-qr-btn');
    const pairBtn = document.querySelector<HTMLButtonElement>('#mobile-pair-btn');
    const testNotifBtn = document.querySelector<HTMLButtonElement>('#mobile-test-notif-btn');
    const disconnectBtn = document.querySelector<HTMLButtonElement>('#mobile-disconnect-btn');

    const qrPreviewWrap = document.getElementById('mobile-qr-preview');
    const qrImg = document.querySelector<HTMLImageElement>('#mobile-qr-img');
    const pairUrlEl = document.getElementById('mobile-pair-url');
    const mobileActionMsgEl = document.getElementById('mobile-action-status');

    const prefsLeadInput = document.querySelector<HTMLInputElement>('#mobile-prefs-lead');
    const prefsDailyHourInput = document.querySelector<HTMLInputElement>('#mobile-prefs-daily-hour');
    const prefsDailyCheckbox = document.querySelector<HTMLInputElement>('#mobile-prefs-daily-enabled');
    const prefsNewCheckbox = document.querySelector<HTMLInputElement>('#mobile-prefs-new');
    const prefsChangedCheckbox = document.querySelector<HTMLInputElement>('#mobile-prefs-changed');
    const savePrefsBtn = document.querySelector<HTMLButtonElement>('#mobile-save-prefs-btn');

    if (!enabledInput || !connStatusEl || !erpSyncStatusEl) return;

    let activeDeviceId = '';
    let latestPairUrl = '';
    let currentTabOrigin = '';

    function showStatus(target: HTMLElement | null, text: string) {
        if (!target) return;
        target.textContent = text;
        target.hidden = !text;
    }

    async function callBg(msg: AssistantMessage): Promise<AssistantMessageResponse> {
        return chrome.runtime.sendMessage(msg);
    }

    async function detectCurrentTabOrigin(): Promise<string> {
        try {
            const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
            const u = new URL(tab?.url || '');
            if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin.toLowerCase();
        } catch {}
        return '';
    }

    async function refreshState() {
        currentTabOrigin = await detectCurrentTabOrigin();
        const saved = await chrome.storage.local.get([
            'assistantErpEnabled',
            'assistantMobileEnabled',
            'assistantErpToken',
            'assistantMobileToken',
            'assistantMobilePublicUrl',
            'assistantErpCloudGatewaySync',
            'assistantErpOrigins',
            'assistantErpLastSync',
        ]).catch(() => ({} as Record<string, any>));

        const isOn = saved?.assistantErpEnabled === true || saved?.assistantMobileEnabled === true;
        enabledInput.checked = isOn;
        if (erpTokenInput) erpTokenInput.value = typeof saved?.assistantErpToken === 'string' ? saved.assistantErpToken : '';
        if (mobileTokenInput) mobileTokenInput.value = typeof saved?.assistantMobileToken === 'string' ? saved.assistantMobileToken : '';
        if (mobilePublicUrlInput) mobilePublicUrlInput.value = typeof saved?.assistantMobilePublicUrl === 'string' ? saved.assistantMobilePublicUrl : '';
        if (syncToCloudInput) syncToCloudInput.checked = saved?.assistantErpCloudGatewaySync === true;

        const origins: string[] = Array.isArray(saved?.assistantErpOrigins) ? saved.assistantErpOrigins : [];
        const originAuthorized = Boolean(currentTabOrigin && origins.includes(currentTabOrigin));
        if (authorizeOriginBtn) {
            authorizeOriginBtn.disabled = !currentTabOrigin || !isOn;
            authorizeOriginBtn.textContent = !currentTabOrigin
                ? 'Open an ERP web tab first'
                : originAuthorized
                    ? `Revoke ${currentTabOrigin}`
                    : `Authorize ${currentTabOrigin}`;
        }
        if (authorizedOriginsEl) {
            authorizedOriginsEl.textContent = origins.length
                ? `Authorized ERP sites: ${origins.join(', ')}`
                : 'Authorized ERP sites: none (opt-in required)';
        }

        if (!isOn) {
            connStatusEl.textContent = 'Disabled (turn on ERP/Mobile Reminders above)';
            erpSyncStatusEl.textContent = 'Disabled by default.';
            activeDeviceId = '';
            return;
        }

        // Load ERP sync status
        const erpRes = await callBg({action: 'mobile:api', path: '/erp/status', method: 'GET'}).catch(() => null);
        if (erpRes?.ok && erpRes.data) {
            const counts = (erpRes.data as any).counts || {};
            const cloudLabel = (erpRes.data as any).cloud_readonly_configured
                ? 'Cloud read-only ON'
                : (syncToCloudInput?.checked && mobilePublicUrlInput?.value.trim())
                    ? 'Cloud gateway sync'
                    : 'Local sync mode';
            const dbTag = (erpRes.data as any).persistent_storage_mode === 'libsql_https' ? ' · libSQL' : '';
            erpSyncStatusEl.textContent = `Pending: ${counts.pending ?? 0} · Overdue: ${counts.overdue ?? 0} · Submitted: ${counts.submitted ?? 0} · Active reminders: ${counts.scheduled_reminders ?? 0} (${cloudLabel}${dbTag})`;
        } else {
            const last = saved?.assistantErpLastSync as {discovered_count?: number; syncedAt?: string} | undefined;
            erpSyncStatusEl.textContent = last?.syncedAt
                ? `Last local sync: ${last.discovered_count ?? 0} item(s) at ${last.syncedAt}`
                : (erpRes?.error || (erpRes?.data as any)?.detail?.message || 'Waiting for backend ERP status.');
        }

        // Load connected mobile devices
        const devRes = await callBg({action: 'mobile:api', path: '/mobile/devices', method: 'GET'}).catch(() => null);
        if (devRes?.ok && Array.isArray((devRes.data as any)?.items)) {
            const active = (devRes.data as any).items.find((d: any) => d.connected);
            if (active) {
                activeDeviceId = active.id;
                const pushState = active.supports_background_push
                    ? `Background Push: ${active.channel}`
                    : 'Foreground Sync Only (no background push)';
                connStatusEl.textContent = `Connected: ${active.device_name} (${pushState})`;
            } else {
                activeDeviceId = '';
                connStatusEl.textContent = 'Disconnected (no paired device)';
            }
        } else {
            activeDeviceId = '';
            connStatusEl.textContent = devRes?.error || (devRes?.data as any)?.detail?.message || 'Backend connection unavailable';
        }

        // Load Notification Preferences
        const prefRes = await callBg({action: 'mobile:api', path: '/mobile/preferences', method: 'GET'}).catch(() => null);
        if (prefRes?.ok && prefRes.data) {
            const p = prefRes.data as any;
            if (prefsLeadInput && Array.isArray(p.lead_hours)) prefsLeadInput.value = p.lead_hours.join(',');
            if (prefsDailyHourInput && typeof p.daily_summary_hour_utc === 'number') prefsDailyHourInput.value = String(p.daily_summary_hour_utc);
            if (prefsDailyCheckbox) prefsDailyCheckbox.checked = p.daily_summary_enabled !== false;
            if (prefsNewCheckbox) prefsNewCheckbox.checked = p.notify_new_assignments !== false;
            if (prefsChangedCheckbox) prefsChangedCheckbox.checked = p.notify_deadline_changes !== false;
        }
    }

    saveSettingsBtn?.addEventListener('click', async () => {
        try {
            const enabled = Boolean(enabledInput.checked);
            const erpTok = erpTokenInput?.value.trim() || '';
            const mobileTok = mobileTokenInput?.value.trim() || '';
            const pubUrl = mobilePublicUrlInput?.value.trim() || '';
            const syncToCloud = Boolean(syncToCloudInput?.checked);
            if (pubUrl) {
                const parsed = new URL(pubUrl);
                if (parsed.username || parsed.password || parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
                    throw new Error('Mobile Gateway URL must use HTTPS (or loopback URL locally).');
                }
            }
            if (syncToCloud && (!pubUrl || new URL(pubUrl).protocol !== 'https:')) {
                throw new Error('Cloud gateway sync requires a valid HTTPS Mobile Gateway URL above.');
            }
            if (enabled && (!erpTok || !mobileTok)) {
                throw new Error('Both ERP API token and Mobile API token are required to enable Phase 3.');
            }
            await chrome.storage.local.set({
                assistantErpEnabled: enabled,
                assistantMobileEnabled: enabled,
                assistantErpToken: erpTok,
                assistantMobileToken: mobileTok,
                assistantMobilePublicUrl: pubUrl ? new URL(pubUrl).origin : '',
                assistantErpCloudGatewaySync: Boolean(syncToCloud && pubUrl),
            });
            showStatus(settingsStatusEl, enabled ? 'ERP Monitor & Mobile Reminders enabled.' : 'ERP Monitor & Mobile Reminders disabled.');
            await refreshState();
        } catch (err) {
            showStatus(settingsStatusEl, (err as Error).message);
        }
    });

    authorizeOriginBtn?.addEventListener('click', async () => {
        if (!currentTabOrigin) return;
        const saved = await chrome.storage.local.get(['assistantErpOrigins']);
        const current: string[] = Array.isArray(saved?.assistantErpOrigins) ? saved.assistantErpOrigins : [];
        const has = current.includes(currentTabOrigin);
        const next = has ? current.filter(x => x !== currentTabOrigin) : [...current, currentTabOrigin];
        await chrome.storage.local.set({assistantErpOrigins: next});
        await refreshState();
    });

    erpSyncNowBtn?.addEventListener('click', async () => {
        const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
        if (tab?.id) {
            await chrome.tabs.sendMessage(tab.id, {action: 'erp:scanTab'}).catch(() => null);
        }
        const cloudRes = await callBg({action: 'mobile:api', path: '/erp/sync/cloud', method: 'POST', body: {}}).catch(() => null);
        if (cloudRes?.ok) {
            showStatus(mobileActionMsgEl, 'Cloud read-only ERP sync completed.');
        } else {
            showStatus(mobileActionMsgEl, 'Triggered local ERP tab sync.');
        }
        await refreshState();
    });

    generateQrBtn?.addEventListener('click', async () => {
        const publicBase = mobilePublicUrlInput?.value.trim() || '';
        const res = await callBg({
            action: 'mobile:api',
            path: '/mobile/pairing/start',
            method: 'POST',
            body: {
                device_hint: 'Mobile Browser PWA',
                ...(publicBase ? {base_url: publicBase} : {}),
            },
        });
        if (!res?.ok || !(res.data as any)?.qr_data_url) {
            showStatus(mobileActionMsgEl, res?.error || (res?.data as any)?.detail?.message || 'Could not generate pairing QR.');
            return;
        }
        const d = res.data as any;
        latestPairUrl = String(d.pair_url || '');
        if (qrImg) qrImg.src = String(d.qr_data_url);
        if (qrPreviewWrap) qrPreviewWrap.hidden = false;
        if (pairUrlEl) pairUrlEl.textContent = latestPairUrl;
        showStatus(mobileActionMsgEl, `QR ready (expires ${d.expires_at}). Scan or click Pair Mobile Device.`);
    });

    pairBtn?.addEventListener('click', async () => {
        if (!latestPairUrl) {
            const publicBase = mobilePublicUrlInput?.value.trim() || '';
            const genRes = await callBg({
                action: 'mobile:api',
                path: '/mobile/pairing/start',
                method: 'POST',
                body: {
                    device_hint: 'Mobile Browser PWA',
                    ...(publicBase ? {base_url: publicBase} : {}),
                },
            });
            if (!genRes?.ok || !(genRes.data as any)?.pair_url) {
                showStatus(mobileActionMsgEl, genRes?.error || (genRes?.data as any)?.detail?.message || 'Generate QR first or check backend.');
                return;
            }
            const d = genRes.data as any;
            latestPairUrl = String(d.pair_url);
            if (qrImg && d.qr_data_url) qrImg.src = String(d.qr_data_url);
            if (qrPreviewWrap) qrPreviewWrap.hidden = false;
            if (pairUrlEl) pairUrlEl.textContent = latestPairUrl;
        }
        await chrome.tabs.create({url: latestPairUrl});
        showStatus(mobileActionMsgEl, 'Opened installable Mobile PWA pairing tab.');
    });

    testNotifBtn?.addEventListener('click', async () => {
        if (!activeDeviceId) {
            await refreshState();
            if (!activeDeviceId) {
                showStatus(mobileActionMsgEl, 'Pair a mobile device before sending a test notification.');
                return;
            }
        }
        const res = await callBg({
            action: 'mobile:api',
            path: `/mobile/devices/${activeDeviceId}/test`,
            method: 'POST',
            body: {},
        });
        if (!res?.ok) {
            showStatus(mobileActionMsgEl, res?.error || (res?.data as any)?.detail?.message || 'Test notification failed.');
            return;
        }
        const delivery = (res.data as any)?.delivery || {};
        const bgNote = delivery.background_push_verified ? 'closed-app push verified' : 'foreground PWA sync only';
        showStatus(mobileActionMsgEl, `Test notification sent (mode: ${delivery.mode || 'ok'} · ${bgNote}).`);
    });

    disconnectBtn?.addEventListener('click', async () => {
        if (!activeDeviceId) {
            showStatus(mobileActionMsgEl, 'No active device connected.');
            return;
        }
        const res = await callBg({
            action: 'mobile:api',
            path: `/mobile/devices/${activeDeviceId}`,
            method: 'DELETE',
        });
        if (!res?.ok) {
            showStatus(mobileActionMsgEl, res?.error || (res?.data as any)?.detail?.message || 'Disconnect failed.');
            return;
        }
        activeDeviceId = '';
        showStatus(mobileActionMsgEl, 'Mobile device disconnected and token revoked.');
        await refreshState();
    });

    savePrefsBtn?.addEventListener('click', async () => {
        const hours = (prefsLeadInput?.value || '24,6,1')
            .split(',')
            .map(s => Number(s.trim()))
            .filter(n => Number.isInteger(n) && n >= 1 && n <= 168);
        const dailyHour = Math.max(0, Math.min(23, Number(prefsDailyHourInput?.value ?? 3) || 0));
        const res = await callBg({
            action: 'mobile:api',
            path: '/mobile/preferences',
            method: 'PUT',
            body: {
                lead_hours: hours.length ? hours : [24, 6, 1],
                daily_summary_enabled: Boolean(prefsDailyCheckbox?.checked),
                daily_summary_hour_utc: dailyHour,
                notify_new_assignments: Boolean(prefsNewCheckbox?.checked),
                notify_deadline_changes: Boolean(prefsChangedCheckbox?.checked),
            },
        });
        if (!res?.ok) {
            showStatus(mobileActionMsgEl, res?.error || (res?.data as any)?.detail?.message || 'Saving preferences failed.');
            return;
        }
        showStatus(mobileActionMsgEl, 'Notification preferences saved.');
    });

    void refreshState();
})();
