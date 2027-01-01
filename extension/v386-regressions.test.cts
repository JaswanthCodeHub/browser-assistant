const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');

function readBuilt(name: string): string {
    return fs.readFileSync(path.resolve(__dirname, name), 'utf8');
}

function makeImgNode(src: string) {
    return {
        tagName: 'IMG',
        currentSrc: src,
        src,
        naturalWidth: 100,
        naturalHeight: 100,
        parentElement: null,
        closest: () => null,
        getClientRects: () => [{width: 100, height: 100}],
        getAttribute: (name: string) => (name === 'src' ? src : null),
    };
}

function makeQuestion(node: unknown) {
    return {
        visualRegion: {
            matches: () => false,
            querySelectorAll: () => [node],
        },
        options: [],
    };
}

test('v3.8.6 question-visuals rejects null response.body cleanly', async () => {
    const imgNode = makeImgNode('https://example.test/chart.png');
    const windowObj: any = {
        location: {href: 'https://example.test/q'},
        fetch: async () => ({
            ok: true,
            headers: {get: (name: string) => (name === 'content-type' ? 'image/png' : '10')},
            body: null,
        }),
        setTimeout,
        clearTimeout,
    };
    const context = {
        window: windowObj,
        location: windowObj.location,
        document: {createElement: () => ({})},
        AbortSignal,
        URL,
        Image: class {},
        XMLSerializer: class { serializeToString() { return ''; } },
        btoa,
    };
    vm.runInNewContext(readBuilt('question-visuals.js'), context);
    await assert.rejects(
        () => windowObj.BrowserAssistantQuestionVisuals.capture(makeQuestion(imgNode)),
        /Question illustration could not be read\./,
    );
});

test('v3.8.6 question-visuals rejects malformed illustration URL cleanly', async () => {
    const imgNode = makeImgNode('http://[::invalid');
    const windowObj: any = {
        location: {href: 'https://example.test/q'},
        fetch: async () => { throw new Error('should not fetch'); },
        setTimeout,
        clearTimeout,
    };
    const context = {
        window: windowObj,
        location: windowObj.location,
        document: {createElement: () => ({})},
        AbortSignal,
        URL,
        Image: class {},
        XMLSerializer: class { serializeToString() { return ''; } },
        btoa,
    };
    vm.runInNewContext(readBuilt('question-visuals.js'), context);
    await assert.rejects(
        () => windowObj.BrowserAssistantQuestionVisuals.capture(makeQuestion(imgNode)),
        /Question illustration URL is invalid\./,
    );
});

test('v3.8.6 question-visuals rejects null canvas 2d context cleanly', async () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    const imgNode = makeImgNode(dataUrl);
    const windowObj: any = {
        location: {href: 'https://example.test/q'},
        fetch: async () => { throw new Error('should not fetch'); },
        setTimeout,
        clearTimeout,
    };
    class FakeImage {
        naturalWidth = 64;
        naturalHeight = 64;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
            queueMicrotask(() => this.onload?.());
        }
    }
    const context = {
        window: windowObj,
        location: windowObj.location,
        document: {
            createElement: () => ({
                width: 0,
                height: 0,
                getContext: () => null,
                toDataURL: () => dataUrl,
            }),
        },
        AbortSignal,
        URL,
        Image: FakeImage,
        XMLSerializer: class { serializeToString() { return ''; } },
        btoa,
    };
    vm.runInNewContext(readBuilt('question-visuals.js'), context);
    await assert.rejects(
        () => windowObj.BrowserAssistantQuestionVisuals.capture(makeQuestion(imgNode)),
        /Question illustration could not be rendered\./,
    );
});

test('v3.8.6 detached-panel falls back when CSS.escape is unavailable', () => {
    const {window, document} = parseHTML(
        '<html><body><div id="status"></div><div id="countdown"></div><div id="shell"></div></body></html>',
    );
    const src = readBuilt('detached-panel.js');
    assert.match(src, /typeof CSS !== 'undefined' && typeof CSS\.escape === 'function'/);
    assert.doesNotMatch(src, /\[data-panel-control="' \+ CSS\.escape\(/);
    assert.ok(window && document);
});
