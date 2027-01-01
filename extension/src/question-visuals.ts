// Read complete question illustrations, including images outside the viewport.
// Never substitute a partial screenshot or a text-only guess for a failed read.
// Images are fetched directly from the isolated content-script context so
// ordinary page-origin CORS rules apply. No privileged background-worker
// fetch is used for page-controlled question-image URLs, which prevents
// DNS rebinding / SSRF through the extension service worker.
// The `sendMessage` parameter is retained for interface compatibility with
// existing callers; image fetching no longer goes through the background worker.
(function () {
    function nodes(question) {
        const found = new Set<Element>();
        const optionRegions = question.options.map(option => option.node).filter(Boolean);
        for (const region of [question.visualRegion, ...optionRegions]) {
            if (!region) continue;
            const candidates = region.matches('img,svg,canvas') ? [region] : region.querySelectorAll('img,svg,canvas');
            for (const node of candidates) {
                if (node.closest('#assistant-root,nav,aside') || !node.getClientRects().length) continue;
                const button = node.closest('button');
                if (button && !optionRegions.some(option => button.contains(option) && option.contains(node))) continue;
                if (node.parentElement?.closest('svg')) continue;
                const width = node.naturalWidth || node.width?.baseVal?.value || Number(node.getAttribute('width'));
                const height = node.naturalHeight || node.height?.baseVal?.value || Number(node.getAttribute('height'));
                if (width > 0 && height > 0 && width <= 32 && height <= 32) continue;
                found.add(node);
            }
        }
        return [...found];
    }
    function source(node) {
        if (node.tagName.toLowerCase() === 'canvas') return node.toDataURL('image/png');
        if (node.tagName.toLowerCase() === 'svg') return new XMLSerializer().serializeToString(node);
        return node.currentSrc || node.src || node.getAttribute('src') || '';
    }
    function fingerprint(question) { return JSON.stringify(nodes(question).map(source)); }
    async function fetchImageData(imageUrl: string): Promise<string> {
        // Content-script fetch runs under page-origin CORS rules. The
        // extension no longer relays page-controlled URLs through the
        // privileged background worker, so a public-looking DNS name that
        // resolves to a private or metadata address cannot be fetched here.
        const response = await window.fetch(imageUrl, {credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000)});
        if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('Question illustration could not be read.');
        if (Number(response.headers.get('content-length')) > 10000000) throw new Error('Question illustration is too large.');
        if (!response.body) throw new Error('Question illustration could not be read.');
        const reader = response.body.getReader();
        const parts: Uint8Array[] = [];
        let size = 0;
        while (true) {
            const {done, value} = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 10000000) { await reader.cancel(); throw new Error('Question illustration is too large.'); }
            parts.push(value);
        }
        let binary = '';
        for (const part of parts) for (let i = 0; i < part.length; i += 8192) binary += String.fromCharCode(...part.subarray(i, i + 8192));
        const contentType = response.headers.get('content-type')?.split(';')[0] || 'image/png';
        return `data:${contentType};base64,${btoa(binary)}`;
    }
    async function capture(question, _sendMessage?) {
        const visuals = nodes(question);
        if (visuals.length > 5) throw new Error('Question has more than five illustrations; review them manually.');
        const before = fingerprint(question);
        const images = [];
        for (const node of visuals) {
            let data = source(node);
            if (!data) throw new Error('Question illustration has not loaded. No answer was selected.');
            if (node.tagName.toLowerCase() === 'svg') data = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data)}`;
            else if (!data.startsWith('data:')) {
                let imageUrl: string;
                try { imageUrl = new URL(data, location.href).href; }
                catch { throw new Error('Question illustration URL is invalid.'); }
                data = await fetchImageData(imageUrl);
            }
            const picture = await new Promise<HTMLImageElement>((resolve, reject) => {
                const img = new Image();
                const timer = window.setTimeout(() => { img.src = ''; reject(new Error('Question illustration loading timed out.')); }, 10000);
                img.onload = () => { window.clearTimeout(timer); resolve(img); };
                img.onerror = () => { window.clearTimeout(timer); reject(new Error('Question illustration could not be decoded.')); };
                img.src = data;
            });
            if (!(picture.naturalWidth > 0 && picture.naturalHeight > 0)) {
                throw new Error('Question illustration has invalid dimensions.');
            }
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 2400 / Math.max(picture.naturalWidth, picture.naturalHeight));
            canvas.width = Math.max(1, Math.round(picture.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(picture.naturalHeight * scale));
            const context = canvas.getContext('2d');
            if (!context) throw new Error('Question illustration could not be rendered.');
            context.fillStyle = 'white';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(picture, 0, 0, canvas.width, canvas.height);
            images.push(canvas.toDataURL('image/png'));
        }
        if (before !== fingerprint(question)) throw new Error('Question illustration changed while loading. Please restart.');
        return {images, fingerprint: before};
    }
    // Cache positive health-check results per apiRequest function so repeated
    // calls do not re-probe the backend. Only successful results are cached;
    // failures throw and are never cached so a recovered backend is retried.
    const requireBackendCache = new WeakMap<object, {visionBatching: boolean}>();
    async function requireBackend(apiRequest, imageCount = 1) {
        const cached = requireBackendCache.get(apiRequest);
        if (cached) {
            if (imageCount > 3 && !cached.visionBatching) {
                throw new Error('Update and restart the Browser Assistant backend to enable all five images. No partial image request was sent.');
            }
            return;
        }
        const health = await apiRequest('/health', 'GET');
        if (!health?.ok || health.data?.vision_question_context !== true) {
            throw new Error('Restart the Browser Assistant server to enable chart questions. No answer was selected.');
        }
        const visionBatching = health.data.vision_batching === true;
        if (imageCount > 3 && !visionBatching) {
            throw new Error('Update and restart the Browser Assistant backend to enable all five images. No partial image request was sent.');
        }
        requireBackendCache.set(apiRequest, {visionBatching});
    }
    window.BrowserAssistantQuestionVisuals = Object.freeze({nodes, fingerprint, capture, requireBackend});
})();
