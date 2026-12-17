import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { razorpayClient } from "../../api/src/razorpay.ts";

const directory = fileURLToPath(new URL("..",import.meta.url));
const edge = join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)",
  "Microsoft/Edge/Application/msedge.exe");
const browser = process.env.CHECKOUT_TEST_BROWSER ?? [edge,"/usr/bin/chromium","/usr/bin/google-chrome"].find(existsSync);
const account = "63fbdc52-2ca3-4a2f-8070-a520c46a7a2f";
const otherAccount = "7f4d284a-4170-4443-bfaf-496dc8861258";
const run = "04436bdc-8df9-4e32-ac79-5c4723f5bbcc";
const otherRun = "a1f0ed12-50e5-486f-bcf8-81347fc804df";
const order = "40e6200d-3361-4415-a541-b928ccb30f5c";
const secret = "fabricated-issued-api-secret";
const invoice = "FABRICATED-PRIVATE-INVOICE";
const summary = { run_id:run,state:"succeeded",hold_paise:250,charged_paise:250,released_paise:0 };
const processor = `
window.Razorpay = class {
  constructor(options) { this.options = options; }
  open() {
    const probes = [() => parent.document.body.innerText, () => document.cookie, () => localStorage.length];
    const isolated = probes.every(probe => {
      try { probe(); return false; } catch (error) { return error.name === "SecurityError"; }
    });
    const { key, order_id, amount, currency, config } = this.options;
    parent.postMessage({ fixture:true,isolated,key,order_id,amount,currency,config,referrer:document.referrer },new URL(location.href).origin);
    this.options.handler({ razorpay_payment_id:"pay_browser_fixture" });
  }
};`;

async function until(read, description, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read().catch(() => undefined);
    if (value) return value;
    await delay(100);
  }
  assert.fail("Timed out waiting for " + description);
}

async function listen(server) {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  return server.address().port;
}

async function devtools(url) {
  const socket = new WebSocket(url);
  await once(socket,"open");
  let sequence = 0;
  const pending = new Map();
  function send(method,params = {},sessionId) {
    const id = ++sequence;
    return new Promise((resolve,reject) => {
      pending.set(id,{ resolve,reject });
      socket.send(JSON.stringify({ id,method,params,sessionId }));
    });
  }
  socket.addEventListener("message",({ data }) => {
    const { id,result,error,method,params,sessionId } = JSON.parse(data);
    if (pending.has(id)) {
      const reply = pending.get(id);
      pending.delete(id);
      if (error) reply.reject(Error(error.message));
      else reply.resolve(result);
    }
    if (method === "Target.attachedToTarget") {
      void intercept(params.sessionId).finally(() => send("Runtime.runIfWaitingForDebugger",{},params.sessionId))
        .catch(() => socket.close());
    }
    if (method === "Fetch.requestPaused") {
      void send("Fetch.fulfillRequest",{ requestId:params.requestId,responseCode:200,
        responseHeaders:[{ name:"Content-Type",value:"application/javascript" }],
        body:Buffer.from(processor).toString("base64"),
      },sessionId).catch(() => socket.close());
    }
  });
  socket.addEventListener("close",() => {
    for (const reply of pending.values()) reply.reject(Error("Browser disconnected"));
  });
  const intercept = sessionId => send("Fetch.enable",
    { patterns:[{ urlPattern:"https://checkout.razorpay.com/v1/checkout.js" }] },sessionId);
  await send("Target.setAutoAttach",{ autoAttach:true,waitForDebuggerOnStart:true,flatten:true });
  await intercept();
  return { send,close:() => socket.close() };
}

test("sandboxed Razorpay Checkout cannot read owner secrets and returns to order status",{
  skip:!browser && "Set CHECKOUT_TEST_BROWSER to a Chromium browser",
  timeout:90_000,
},async t => {
  let orderReads = 0;
  let issueCount = 0;
  let disputeBody;
  const summaryPaths = ["/v1/account","/v1/keys","/v1/orders","/v1/usage"];
  const delayed = new Set();
  const refreshGate = Promise.withResolvers();
  let delayFirstAccount = false;
  const requests = [];
  const providerOrder = { id:"order_browser_fixture",status:"created",amount:11800 };
  let created = false;
  const provider = razorpayClient({ merchant:"acc_browser",environment:"test",keyId:"rzp_test_browser_fixture",
    webhookSecrets:["fabricated-webhook-key"] },"fabricated-secret",async (url,options) => {
    if (options.method === "POST") {
      assert.equal(url,"https://api.razorpay.com/v1/orders");
      assert.deepEqual(JSON.parse(options.body),{ receipt:order,amount:11800,currency:"INR",partial_payment:false,
        notes:{ agent_store:"fabricated-order-binding" } });
      created = true;
    } else {
      assert.equal(url,"https://api.razorpay.com/v1/orders/" + providerOrder.id);
      assert.equal(created,true);
    }
    return Response.json(providerOrder);
  });
  const api = createServer(async (req,res) => {
    requests.push(req.method + " " + req.url);
    const other = req.headers["x-account-id"] === otherAccount;
    if (!other && delayFirstAccount && req.method === "GET" && summaryPaths.includes(req.url)) {
      delayed.add(req.url);
      await refreshGate.promise;
    }
    const orderView = remote => ({ order_id:order,state:remote.status,gross_paise:remote.amount,
      checkout_reference:remote.id,checkout_public_key:provider.keyId });
    const fixture = {
      "/v1/account/session":{ account_id:account,account_ids:[account,otherAccount],csrf_token:"fabricated-csrf" },
      "/v1/account":{ status:"active",daily_cap_paise:5000,available_paise:other ? 4321 : 0,reserved_paise:0,
        refund_pending_paise:0,account_remaining_today_paise:5000 },
      "/v1/keys":{ keys:[{ id:other ? otherAccount : account,public_prefix:other ? "second-account-key" : "first-account-key",
        scopes:[],allowed_tool_ids:[],call_cap_paise:0,daily_cap_paise:0,paused:false,revoked_at:null,expires_at:null }] },
      "/v1/orders":{ orders:created && !other ? [{ id:order,state:"created" }] : [] },
      "/v1/usage":{ receipts:[other ? { ...summary,run_id:otherRun } : summary],next_cursor:null },
      ["/v1/runs/" + run]:{ ...summary,result:{ invoice_number:invoice } },
    };
    let response = fixture[req.url];
    if (req.url === "/v1/orders/" + order) {
      orderReads++;
      response = orderView(await provider.order(providerOrder.id));
    }
    if (req.url === "/v1/orders" && req.method === "POST" && req.headers["idempotency-key"]) {
      req.resume();
      response = orderView(await provider.createOrder(order,"fabricated-order-binding"));
    }
    if (req.url === "/v1/keys" && req.method === "POST" && req.headers["x-csrf-token"] === "fabricated-csrf") {
      req.resume();
      issueCount++;
      response = { secret };
    }
    if (req.url === "/v1/runs/" + run + "/disputes" && req.method === "POST" &&
        req.headers["x-csrf-token"] === "fabricated-csrf") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      disputeBody = Buffer.concat(chunks).toString();
      response = { case_id:"fabricated-case" };
    }
    res.writeHead(response ? 200 : 404,{ "Content-Type":"application/json" }).end(JSON.stringify(response ?? {}));
  });
  const apiPort = await listen(api);
  t.after(() => { refreshGate.resolve(); api.closeAllConnections(); api.close(); });
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const web = "http://127.0.0.1:" + port;
  let output = "";
  const next = spawn(process.execPath,[join(directory,"node_modules/next/dist/bin/next"),
    ...(existsSync(join(directory,".next/BUILD_ID")) ? ["start"] : ["dev","--webpack"]),"-H","127.0.0.1","-p",String(port)],
  { cwd:directory,env:{ ...process.env,AGENT_STORE_API_ORIGIN:"http://127.0.0.1:" + apiPort },windowsHide:true });
  next.stdout.on("data",chunk => { output += chunk; });
  next.stderr.on("data",chunk => { output += chunk; });
  t.after(() => next.kill());
  await until(() => fetch(web + "/checkout").then(response => response.ok),"Next.js startup",30_000)
    .catch(error => assert.fail(error.message + "\n" + output));

  const temporary = await realpath(tmpdir());
  const profile = await mkdtemp(join(temporary,"agent-store-checkout-"));
  const chrome = spawn(browser,["--headless","--disable-gpu","--no-first-run","--no-default-browser-check",
    "--disable-background-networking","--no-proxy-server","--remote-debugging-port=0","--user-data-dir=" + profile,
    ...(process.env.CHECKOUT_TEST_BROWSER_NO_SANDBOX === "1" ?
      ["--no-sandbox","--disable-features=NetworkServiceSandbox","--enable-features=NetworkServiceInProcess"] : []),
    web + "/owner"],
  { windowsHide:true,stdio:"ignore" });
  const exited = once(chrome,"exit").catch(() => {});
  t.after(async () => {
    chrome.kill();
    await exited;
    assert.equal(dirname(await realpath(profile)),temporary);
    await rm(profile,{ recursive:true,force:true,maxRetries:5,retryDelay:200 });
  });
  const debug = await until(async () => (await readFile(join(profile,"DevToolsActivePort"),"utf8")).split("\n")[0],
    "Chromium DevTools");
  const tab = await until(async () => {
    const tabs = await fetch("http://127.0.0.1:" + debug + "/json/list").then(response => response.json());
    return tabs.find(target => target.type === "page" && target.url === web + "/owner");
  },"owner browser tab");
  const { send,close } = await devtools(tab.webSocketDebuggerUrl);
  t.after(close);
  async function evaluate(expression) {
    const result = await send("Runtime.evaluate",{ expression,returnByValue:true });
    assert.equal(result.exceptionDetails,undefined,JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  await until(() => evaluate(`Array.from(document.querySelectorAll('button')).some(button => button.textContent === '${run}')`),"owner data")
    .catch(async error => assert.fail([error.message,await evaluate("location.href + ' ' + document.body?.innerText").catch(String),
      requests.join(", "),output].join("\n")));
  await evaluate(`addEventListener("message",event => { if (event.data?.fixture) window.checkoutProbe = event.data; });
    document.cookie = "fixture=owner";`);
  await evaluate(`document.querySelector("details").open = true;
    Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Issue key").click();`);
  await until(() => evaluate(`document.body.textContent.includes('${secret}') &&
    Array.from(document.querySelectorAll('button')).some(button => button.textContent === '${run}' && !button.disabled)`),"issued secret");
  await evaluate(`Array.from(document.querySelectorAll("button")).find(button => button.textContent === "${run}").click()`);
  await until(() => evaluate(`document.body.textContent.includes('${invoice}')`),"invoice receipt");
  assert.equal(issueCount,1);
  await evaluate(`Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Create UPI order").click()`);
  await until(() => evaluate(`(() => {
    const button = Array.from(document.querySelectorAll("button")).find(button => button.textContent.includes("by UPI"));
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`),"enabled order checkout");
  const frame = await until(() => evaluate(`document.querySelector('iframe[title="Razorpay UPI checkout"]')?.src`),"checkout frame");
  assert.equal(new URL(frame).hash,"#key=rzp_test_browser_fixture&order=order_browser_fixture");
  assert.equal(await evaluate(`typeof window.Razorpay`),"undefined");
  const beforeReturn = orderReads;
  const probe = await until(async () => {
    const existing = await evaluate("window.checkoutProbe");
    if (existing) return existing;
    const box = await evaluate(`(() => {
      const frame = document.querySelector('iframe[title="Razorpay UPI checkout"]');
      if (!frame) return;
      frame.scrollIntoView({ block:"center" });
      const b = frame.getBoundingClientRect();
      return { x:b.left + 42,y:b.top + 18 };
    })()`);
    if (box) {
      await send("Input.dispatchMouseEvent",{ ...box,type:"mousePressed",button:"left",clickCount:1 });
      await send("Input.dispatchMouseEvent",{ ...box,type:"mouseReleased",button:"left",clickCount:1 });
    }
  },"Razorpay launch");
  assert.deepEqual({ ...probe,config:undefined },{ fixture:true,isolated:true,key:"rzp_test_browser_fixture",
    order_id:"order_browser_fixture",amount:11800,currency:"INR",config:undefined,referrer:"" });
  assert.deepEqual(probe.config.display.blocks.upi.instruments,[{ method:"upi" }]);
  await until(async () => orderReads > beforeReturn &&
    await evaluate(`!document.querySelector('iframe[title="Razorpay UPI checkout"]')`),"return to authoritative order status");
  assert.equal(await evaluate(`document.body.textContent.includes("Order status: created")`),true);
  await until(async () => evaluate(`Array.from(document.querySelectorAll("button"))
    .some(button => button.textContent === "Dispute charge" && !button.disabled)`),"charge dispute action");
  await evaluate(`Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Dispute charge").click()`);
  await until(() => evaluate(`document.body.textContent.includes("Charge dispute fabricated-case submitted.")`),"charge dispute case");
  assert.equal(disputeBody,"");

  // Polling can refresh account data while the account picker is enabled.
  delayFirstAccount = true;
  providerOrder.status = "funded";
  await until(async () => delayed.size === summaryPaths.length,"first account polling refresh");
  const completedRefreshes = "performance.getEntriesByType('resource').filter(entry => " +
    "['/gateway/v1/account','/gateway/v1/keys','/gateway/v1/orders','/gateway/v1/usage'].includes(new URL(entry.name).pathname)).length";
  await evaluate(`(() => {
    const picker = document.querySelector("select");
    picker.value = '${otherAccount}';
    picker.dispatchEvent(new Event("change",{ bubbles:true }));
  })()`);
  await until(() => evaluate(`document.body.textContent.includes('${otherRun}') &&
    document.body.textContent.includes('₹43.21') && document.body.textContent.includes('second-account-key')`),"second account data");
  const beforeRelease = await evaluate(completedRefreshes);
  refreshGate.resolve();
  await until(async () => await evaluate(completedRefreshes) >= beforeRelease + summaryPaths.length,"delayed first account responses");
  await send("Runtime.evaluate",{ expression:"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",awaitPromise:true });
  assert.equal(await evaluate(`document.body.textContent.includes('${otherRun}') &&
    !document.body.textContent.includes('${run}') && document.body.textContent.includes('₹43.21') &&
    document.body.textContent.includes('second-account-key') && !document.body.textContent.includes('first-account-key') &&
    !Array.from(document.querySelectorAll("option")).some(option => option.value === '${order}')`),true);

  const ownerRequests = requests.length;
  await send("Page.navigate",{ url:web + "/" });
  await until(() => evaluate(`document.querySelector('h1')?.textContent === 'Fixture playground'`),"public playground");
  const playgroundText = await evaluate("document.body.textContent");
  assert.ok(playgroundText.includes("₹2.50 per accepted physical page"));
  assert.ok(playgroundText.includes("Sample supplier · DEMO-001"));
  assert.ok(playgroundText.includes("₹118.00"));
  const showExtraction = () => evaluate(`Array.from(document.querySelectorAll('button'))
    .find(button => button.textContent === 'Show sample extraction').click()`);
  const sampleReceipt = () => evaluate(`JSON.parse(document.querySelector('pre').textContent).receipt`);
  const accepted = await until(async () => {
    await showExtraction();
    return sampleReceipt();
  },"accepted sample extraction");
  assert.deepEqual(accepted,{ outcome:"accepted",billed_units:1,charged_paise:250,released_paise:0 });
  await evaluate(`const select = document.querySelector('select');
    select.value = 'review';
    select.dispatchEvent(new Event('change',{ bubbles:true }));`);
  await until(() => evaluate(`document.querySelector('pre') === null`),"sample output reset");
  await showExtraction();
  const review = await until(sampleReceipt,"review sample extraction");
  assert.deepEqual(review,{ outcome:"needs_review",billed_units:0,charged_paise:0,released_paise:250 });
  assert.equal(requests.length,ownerRequests,"public fixtures must run without calling the API");
});
