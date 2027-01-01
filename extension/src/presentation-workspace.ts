// Presentation Workspace multi-display engine and background coordinator for Browser Assistant.
// Shared cleanly by background.ts, popup.ts, detached-panel.ts, and unit tests.

type PresentationTheme = 'light' | 'dark' | 'auto';
type PresentationShareAppPreset = 'teams' | 'meet' | 'zoom' | 'obs' | 'windows';
type PresentationFallbackMode = 'window' | 'tab';
type PresentationWorkspaceStatus =
    | 'inactive'
    | 'starting'
    | 'active'
    | 'single-display-fallback'
    | 'reconnecting'
    | 'error';

interface PresentationRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

interface PresentationDisplayDescriptor {
    id: string;
    name: string;
    isPrimary: boolean;
    isEnabled: boolean;
    isInternal: boolean;
    isMirroring: boolean;
    mirroringSourceId: string;
    bounds: PresentationRect;
    workArea: PresentationRect;
    dpiX: number;
    dpiY: number;
    scaleFactor: number;
    rotation: number;
    orientation: 'landscape' | 'portrait';
}

interface PresentationWorkspaceSettings {
    enabled: boolean;
    presentationDisplayId: string;
    workspaceDisplayId: string;
    theme: PresentationTheme;
    panelWidth: number;
    panelHeight: number;
    savedBounds: Record<string, PresentationRect>;
    shareAppPreset: PresentationShareAppPreset;
    singleDisplayFallbackMode: PresentationFallbackMode;
    updatedAt: number;
}

interface PresentationWorkspaceState {
    status: PresentationWorkspaceStatus;
    activeWindowId: number | null;
    targetTabId: number | null;
    targetTabTitle: string;
    resolvedPresentationDisplayId: string;
    resolvedWorkspaceDisplayId: string;
    displayCount: number;
    extendedDisplayCount: number;
    singleDisplayMode: boolean;
    hasDisplayPermission: boolean;
    lastVerifiedBounds: PresentationRect | null;
    recoveryNotice: string;
    lastError: string;
    updatedAt: number;
}

interface PresentationResolutionPlan {
    displays: PresentationDisplayDescriptor[];
    extendedDisplays: PresentationDisplayDescriptor[];
    presentationDisplay: PresentationDisplayDescriptor;
    workspaceDisplay: PresentationDisplayDescriptor;
    singleDisplayMode: boolean;
    bounds: PresentationRect;
    wasClamped: boolean;
    recoveryNotice: string;
    topologySignature: string;
}

interface PresentationArrangementBox {
    id: string;
    label: string;
    dimensionsLabel: string;
    scalePct: number;
    orientation: 'landscape' | 'portrait';
    isPrimary: boolean;
    isMirroring: boolean;
    role: 'presentation' | 'workspace' | 'both' | 'unused';
    leftPct: number;
    topPct: number;
    widthPct: number;
    heightPct: number;
}

interface PresentationShareGuidance {
    preset: PresentationShareAppPreset;
    title: string;
    summary: string;
    steps: string[];
    note: string;
}

interface PresentationScreenHint {
    availLeft?: number;
    availTop?: number;
    availWidth?: number;
    availHeight?: number;
    width?: number;
    height?: number;
    devicePixelRatio?: number;
    angle?: number;
    label?: string;
    screens?: any[];
}

const PRESENTATION_SETTINGS_KEY = 'assistantPresentationWorkspaceSettings';
const PRESENTATION_STATE_KEY = 'assistantPresentationWorkspaceState';
const PRESENTATION_DISPLAY_CACHE_KEY = 'assistantPresentationDisplayCache';

const DEFAULT_PRESENTATION_WIDTH = 440;
const DEFAULT_PRESENTATION_HEIGHT = 720;
const MIN_PRESENTATION_WIDTH = 340;
const MAX_PRESENTATION_WIDTH = 720;
const MIN_PRESENTATION_HEIGHT = 420;
const MAX_PRESENTATION_HEIGHT = 1080;

const VALID_SHARE_PRESETS: ReadonlyArray<PresentationShareAppPreset> = [
    'teams',
    'meet',
    'zoom',
    'obs',
    'windows',
];

function pwClampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.round(Math.min(max, Math.max(min, parsed)));
}

function pwFiniteInt(value: unknown, fallback: number): number {
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed) : fallback;
}

function pwDefaultPresentationSettings(): PresentationWorkspaceSettings {
    return {
        enabled: false,
        presentationDisplayId: '',
        workspaceDisplayId: '',
        theme: 'light',
        panelWidth: DEFAULT_PRESENTATION_WIDTH,
        panelHeight: DEFAULT_PRESENTATION_HEIGHT,
        savedBounds: {},
        shareAppPreset: 'teams',
        singleDisplayFallbackMode: 'window',
        updatedAt: 0,
    };
}

function pwDefaultPresentationState(): PresentationWorkspaceState {
    return {
        status: 'inactive',
        activeWindowId: null,
        targetTabId: null,
        targetTabTitle: '',
        resolvedPresentationDisplayId: '',
        resolvedWorkspaceDisplayId: '',
        displayCount: 1,
        extendedDisplayCount: 1,
        singleDisplayMode: true,
        hasDisplayPermission: false,
        lastVerifiedBounds: null,
        recoveryNotice: '',
        lastError: '',
        updatedAt: 0,
    };
}

function pwSanitizeRect(raw: unknown): PresentationRect | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const left = Number(obj.left);
    const top = Number(obj.top);
    const width = Number(obj.width);
    const height = Number(obj.height);
    if (![left, top, width, height].every(Number.isFinite)) return null;
    if (width < 240 || height < 280 || width > 7680 || height > 4320) return null;
    return {
        left: Math.round(left),
        top: Math.round(top),
        width: Math.round(width),
        height: Math.round(height),
    };
}

function pwSanitizeSettings(raw: unknown): PresentationWorkspaceSettings {
    const defaults = pwDefaultPresentationSettings();
    if (!raw || typeof raw !== 'object') return defaults;
    const obj = raw as Record<string, unknown>;
    const theme: PresentationTheme = obj.theme === 'dark' || obj.theme === 'auto' ? obj.theme : 'light';
    const shareAppPreset: PresentationShareAppPreset = VALID_SHARE_PRESETS.includes(obj.shareAppPreset as PresentationShareAppPreset)
        ? (obj.shareAppPreset as PresentationShareAppPreset)
        : 'teams';
    const fallbackMode: PresentationFallbackMode = obj.singleDisplayFallbackMode === 'tab' ? 'tab' : 'window';
    const savedBounds: Record<string, PresentationRect> = {};
    if (obj.savedBounds && typeof obj.savedBounds === 'object' && !Array.isArray(obj.savedBounds)) {
        for (const [displayId, rect] of Object.entries(obj.savedBounds as Record<string, unknown>)) {
            if (!displayId || displayId.length > 128) continue;
            const cleanRect = pwSanitizeRect(rect);
            if (cleanRect) savedBounds[displayId] = cleanRect;
        }
    }
    return {
        enabled: obj.enabled === true,
        presentationDisplayId: typeof obj.presentationDisplayId === 'string' ? obj.presentationDisplayId.slice(0, 128) : '',
        workspaceDisplayId: typeof obj.workspaceDisplayId === 'string' ? obj.workspaceDisplayId.slice(0, 128) : '',
        theme,
        panelWidth: pwClampNumber(obj.panelWidth, MIN_PRESENTATION_WIDTH, MAX_PRESENTATION_WIDTH, DEFAULT_PRESENTATION_WIDTH),
        panelHeight: pwClampNumber(obj.panelHeight, MIN_PRESENTATION_HEIGHT, MAX_PRESENTATION_HEIGHT, DEFAULT_PRESENTATION_HEIGHT),
        savedBounds,
        shareAppPreset,
        singleDisplayFallbackMode: fallbackMode,
        updatedAt: Number.isFinite(Number(obj.updatedAt)) ? Math.max(0, Math.round(Number(obj.updatedAt))) : 0,
    };
}

function pwNormalizeSingleRect(raw: any, fallback: PresentationRect): PresentationRect {
    const width = Math.max(320, pwFiniteInt(raw?.width, fallback.width));
    const height = Math.max(240, pwFiniteInt(raw?.height, fallback.height));
    const left = pwFiniteInt(raw?.left ?? raw?.availLeft, fallback.left);
    const top = pwFiniteInt(raw?.top ?? raw?.availTop, fallback.top);
    return { left, top, width, height };
}

function pwDeriveScaleFactor(raw: any): number {
    const zoom = Number(raw?.displayZoomFactor);
    if (Number.isFinite(zoom) && zoom >= 0.5 && zoom <= 4) {
        return Math.round(zoom * 100) / 100;
    }
    const dpr = Number(raw?.devicePixelRatio);
    if (Number.isFinite(dpr) && dpr >= 0.5 && dpr <= 4) {
        return Math.round(dpr * 100) / 100;
    }
    const dpiX = Number(raw?.dpiX);
    if (Number.isFinite(dpiX) && dpiX > 0) {
        return Math.round(Math.min(4, Math.max(0.5, dpiX / 96)) * 100) / 100;
    }
    return 1;
}

function pwNormalizeRotation(rawRotation: unknown): number {
    const parsed = Number(rawRotation);
    if (!Number.isFinite(parsed)) return 0;
    const mod = ((Math.round(parsed) % 360) + 360) % 360;
    if (mod === 90 || mod === 180 || mod === 270) return mod;
    return 0;
}

function pwBuildFallbackDisplay(hint?: PresentationScreenHint): PresentationDisplayDescriptor {
    const width = Math.max(640, pwFiniteInt(hint?.width, 1280));
    const height = Math.max(480, pwFiniteInt(hint?.height, 720));
    const workLeft = pwFiniteInt(hint?.availLeft, 0);
    const workTop = pwFiniteInt(hint?.availTop, 0);
    const workWidth = Math.max(320, pwFiniteInt(hint?.availWidth, width));
    const workHeight = Math.max(240, pwFiniteInt(hint?.availHeight, height));
    const scale = pwDeriveScaleFactor({ devicePixelRatio: hint?.devicePixelRatio });
    const rotation = pwNormalizeRotation(hint?.angle);
    const orientation = rotation === 90 || rotation === 270 || height > width ? 'portrait' : 'landscape';
    return {
        id: 'primary-fallback',
        name: typeof hint?.label === 'string' && hint.label.trim() ? hint.label.trim().slice(0, 64) : 'Display 1 (Primary)',
        isPrimary: true,
        isEnabled: true,
        isInternal: true,
        isMirroring: false,
        mirroringSourceId: '',
        bounds: { left: 0, top: 0, width, height },
        workArea: { left: workLeft, top: workTop, width: workWidth, height: workHeight },
        dpiX: Math.round(scale * 96),
        dpiY: Math.round(scale * 96),
        scaleFactor: scale,
        rotation,
        orientation,
    };
}

function pwNormalizeDisplays(rawDisplays: any[], fallbackHint?: PresentationScreenHint): PresentationDisplayDescriptor[] {
    const sourceList = Array.isArray(rawDisplays) && rawDisplays.length
        ? rawDisplays
        : (Array.isArray(fallbackHint?.screens) && fallbackHint.screens.length ? fallbackHint.screens : []);
    if (!sourceList.length) {
        return [pwBuildFallbackDisplay(fallbackHint)];
    }

    const enabledRaw = sourceList.filter(item => item && item.isEnabled !== false);
    const activeList = enabledRaw.length ? enabledRaw : sourceList;

    const mapped: PresentationDisplayDescriptor[] = activeList.map((item, idx) => {
        const defaultRect: PresentationRect = { left: 0, top: 0, width: 1920, height: 1080 };
        const bounds = pwNormalizeSingleRect(
            item?.bounds ?? { left: item?.left, top: item?.top, width: item?.width, height: item?.height },
            defaultRect,
        );
        const workAreaRaw = item?.workArea ?? {
            left: item?.availLeft ?? bounds.left,
            top: item?.availTop ?? bounds.top,
            width: item?.availWidth ?? bounds.width,
            height: item?.availHeight ?? bounds.height,
        };
        const workArea = pwNormalizeSingleRect(workAreaRaw, bounds);
        const rotation = pwNormalizeRotation(item?.rotation ?? item?.orientation?.angle);
        const scaleFactor = pwDeriveScaleFactor(item);
        const dpiX = Number.isFinite(Number(item?.dpiX)) && Number(item.dpiX) > 0
            ? Math.round(Number(item.dpiX))
            : Math.round(scaleFactor * 96);
        const dpiY = Number.isFinite(Number(item?.dpiY)) && Number(item.dpiY) > 0
            ? Math.round(Number(item.dpiY))
            : dpiX;
        const mirroringSourceId = typeof item?.mirroringSourceId === 'string' ? item.mirroringSourceId.trim() : '';
        const isPrimary = item?.isPrimary === true || (idx === 0 && !activeList.some(entry => entry?.isPrimary === true));
        const rawName = typeof (item?.name ?? item?.label) === 'string' ? String(item?.name ?? item?.label).trim() : '';
        const id = typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : `display-${idx + 1}`;
        const orientation = rotation === 90 || rotation === 270 || bounds.height > bounds.width ? 'portrait' : 'landscape';

        return {
            id,
            name: rawName || (isPrimary ? `Display ${idx + 1} (Primary)` : `Display ${idx + 1}`),
            isPrimary,
            isEnabled: item?.isEnabled !== false,
            isInternal: Boolean(item?.isInternal),
            isMirroring: Boolean(mirroringSourceId),
            mirroringSourceId,
            bounds,
            workArea,
            dpiX,
            dpiY,
            scaleFactor,
            rotation,
            orientation,
        };
    });

    // Ensure unique IDs and deterministic ordering (Primary first, then left-to-right, top-to-bottom).
    const seen = new Set<string>();
    for (let i = 0; i < mapped.length; i++) {
        let candidate = mapped[i].id;
        if (seen.has(candidate)) {
            candidate = `${candidate}-${i + 1}`;
            mapped[i].id = candidate;
        }
        seen.add(candidate);
    }

    mapped.sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        if (a.bounds.left !== b.bounds.left) return a.bounds.left - b.bounds.left;
        if (a.bounds.top !== b.bounds.top) return a.bounds.top - b.bounds.top;
        return a.id.localeCompare(b.id);
    });
    return mapped;
}

function pwComputeClampedWindowBounds(
    targetDisplay: PresentationDisplayDescriptor,
    settings: PresentationWorkspaceSettings,
    singleDisplayMode: boolean,
    savedOverride?: PresentationRect | null,
): { bounds: PresentationRect; wasClamped: boolean } {
    const work = targetDisplay.workArea;
    const maxW = Math.max(280, work.width);
    const maxH = Math.max(300, work.height);

    const saved = savedOverride ?? settings.savedBounds?.[targetDisplay.id] ?? null;
    const requestedWidth = saved ? saved.width : settings.panelWidth;
    const requestedHeight = saved ? saved.height : settings.panelHeight;

    // On single-display fallback without custom saved width on small laptops, keep room for main window.
    const defaultCapW = !saved && singleDisplayMode && work.width >= 960
        ? Math.min(requestedWidth, Math.max(MIN_PRESENTATION_WIDTH, Math.floor(work.width * 0.42)))
        : requestedWidth;

    const width = Math.round(Math.min(maxW, Math.max(280, defaultCapW)));
    const height = Math.round(Math.min(maxH, Math.max(300, requestedHeight)));

    const marginX = Math.min(20, Math.max(0, Math.floor((work.width - width) * 0.08)));
    const marginY = Math.min(24, Math.max(0, Math.floor((work.height - height) * 0.08)));
    const defaultLeft = work.left + Math.max(0, work.width - width - marginX);
    const defaultTop = work.top + marginY;

    const desiredLeft = saved ? saved.left : defaultLeft;
    const desiredTop = saved ? saved.top : defaultTop;

    const minLeft = work.left;
    const maxLeft = work.left + Math.max(0, work.width - width);
    const minTop = work.top;
    const maxTop = work.top + Math.max(0, work.height - height);

    const clampedLeft = Math.round(Math.min(maxLeft, Math.max(minLeft, desiredLeft)));
    const clampedTop = Math.round(Math.min(maxTop, Math.max(minTop, desiredTop)));

    const wasClamped = Boolean(
        saved && (
            clampedLeft !== Math.round(saved.left)
            || clampedTop !== Math.round(saved.top)
            || width !== Math.round(saved.width)
            || height !== Math.round(saved.height)
        ),
    );

    return {
        bounds: { left: clampedLeft, top: clampedTop, width, height },
        wasClamped,
    };
}

function pwResolveWorkspacePlan(
    rawDisplays: PresentationDisplayDescriptor[],
    rawSettings: PresentationWorkspaceSettings,
): PresentationResolutionPlan {
    const settings = pwSanitizeSettings(rawSettings);
    const displays = rawDisplays.length ? rawDisplays : [pwBuildFallbackDisplay()];
    const nonMirrored = displays.filter(d => !d.isMirroring);
    const extendedDisplays = nonMirrored.length ? nonMirrored : [displays[0]];
    const singleDisplayMode = extendedDisplays.length <= 1;

    const primary = extendedDisplays.find(d => d.isPrimary) || extendedDisplays[0];
    let presentationDisplay = extendedDisplays.find(d => d.id === settings.presentationDisplayId) || primary;

    const notices: string[] = [];
    if (settings.presentationDisplayId && presentationDisplay.id !== settings.presentationDisplayId) {
        notices.push('Previously selected presentation monitor is unavailable; defaulted to primary display.');
    }

    let workspaceDisplay: PresentationDisplayDescriptor | undefined;
    if (singleDisplayMode) {
        workspaceDisplay = extendedDisplays[0];
        if (settings.workspaceDisplayId && settings.workspaceDisplayId !== workspaceDisplay.id) {
            notices.push('Secondary monitor disconnected; switched safely to single-display fallback.');
        } else if (displays.some(d => d.isMirroring)) {
            notices.push('Displays are mirrored; using single-display fallback.');
        }
    } else {
        const savedWorkspace = extendedDisplays.find(d => d.id === settings.workspaceDisplayId);
        if (savedWorkspace) {
            workspaceDisplay = savedWorkspace;
        } else {
            workspaceDisplay = extendedDisplays.find(d => d.id !== presentationDisplay.id) || primary;
            if (settings.workspaceDisplayId) {
                notices.push('Selected workspace display disconnected; moved workspace safely to an available display.');
            }
        }
    }

    const { bounds, wasClamped } = pwComputeClampedWindowBounds(workspaceDisplay, settings, singleDisplayMode);
    if (wasClamped) {
        notices.push('Adjusted saved window bounds to stay inside the active display work area.');
    }

    const topologySignature = displays
        .map(d => `${d.id}:${d.workArea.left},${d.workArea.top},${d.workArea.width}x${d.workArea.height}@${d.scaleFactor}`)
        .join('|');

    return {
        displays,
        extendedDisplays,
        presentationDisplay,
        workspaceDisplay,
        singleDisplayMode,
        bounds,
        wasClamped,
        recoveryNotice: notices.join(' '),
        topologySignature,
    };
}

function pwComputeArrangementLayout(
    displays: PresentationDisplayDescriptor[],
    presentationDisplayId: string,
    workspaceDisplayId: string,
): PresentationArrangementBox[] {
    const list = displays.length ? displays : [pwBuildFallbackDisplay()];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const d of list) {
        minX = Math.min(minX, d.bounds.left);
        minY = Math.min(minY, d.bounds.top);
        maxX = Math.max(maxX, d.bounds.left + d.bounds.width);
        maxY = Math.max(maxY, d.bounds.top + d.bounds.height);
    }

    const totalW = Math.max(1, maxX - minX);
    const totalH = Math.max(1, maxY - minY);

    return list.map((d, index) => {
        const isPres = d.id === presentationDisplayId;
        const isWork = d.id === workspaceDisplayId;
        const role: PresentationArrangementBox['role'] =
            isPres && isWork ? 'both' : isPres ? 'presentation' : isWork ? 'workspace' : 'unused';
        return {
            id: d.id,
            label: d.isPrimary ? `D${index + 1} Primary` : `D${index + 1}`,
            dimensionsLabel: `${d.bounds.width}×${d.bounds.height}`,
            scalePct: Math.round(d.scaleFactor * 100),
            orientation: d.orientation,
            isPrimary: d.isPrimary,
            isMirroring: d.isMirroring,
            role,
            leftPct: Math.round(((d.bounds.left - minX) / totalW) * 1000) / 10,
            topPct: Math.round(((d.bounds.top - minY) / totalH) * 1000) / 10,
            widthPct: Math.max(12, Math.round((d.bounds.width / totalW) * 1000) / 10),
            heightPct: Math.max(18, Math.round((d.bounds.height / totalH) * 1000) / 10),
        };
    });
}

function pwGetShareAppGuidance(
    preset: PresentationShareAppPreset,
    singleDisplayMode: boolean,
    presentationDisplayName = 'Display 1',
): PresentationShareGuidance {
    const surface = singleDisplayMode
        ? 'a specific Browser Window or Chrome Tab (recommended on a single monitor)'
        : `only the Presentation Display ("${presentationDisplayName}")`;
    const commonNote =
        'Browser Assistant uses standard window placement and never intercepts, suppresses, or alters screen capture. '
        + 'Verify your outgoing preview before starting.';

    switch (preset) {
        case 'meet':
            return {
                preset,
                title: 'Google Meet',
                summary: `Share ${surface} in Google Meet's standard Present menu.`,
                steps: singleDisplayMode
                    ? [
                        'Open your presentation content in a separate Chrome tab or dedicated browser window.',
                        'Click Present now -> Tab or Window inside Google Meet.',
                        'Select the presentation tab/window, keeping the Browser Assistant Workspace window unselected.',
                    ]
                    : [
                        `Ensure Windows is set to Extend displays and place your slides on ${presentationDisplayName}.`,
                        'Click Present now -> Entire screen in Google Meet.',
                        `Pick ${presentationDisplayName} in Chrome's screen picker and verify the Assistant window remains on your workspace display.`,
                    ],
                note: commonNote,
            };
        case 'zoom':
            return {
                preset,
                title: 'Zoom',
                summary: `Use Zoom's native Share Screen picker to choose ${surface}.`,
                steps: singleDisplayMode
                    ? [
                        'Place slides in their own browser window and keep the Assistant Workspace window separate.',
                        'Click Share Screen in Zoom and select that specific browser window.',
                        'Check Zoom preview borders to confirm only the intended window is shared.',
                    ]
                    : [
                        `Open your browser/presentation on ${presentationDisplayName} and start Workspace on your secondary monitor.`,
                        `Click Share Screen in Zoom and choose ${presentationDisplayName} (Screen 1 / Screen 2).`,
                        'Verify Zoom green border highlights only the presentation monitor.',
                    ],
                note: commonNote,
            };
        case 'obs':
            return {
                preset,
                title: 'OBS Studio',
                summary: `Configure an OBS Display Capture or Window Capture for ${surface}.`,
                steps: singleDisplayMode
                    ? [
                        'Add a Window Capture source in OBS and select only the target webpage Chrome window.',
                        'Avoid Display Capture on a single monitor if you want the Workspace window excluded from the scene.',
                        'Record a 5-second test clip and check OBS preview before live recording.',
                    ]
                    : [
                        `Add a Display Capture source in OBS and set Display to ${presentationDisplayName}.`,
                        'Verify in the OBS preview canvas that the Assistant Workspace monitor is outside the captured display.',
                        'Check audio/video sync with a short test recording.',
                    ],
                note: commonNote,
            };
        case 'windows':
            return {
                preset,
                title: 'Windows Screen Recording',
                summary: 'Record safely using Windows Snipping Tool or Xbox Game Bar.',
                steps: singleDisplayMode
                    ? [
                        'Resize your presentation browser window cleanly and dock Assistant Workspace outside its region.',
                        'Press Win+Shift+R (Snipping Tool Record) and drag a capture rectangle strictly around your presentation window.',
                        'Preview the saved MP4 clip before your session.',
                    ]
                    : [
                        `Move your presentation onto ${presentationDisplayName} and keep Assistant Workspace on the secondary monitor.`,
                        'In Snipping Tool (Win+Shift+R) or Windows Camera/Clipchamp recorder, select the presentation monitor region.',
                        'Confirm only the intended display appears in the preview.',
                    ],
                note: commonNote,
            };
        case 'teams':
        default:
            return {
                preset: 'teams',
                title: 'Microsoft Teams',
                summary: `Select ${surface} in Microsoft Teams' Share tray.`,
                steps: singleDisplayMode
                    ? [
                        'Keep your slides in one browser window and run Browser Assistant Workspace in its separate window.',
                        'In Teams, click Share -> Window and pick only your slides browser window.',
                        'Confirm the Teams sharing red outline surrounds only the presentation window.',
                    ]
                    : [
                        `Verify Windows Display Settings is set to Extend displays with slides on ${presentationDisplayName}.`,
                        `In Teams, click Share -> Screen and select ${presentationDisplayName}.`,
                        'Confirm your Assistant Workspace window stays on your second screen outside the shared screen.',
                    ],
                note: commonNote,
            };
    }
}

const PresentationWorkspace = {
    SETTINGS_KEY: PRESENTATION_SETTINGS_KEY,
    STATE_KEY: PRESENTATION_STATE_KEY,
    DISPLAY_CACHE_KEY: PRESENTATION_DISPLAY_CACHE_KEY,
    defaultSettings: pwDefaultPresentationSettings,
    defaultState: pwDefaultPresentationState,
    sanitizeSettings: pwSanitizeSettings,
    sanitizeRect: pwSanitizeRect,
    normalizeDisplays: pwNormalizeDisplays,
    computeClampedWindowBounds: pwComputeClampedWindowBounds,
    resolveWorkspacePlan: pwResolveWorkspacePlan,
    computeArrangementLayout: pwComputeArrangementLayout,
    getShareAppGuidance: pwGetShareAppGuidance,
};
(globalThis as any).PresentationWorkspace = PresentationWorkspace;

// ── Background Service Worker Coordinator ───────────────────────────────────────────
let pwAttachedDisplayEvent: any = null;
let pwAttachedBoundsEvent: any = null;
let pwSuppressBoundsSaveUntil = 0;
let pwDisplayChangeTimer: ReturnType<typeof setTimeout> | null = null;
let pwBoundsSaveTimer: ReturnType<typeof setTimeout> | null = null;
let pwCachedDisplays: PresentationDisplayDescriptor[] = [];
let pwSenderScreenHint: PresentationScreenHint | undefined;

async function pwHasDisplayPermission(): Promise<boolean> {
    if (typeof chrome === 'undefined') return false;
    if (chrome.system?.display?.getInfo) {
        if (chrome.permissions?.contains) {
            try {
                return await chrome.permissions.contains({ permissions: ['system.display'] });
            } catch {
                return Boolean(chrome.system?.display?.getInfo);
            }
        }
        return true;
    }
    return false;
}

async function pwLoadSettings(): Promise<PresentationWorkspaceSettings> {
    if (!chrome?.storage?.local) return pwDefaultPresentationSettings();
    const raw = await chrome.storage.local.get(PRESENTATION_SETTINGS_KEY);
    return pwSanitizeSettings(raw?.[PRESENTATION_SETTINGS_KEY]);
}

async function pwSaveSettings(next: PresentationWorkspaceSettings): Promise<PresentationWorkspaceSettings> {
    const clean = pwSanitizeSettings({ ...next, updatedAt: Date.now() });
    await chrome.storage.local.set({ [PRESENTATION_SETTINGS_KEY]: clean });
    return clean;
}

async function pwLoadState(): Promise<PresentationWorkspaceState> {
    const store = chrome?.storage?.session || chrome?.storage?.local;
    if (!store) return pwDefaultPresentationState();
    const raw = await store.get(PRESENTATION_STATE_KEY);
    const val = raw?.[PRESENTATION_STATE_KEY];
    if (!val || typeof val !== 'object') return pwDefaultPresentationState();
    return { ...pwDefaultPresentationState(), ...val };
}

async function pwSaveState(next: PresentationWorkspaceState): Promise<PresentationWorkspaceState> {
    const clean: PresentationWorkspaceState = { ...next, updatedAt: Date.now() };
    const store = chrome?.storage?.session || chrome?.storage?.local;
    if (store) await store.set({ [PRESENTATION_STATE_KEY]: clean });
    return clean;
}

async function pwQueryRawSystemDisplays(): Promise<{ displays: PresentationDisplayDescriptor[]; hasPermission: boolean }> {
    const hasPerm = await pwHasDisplayPermission();
    const getInfoFn = chrome?.system?.display?.getInfo;
    // Chromium headless Aura crashes on native system.display.getInfo IPC; allow non-native test mocks.
    const isHeadlessNative = typeof navigator !== 'undefined'
        && /HeadlessChrome/i.test(navigator.userAgent || '')
        && typeof getInfoFn === 'function'
        && /\[native code\]/.test(Function.prototype.toString.call(getInfoFn));
    if (getInfoFn && !isHeadlessNative) {
        try {
            const rawInfo = await new Promise<any[]>((resolve, reject) => {
                getInfoFn(info => {
                    if (chrome.runtime?.lastError) {
                        reject(new Error(chrome.runtime.lastError.message));
                        return;
                    }
                    resolve(Array.isArray(info) ? info : []);
                });
            });
            if (rawInfo.length) {
                const normalized = pwNormalizeDisplays(rawInfo, pwSenderScreenHint);
                pwCachedDisplays = normalized;
                if (chrome.storage?.local) {
                    await chrome.storage.local.set({ [PRESENTATION_DISPLAY_CACHE_KEY]: normalized }).catch(() => {});
                }
                return { displays: normalized, hasPermission: true };
            }
        } catch {
            // Optional permission may not yet be granted; fall back cleanly below.
        }
    }

    if (pwSenderScreenHint?.screens?.length) {
        const normalized = pwNormalizeDisplays(pwSenderScreenHint.screens, pwSenderScreenHint);
        pwCachedDisplays = normalized;
        return { displays: normalized, hasPermission: hasPerm };
    }

    if (pwCachedDisplays.length) {
        return { displays: pwCachedDisplays, hasPermission: hasPerm };
    }

    if (chrome?.storage?.local) {
        const stored = await chrome.storage.local.get(PRESENTATION_DISPLAY_CACHE_KEY).catch(() => ({}));
        const cachedList = stored?.[PRESENTATION_DISPLAY_CACHE_KEY];
        if (Array.isArray(cachedList) && cachedList.length) {
            const normalized = pwNormalizeDisplays(cachedList, pwSenderScreenHint);
            pwCachedDisplays = normalized;
            return { displays: normalized, hasPermission: hasPerm };
        }
    }

    // Derive fallback workArea from current Chrome window if no screen hint is available.
    let hint = pwSenderScreenHint;
    if (!hint && chrome?.windows?.getLastFocused) {
        try {
            const win = await chrome.windows.getLastFocused();
            if (win?.width && win?.height) {
                hint = {
                    availLeft: win.left ?? 0,
                    availTop: win.top ?? 0,
                    availWidth: win.width,
                    availHeight: win.height,
                    width: win.width,
                    height: win.height,
                };
            }
        } catch {
            // Keep default fallback dimensions.
        }
    }
    return { displays: pwNormalizeDisplays([], hint), hasPermission: hasPerm };
}

async function pwResolveActiveTargetTab(requestedTabId?: number): Promise<{ id: number; title: string; windowId: number }> {
    const extOrigin = chrome.runtime.getURL('');
    if (typeof requestedTabId === 'number') {
        const tab = await chrome.tabs.get(requestedTabId).catch(() => null);
        if (tab?.id && tab.url && !tab.url.startsWith(extOrigin)) {
            return { id: tab.id, title: tab.title || tab.url, windowId: tab.windowId };
        }
    }
    const previousSession = await chrome.storage.session?.get?.(DETACHED_PANEL_KEY).catch(() => ({}));
    const savedTabId = previousSession?.[DETACHED_PANEL_KEY]?.targetTabId;
    if (typeof savedTabId === 'number') {
        const tab = await chrome.tabs.get(savedTabId).catch(() => null);
        if (tab?.id && tab.url && !tab.url.startsWith(extOrigin)) {
            return { id: tab.id, title: tab.title || tab.url, windowId: tab.windowId };
        }
    }
    const candidates = await chrome.tabs.query({ active: true });
    const webTab = candidates.find(t => t.id && t.url && /^https?:\/\//i.test(t.url))
        || candidates.find(t => t.id && t.url && !t.url.startsWith(extOrigin));
    if (webTab?.id) {
        return { id: webTab.id, title: webTab.title || webTab.url || 'Current tab', windowId: webTab.windowId };
    }
    const allTabs = await chrome.tabs.query({});
    const fallbackTab = allTabs.find(t => t.id && t.url && /^https?:\/\//i.test(t.url));
    if (fallbackTab?.id) {
        return { id: fallbackTab.id, title: fallbackTab.title || fallbackTab.url || 'Active webpage', windowId: fallbackTab.windowId };
    }
    throw Error('Open a standard webpage tab before starting Presentation Workspace.');
}

async function pwVerifyLiveWorkspaceWindow(state: PresentationWorkspaceState): Promise<number | null> {
    if (typeof state.activeWindowId === 'number') {
        const win = await chrome.windows.get(state.activeWindowId).catch(() => null);
        if (win?.id) return win.id;
    }
    const detached = await chrome.storage.session?.get?.(DETACHED_PANEL_KEY).catch(() => ({}));
    const detachedWindowId = detached?.[DETACHED_PANEL_KEY]?.windowId;
    if (typeof detachedWindowId === 'number') {
        const win = await chrome.windows.get(detachedWindowId).catch(() => null);
        if (win?.id) return win.id;
    }
    return null;
}

async function pwMoveWindowWithBoundedRetry(windowId: number, bounds: PresentationRect, focused = false): Promise<PresentationRect> {
    pwSuppressBoundsSaveUntil = Date.now() + 600;
    const intBounds: PresentationRect = {
        left: Math.round(bounds.left),
        top: Math.round(bounds.top),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
    };
    try {
        const updated = await chrome.windows.update(windowId, { ...intBounds, focused, state: 'normal' });
        return {
            left: updated.left ?? intBounds.left,
            top: updated.top ?? intBounds.top,
            width: updated.width ?? intBounds.width,
            height: updated.height ?? intBounds.height,
        };
    } catch {
        // Bounded single retry without width/height change in case WM rejected simultaneous resize across DPI screens.
        const updated = await chrome.windows.update(windowId, {
            left: intBounds.left,
            top: intBounds.top,
            state: 'normal',
        });
        return {
            left: updated.left ?? intBounds.left,
            top: updated.top ?? intBounds.top,
            width: updated.width ?? intBounds.width,
            height: updated.height ?? intBounds.height,
        };
    }
}

async function pwSyncWorkspaceToDisplays(triggerReason: string): Promise<void> {
    const settings = await pwLoadSettings();
    const prevState = await pwLoadState();
    const { displays, hasPermission } = await pwQueryRawSystemDisplays();
    const plan = pwResolveWorkspacePlan(displays, settings);
    const liveWindowId = await pwVerifyLiveWorkspaceWindow(prevState);

    if (!liveWindowId) {
        const nextStatus: PresentationWorkspaceStatus =
            prevState.status === 'active' || prevState.status === 'single-display-fallback'
                ? 'inactive'
                : prevState.status;
        await pwSaveState({
            ...prevState,
            status: nextStatus === 'error' ? 'error' : 'inactive',
            activeWindowId: null,
            resolvedPresentationDisplayId: plan.presentationDisplay.id,
            resolvedWorkspaceDisplayId: plan.workspaceDisplay.id,
            displayCount: plan.displays.length,
            extendedDisplayCount: plan.extendedDisplays.length,
            singleDisplayMode: plan.singleDisplayMode,
            hasDisplayPermission: hasPermission,
            recoveryNotice: plan.recoveryNotice || prevState.recoveryNotice,
        });
        return;
    }

    let appliedBounds = plan.bounds;
    let moveErr = '';
    try {
        appliedBounds = await pwMoveWindowWithBoundedRetry(liveWindowId, plan.bounds);
    } catch (error) {
        moveErr = error instanceof Error ? error.message : String(error);
    }
    const monitorLostNotice =
        !plan.recoveryNotice
        && prevState.resolvedWorkspaceDisplayId
        && prevState.resolvedWorkspaceDisplayId !== plan.workspaceDisplay.id
            ? 'Previous workspace display disconnected; moved workspace safely onto available display.'
            : '';
    const notice = plan.recoveryNotice || monitorLostNotice || (triggerReason === 'display-changed'
        ? 'Display configuration updated; workspace bounds verified.'
        : '');
    await pwSaveState({
        ...prevState,
        status: plan.singleDisplayMode ? 'single-display-fallback' : 'active',
        activeWindowId: liveWindowId,
        resolvedPresentationDisplayId: plan.presentationDisplay.id,
        resolvedWorkspaceDisplayId: plan.workspaceDisplay.id,
        displayCount: plan.displays.length,
        extendedDisplayCount: plan.extendedDisplays.length,
        singleDisplayMode: plan.singleDisplayMode,
        hasDisplayPermission: hasPermission,
        lastVerifiedBounds: appliedBounds,
        recoveryNotice: notice,
        lastError: moveErr,
    });
}

async function pwStartPresentationWorkspace(request: any) {
    return serializeDetachedPanel(async () => {
        if (request?.screenHint && typeof request.screenHint === 'object') {
            pwSenderScreenHint = request.screenHint;
        }
        let settings = await pwLoadSettings();
        if (request?.settingsPatch && typeof request.settingsPatch === 'object') {
            settings = await pwSaveSettings(pwSanitizeSettings({ ...settings, ...request.settingsPatch, enabled: true }));
        } else if (!settings.enabled) {
            settings = await pwSaveSettings({ ...settings, enabled: true });
        }

        const { displays, hasPermission } = await pwQueryRawSystemDisplays();
        const plan = pwResolveWorkspacePlan(displays, settings);
        const target = await pwResolveActiveTargetTab(typeof request?.targetTabId === 'number' ? request.targetTabId : undefined);

        const openResult = await openDetachedPanel(target.id, {
            left: plan.bounds.left,
            top: plan.bounds.top,
            width: plan.bounds.width,
            height: plan.bounds.height,
        });
        if (!openResult?.ok) {
            throw Error('Could not open Presentation Workspace window.');
        }

        const detached = await chrome.storage.session?.get?.(DETACHED_PANEL_KEY).catch(() => ({}));
        const windowId: number | null = typeof detached?.[DETACHED_PANEL_KEY]?.windowId === 'number'
            ? detached[DETACHED_PANEL_KEY].windowId
            : null;
        let verifiedBounds = plan.bounds;
        if (windowId !== null) {
            verifiedBounds = await pwMoveWindowWithBoundedRetry(windowId, plan.bounds).catch(() => plan.bounds);
        }

        const state = await pwSaveState({
            status: plan.singleDisplayMode ? 'single-display-fallback' : 'active',
            activeWindowId: windowId,
            targetTabId: target.id,
            targetTabTitle: target.title,
            resolvedPresentationDisplayId: plan.presentationDisplay.id,
            resolvedWorkspaceDisplayId: plan.workspaceDisplay.id,
            displayCount: plan.displays.length,
            extendedDisplayCount: plan.extendedDisplays.length,
            singleDisplayMode: plan.singleDisplayMode,
            hasDisplayPermission: hasPermission,
            lastVerifiedBounds: verifiedBounds,
            recoveryNotice: plan.recoveryNotice,
            lastError: '',
            updatedAt: Date.now(),
        });

        return { ok: true, settings, state, plan };
    });
}

async function pwStopPresentationWorkspace() {
    return serializeDetachedPanel(async () => {
        const prevState = await pwLoadState();
        const detached = await chrome.storage.session?.get?.(DETACHED_PANEL_KEY).catch(() => ({}));
        const session = detached?.[DETACHED_PANEL_KEY];
        if (session) {
            await chrome.storage.local.set({ [DETACHED_PANEL_MODE]: 'floating' }).catch(() => {});
            await chrome.storage.session?.remove?.(DETACHED_PANEL_KEY).catch(() => {});
            await releasePanelTab(session).catch(() => {});
            if (typeof session.windowId === 'number') {
                await chrome.windows.remove(session.windowId).catch(() => {});
            }
        } else if (typeof prevState.activeWindowId === 'number') {
            await chrome.windows.remove(prevState.activeWindowId).catch(() => {});
        }
        const { displays, hasPermission } = await pwQueryRawSystemDisplays();
        const settings = await pwLoadSettings();
        const plan = pwResolveWorkspacePlan(displays, settings);
        const nextState = await pwSaveState({
            ...prevState,
            status: 'inactive',
            activeWindowId: null,
            resolvedPresentationDisplayId: plan.presentationDisplay.id,
            resolvedWorkspaceDisplayId: plan.workspaceDisplay.id,
            displayCount: plan.displays.length,
            extendedDisplayCount: plan.extendedDisplays.length,
            singleDisplayMode: plan.singleDisplayMode,
            hasDisplayPermission: hasPermission,
            lastVerifiedBounds: null,
            recoveryNotice: '',
            lastError: '',
            updatedAt: Date.now(),
        });
        return { ok: true, settings, state: nextState, plan };
    });
}

async function pwRestoreDefaultPresentationWorkspace() {
    return serializeDetachedPanel(async () => {
        const current = await pwLoadSettings();
        const { displays, hasPermission } = await pwQueryRawSystemDisplays();
        const extended = displays.filter(d => !d.isMirroring);
        const active = extended.length ? extended : displays;
        const primary = active.find(d => d.isPrimary) || active[0];
        const secondary = active.find(d => d.id !== primary.id) || primary;

        const reset = await pwSaveSettings({
            ...pwDefaultPresentationSettings(),
            enabled: current.enabled,
            presentationDisplayId: primary.id,
            workspaceDisplayId: secondary.id,
            shareAppPreset: current.shareAppPreset,
            singleDisplayFallbackMode: current.singleDisplayFallbackMode,
        });
        const plan = pwResolveWorkspacePlan(displays, reset);
        const prevState = await pwLoadState();
        const liveWindowId = await pwVerifyLiveWorkspaceWindow(prevState);

        let verifiedBounds = plan.bounds;
        if (liveWindowId !== null) {
            verifiedBounds = await pwMoveWindowWithBoundedRetry(liveWindowId, plan.bounds);
        }
        const nextState = await pwSaveState({
            ...prevState,
            status: liveWindowId !== null
                ? (plan.singleDisplayMode ? 'single-display-fallback' : 'active')
                : 'inactive',
            activeWindowId: liveWindowId,
            resolvedPresentationDisplayId: plan.presentationDisplay.id,
            resolvedWorkspaceDisplayId: plan.workspaceDisplay.id,
            displayCount: plan.displays.length,
            extendedDisplayCount: plan.extendedDisplays.length,
            singleDisplayMode: plan.singleDisplayMode,
            hasDisplayPermission: hasPermission,
            lastVerifiedBounds: liveWindowId !== null ? verifiedBounds : null,
            recoveryNotice: 'Restored default workspace layout and display assignments.',
            lastError: '',
            updatedAt: Date.now(),
        });
        return { ok: true, settings: reset, state: nextState, plan };
    });
}

function pwAttachSystemListeners() {
    const displayEvent = chrome?.system?.display?.onDisplayChanged;
    if (displayEvent?.addListener && pwAttachedDisplayEvent !== displayEvent) {
        displayEvent.addListener(() => {
            if (pwDisplayChangeTimer) clearTimeout(pwDisplayChangeTimer);
            pwDisplayChangeTimer = setTimeout(() => {
                void serializeDetachedPanel(() => pwSyncWorkspaceToDisplays('display-changed')).catch(() => {});
            }, 120);
        });
        pwAttachedDisplayEvent = displayEvent;
    }

    const boundsEvent = chrome?.windows?.onBoundsChanged;
    if (boundsEvent?.addListener && pwAttachedBoundsEvent !== boundsEvent) {
        boundsEvent.addListener(window => {
            if (!window?.id || Date.now() < pwSuppressBoundsSaveUntil) return;
            if (window.state && window.state !== 'normal') return;
            if (pwBoundsSaveTimer) clearTimeout(pwBoundsSaveTimer);
            pwBoundsSaveTimer = setTimeout(() => {
                void serializeDetachedPanel(async () => {
                    const state = await pwLoadState();
                    if (state.activeWindowId !== window.id) return;
                    if (!window.width || !window.height || typeof window.left !== 'number' || typeof window.top !== 'number') return;
                    const clean = pwSanitizeRect({
                        left: window.left,
                        top: window.top,
                        width: window.width,
                        height: window.height,
                    });
                    if (!clean || !state.resolvedWorkspaceDisplayId) return;
                    const settings = await pwLoadSettings();
                    const savedBounds = { ...settings.savedBounds, [state.resolvedWorkspaceDisplayId]: clean };
                    await pwSaveSettings({ ...settings, savedBounds, panelWidth: pwClampNumber(clean.width, MIN_PRESENTATION_WIDTH, MAX_PRESENTATION_WIDTH, settings.panelWidth), panelHeight: pwClampNumber(clean.height, MIN_PRESENTATION_HEIGHT, MAX_PRESENTATION_HEIGHT, settings.panelHeight) });
                }).catch(() => {});
            }, 250);
        });
        pwAttachedBoundsEvent = boundsEvent;
    }
}

function initPresentationWorkspaceBackground(): void {
    if (typeof chrome === 'undefined' || !chrome.runtime?.id) return;
    pwAttachSystemListeners();

    chrome.permissions?.onAdded?.addListener(() => {
        pwAttachSystemListeners();
        void serializeDetachedPanel(() => pwSyncWorkspaceToDisplays('permission-added')).catch(() => {});
    });

    chrome.windows?.onRemoved?.addListener(windowId => {
        void (async () => {
            const state = await pwLoadState();
            if (state.activeWindowId !== windowId) return;
            await pwSaveState({
                ...state,
                status: 'inactive',
                activeWindowId: null,
                lastVerifiedBounds: null,
                recoveryNotice: 'Workspace window was closed; saved display settings preserved.',
            });
        })().catch(() => {});
    });

    // Reconcile any stale activeWindowId left across browser restart / SW wakeup.
    void serializeDetachedPanel(async () => {
        const state = await pwLoadState();
        if (state.activeWindowId !== null) {
            await pwSyncWorkspaceToDisplays('startup-recovery');
        }
    }).catch(() => {});
}

function handlePresentationWorkspaceMessage(request: any, sendResponse: (response?: any) => void): boolean {
    pwAttachSystemListeners();
    if (request?.screenHint && typeof request.screenHint === 'object') {
        pwSenderScreenHint = request.screenHint;
    }

    const run = async () => {
        if (request.action === 'presentation:getState') {
            const settings = await pwLoadSettings();
            const prevState = await pwLoadState();
            const { displays, hasPermission } = await pwQueryRawSystemDisplays();
            const plan = pwResolveWorkspacePlan(displays, settings);
            const liveWindowId = await pwVerifyLiveWorkspaceWindow(prevState);
            const state: PresentationWorkspaceState = {
                ...prevState,
                status: liveWindowId !== null
                    ? (plan.singleDisplayMode ? 'single-display-fallback' : 'active')
                    : (prevState.status === 'error' ? 'error' : 'inactive'),
                activeWindowId: liveWindowId,
                resolvedPresentationDisplayId: plan.presentationDisplay.id,
                resolvedWorkspaceDisplayId: plan.workspaceDisplay.id,
                displayCount: plan.displays.length,
                extendedDisplayCount: plan.extendedDisplays.length,
                singleDisplayMode: plan.singleDisplayMode,
                hasDisplayPermission: hasPermission,
                recoveryNotice: prevState.recoveryNotice || plan.recoveryNotice,
            };
            return { ok: true, settings, state, plan };
        }

        if (request.action === 'presentation:updateSettings') {
            return serializeDetachedPanel(async () => {
                const current = await pwLoadSettings();
                const patch = request.settings || {};
                const sizeChanged = (
                    (patch.panelWidth !== undefined && patch.panelWidth !== current.panelWidth)
                    || (patch.panelHeight !== undefined && patch.panelHeight !== current.panelHeight)
                );
                const merged = pwSanitizeSettings({ ...current, ...patch });
                if (sizeChanged && merged.savedBounds && typeof merged.savedBounds === 'object') {
                    const updatedBounds: Record<string, PresentationRect> = {};
                    for (const [dispId, rect] of Object.entries(merged.savedBounds)) {
                        updatedBounds[dispId] = {
                            ...rect,
                            width: merged.panelWidth,
                            height: merged.panelHeight,
                        };
                    }
                    merged.savedBounds = updatedBounds;
                }
                const settings = await pwSaveSettings(merged);
                const prevState = await pwLoadState();
                const { displays, hasPermission } = await pwQueryRawSystemDisplays();
                const plan = pwResolveWorkspacePlan(displays, settings);
                const liveWindowId = await pwVerifyLiveWorkspaceWindow(prevState);

                let verifiedBounds = prevState.lastVerifiedBounds;
                const displayChanged = (
                    prevState.resolvedPresentationDisplayId !== plan.presentationDisplay.id
                    || prevState.resolvedWorkspaceDisplayId !== plan.workspaceDisplay.id
                );
                if (liveWindowId !== null && (sizeChanged || displayChanged)) {
                    verifiedBounds = await pwMoveWindowWithBoundedRetry(liveWindowId, plan.bounds, false);
                }

                const state = await pwSaveState({
                    ...prevState,
                    status: liveWindowId !== null
                        ? (plan.singleDisplayMode ? 'single-display-fallback' : 'active')
                        : 'inactive',
                    activeWindowId: liveWindowId,
                    resolvedPresentationDisplayId: plan.presentationDisplay.id,
                    resolvedWorkspaceDisplayId: plan.workspaceDisplay.id,
                    displayCount: plan.displays.length,
                    extendedDisplayCount: plan.extendedDisplays.length,
                    singleDisplayMode: plan.singleDisplayMode,
                    hasDisplayPermission: hasPermission,
                    lastVerifiedBounds: verifiedBounds,
                    recoveryNotice: plan.recoveryNotice,
                    lastError: '',
                });
                return { ok: true, settings, state, plan };
            });
        }

        if (request.action === 'presentation:start') {
            return pwStartPresentationWorkspace(request);
        }

        if (request.action === 'presentation:stop') {
            return pwStopPresentationWorkspace();
        }

        if (request.action === 'presentation:restoreDefault') {
            return pwRestoreDefaultPresentationWorkspace();
        }

        if (request.action === 'presentation:syncDisplays') {
            return serializeDetachedPanel(async () => {
                await pwSyncWorkspaceToDisplays('manual-refresh');
                const settings = await pwLoadSettings();
                const state = await pwLoadState();
                const { displays } = await pwQueryRawSystemDisplays();
                const plan = pwResolveWorkspacePlan(displays, settings);
                return { ok: true, settings, state, plan };
            });
        }

        return { error: `Unknown presentation action: ${String(request?.action || '')}` };
    };

    run()
        .then(sendResponse)
        .catch(async error => {
            const prevState = await pwLoadState().catch(() => pwDefaultPresentationState());
            const message = error instanceof Error ? error.message : String(error);
            await pwSaveState({ ...prevState, status: 'error', lastError: message }).catch(() => {});
            sendResponse({ ok: false, error: message });
        });
    return true;
}
