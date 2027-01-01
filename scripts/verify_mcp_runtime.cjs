// Actual installed MCP SDK talking to a disposable local FastAPI server.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const [base, sdk, mode] = process.argv.slice(2);
const sdkRequire = createRequire(path.join(sdk, 'package.json'));
const { Client } = sdkRequire('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = sdkRequire('@modelcontextprotocol/sdk/client/streamableHttp.js');
const staticToken = 'synthetic-sdk-static-credential';
const expectedVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'extension', 'manifest.json'), 'utf8')).version;
async function sdkCheck(token, method) {
  const start = performance.now();
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {requestInit:{headers:{Authorization:'Bearer '+token}}});
  const client = new Client({name:'synthetic-development-sdk',version:'1.0.0'});
  try {
    await client.connect(transport);
    const connectMs = Math.round(performance.now()-start);
    const {tools} = await client.listTools();
    assert.equal(tools.length, 6);
    for (const tool of tools) {
      let args={};
      if (tool.name==='assistant_search_documentation') args={query:'OAuth',limit:2};
      if (tool.name==='assistant_inspect_page_summary') args={url:'https://example.com/docs',dom_snapshot:{elements:[{tag:'h1',text:'Synthetic docs'}]}};
      const result=await client.callTool({name:tool.name,arguments:args});
      assert.equal(result.isError ?? false,false,tool.name);
      if (['assistant_get_health','assistant_get_status'].includes(tool.name)) {
        assert.equal(result.structuredContent.version,expectedVersion);
        assert.deepEqual(result.structuredContent.authentication,{authenticated:true,method});
      }
    }
    const denied = await fetch(base+'/mcp/call',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({name:'assistant_propose_plan',arguments:{goal:'Summarize synthetic docs',url:'https://example.com/docs'}})});
    assert.equal(denied.status,403);
    if (typeof transport.terminateSession==='function') await transport.terminateSession();
    return {method,tools:tools.length,mutationsDenied:true,connectMs,totalMs:Math.round(performance.now()-start)};
  } finally { await client.close(); }
}
async function chromeCheck() {
  const { chromium }=require('playwright');
  let browser;
  const installedChrome='C:/Program Files/Google/Chrome/Application/chrome.exe';
  const executablePath=process.env.ASSISTANT_TEST_CHROME||(fs.existsSync(installedChrome)?installedChrome:undefined);
  const options=executablePath?{executablePath}:{};
  try { browser=await chromium.launch({...options,headless:true,timeout:20000}); }
  catch { return {status:'blocked',reason:'existing Chrome could not launch in this environment'}; }
  try {
    const context=await browser.newContext();
    await context.route('**/*', async route => {
      if (!route.request().url().startsWith(base + '/')) return route.abort('blockedbyclient');
      return route.fallback();
    });
    const page=await context.newPage();
    const redirect='https://chatgpt.com/connector_platform_oauth_redirect';
    const verifier='synthetic_pkce_verifier_0123456789abcdefghijklmnopqrstuvwxyz_ABCDEF';
    const reg=await fetch(base+'/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:'Synthetic Chrome OAuth',redirect_uris:[redirect],token_endpoint_auth_method:'none',scope:'mcp:read mcp:research'})});
    assert.equal(reg.status,201);const info=await reg.json();
    // Intercept the local 303 redirect before Chromium dispatches any external request.
    let callback;
    await page.route(base+'/oauth/authorize',async route=>{
      if(route.request().method()!=='POST')return route.fallback();
      const response=await route.fetch({maxRedirects:0});
      assert.equal(response.status(),303);
      const location=response.headers()['location']||'';
      assert.ok(location.startsWith(redirect+'?'));
      callback=new URL(location);
      await route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><p id="cb-ok">Synthetic callback received</p>'});
    });
    const query=new URLSearchParams({response_type:'code',client_id:info.client_id,redirect_uri:redirect,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',scope:'mcp:read mcp:research',state:'synthetic-state'});
    await page.goto(base+'/oauth/authorize?'+query);
    await page.locator('input[name="admin_password"]').fill('synthetic-sdk-consent-password');
    await page.locator('button[value="approve"]').click();
    await page.locator('#cb-ok').waitFor({timeout:10000});
    assert.equal(callback.searchParams.get('state'),'synthetic-state');
    const tokenRes=await fetch(base+'/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:info.client_id,redirect_uri:redirect,code:callback.searchParams.get('code'),code_verifier:verifier})});
    assert.equal(tokenRes.status,200);
    const {access_token}=await tokenRes.json();
    return {status:'passed',browser:browser.version(),sdk:await sdkCheck(access_token,'oauth')};
  } finally { await browser.close(); }
}
async function oauthHttpCheck() {
  const redirect='https://claude.ai/api/mcp/auth_callback';
  const verifier='synthetic_http_pkce_0123456789abcdefghijklmnopqrstuvwxyz_ABCDEF';
  const registration=await fetch(base+'/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:'Synthetic SDK OAuth',redirect_uris:[redirect],token_endpoint_auth_method:'none',scope:'mcp:read mcp:research offline_access'})});
  assert.equal(registration.status,201);const info=await registration.json();
  const query=new URLSearchParams({response_type:'code',client_id:info.client_id,redirect_uri:redirect,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',scope:'mcp:read mcp:research offline_access',state:'synthetic-state'});
  const consent=await fetch(base+'/oauth/authorize?'+query);
  assert.equal(consent.status,200);
  assert.ok(consent.headers.get('content-security-policy').includes('https://claude.ai'));
  const csrf=(await consent.text()).match(/name="csrf_token"\s+value="([^"]+)"/)[1];
  const approved=await fetch(base+'/oauth/authorize',{method:'POST',redirect:'manual',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf_token:csrf,action:'approve',admin_password:'synthetic-sdk-consent-password'})});
  assert.equal(approved.status,303);const location=new URL(approved.headers.get('location'));
  assert.equal(location.searchParams.get('state'),'synthetic-state');
  const tokenResponse=await fetch(base+'/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:info.client_id,redirect_uri:redirect,code:location.searchParams.get('code'),code_verifier:verifier})});
  assert.equal(tokenResponse.status,200);const token=await tokenResponse.json();
  const first=await sdkCheck(token.access_token,'oauth');
  const refreshed=await fetch(base+'/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',client_id:info.client_id,refresh_token:token.refresh_token})});
  assert.equal(refreshed.status,200);const fresh=await refreshed.json();
  return {first,refreshed:await sdkCheck(fresh.access_token,'oauth')};
}
(async()=>{
  assert.equal((await fetch(base+'/mcp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})})).status,401);
  let sdkVersion;
  try {
    let dir = path.dirname(sdkRequire.resolve('@modelcontextprotocol/sdk/client/index.js'));
    while (dir !== path.dirname(dir)) {
      const cand = path.join(dir, 'package.json');
      if (fs.existsSync(cand)) {
        const pkg = JSON.parse(fs.readFileSync(cand, 'utf8'));
        if (pkg.name === '@modelcontextprotocol/sdk') { sdkVersion = pkg.version; break; }
      }
      dir = path.dirname(dir);
    }
  } catch {}
  if (!sdkVersion) sdkVersion = sdkRequire('./package.json').version;
  const result={sdkVersion,static:await sdkCheck(staticToken,'static_bearer'),oauth:await oauthHttpCheck()};
  if(mode==='chrome')result.chrome=await chromeCheck();
  console.log(JSON.stringify(result));
})().catch(error=>{console.log(JSON.stringify({status:'failed',errorType:error.name}));process.exitCode=1;});
