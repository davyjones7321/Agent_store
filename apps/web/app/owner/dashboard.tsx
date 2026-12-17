"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";

type Session = { account_id: string; account_ids: string[]; csrf_token: string };
type Account = {
  status: string; available_paise: number; reserved_paise: number; refund_pending_paise: number;
  daily_cap_paise: number; account_remaining_today_paise: number;
};
type Key = {
  id: string; public_prefix: string; scopes: string[]; allowed_tool_ids: string[]; call_cap_paise: number;
  daily_cap_paise: number; paused: boolean; revoked_at: string | null; expires_at: string | null;
};
type Order = {
  order_id: string; state: string; net_paise: number; tax_paise: number; gross_paise: number;
  checkout_reference?: string; checkout_public_key?: string; billing_document_id?: string;
  refunds?: { id: string; state: string; gross_paise: number }[];
};
type OrderSummary = { id: string; state: string };
type Receipt = { run_id: string; state: string; hold_paise: number; charged_paise: number; released_paise: number };
type Usage = { receipts: Receipt[]; next_cursor: string | null };
const currency = new Intl.NumberFormat("en-IN",{ style:"currency",currency:"INR" });
const money = (paise: number) => currency.format(paise / 100);
const scopes = ["uploads:write","tools:run","runs:read","balance:read","usage:read"];
const invoiceTool = "in.gst_invoice.extract";
type Method = "GET" | "POST" | "PATCH" | "DELETE";

function KeyForm({ item, submit, busy }: { item?: Key; submit(body: object): void; busy: boolean }) {
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const expiry = String(form.get("expiry"));
    submit({
      scopes:form.getAll("scope"),allowed_tool_ids:[
        ...(item?.allowed_tool_ids.filter(tool => tool !== invoiceTool) ?? []),
        ...(form.has("invoice") ? [invoiceTool] : []),
      ],
      call_cap_paise:Number(form.get("call")),daily_cap_paise:Number(form.get("day")),
      paused:form.has("pause"),expires_at:form.has("clear_expiry") ? null :
        expiry ? new Date(expiry).toISOString() : item?.expires_at ?? null,
    });
  }
  return <form className="flow" onSubmit={save}>
    <div className="actions">
      <label>Per-call ceiling (paise)<input name="call" type="number" min="0" max="1250" required defaultValue={item?.call_cap_paise ?? 1250} /></label>
      <label>Daily ceiling (paise)<input name="day" type="number" min="0" max="10000" required defaultValue={item?.daily_cap_paise ?? 2000} /></label>
      <label>New expiry (local time)<input name="expiry" type="datetime-local" /></label>
    </div>
    <fieldset><legend>Permissions</legend><div className="actions">
      {scopes.map(scope => <label className="check" key={scope}>
        <input type="checkbox" name="scope" value={scope} defaultChecked={!item || item.scopes.includes(scope)} />{scope}
      </label>)}
    </div></fieldset>
    <div className="actions">
      <label className="check"><input type="checkbox" name="invoice" defaultChecked={!item || item.allowed_tool_ids.includes(invoiceTool)} />GST invoice extraction</label>
      <label className="check"><input type="checkbox" name="pause" defaultChecked={item?.paused ?? false} />Pause new admissions</label>
      {item?.expires_at && <label className="check"><input type="checkbox" name="clear_expiry" />Remove key expiry</label>}
    </div>
    <div><button disabled={busy} className={item ? undefined : "primary"}>{item ? "Save key" : "Issue key"}</button></div>
  </form>;
}

export default function Dashboard() {
  const [session,setSession] = useState<Session | null>(null);
  const activeSession = useRef<Session | null>(null);
  const [loaded,setLoaded] = useState(false);
  const [account,setAccount] = useState<Account>();
  const [keys,setKeys] = useState<Key[]>([]);
  const [orders,setOrders] = useState<OrderSummary[]>([]);
  const [order,setOrder] = useState<Order>();
  const [checkoutOrder,setCheckoutOrder] = useState<string>();
  const checkoutFrame = useRef<HTMLIFrameElement>(null);
  const [usage,setUsage] = useState<Usage>();
  const [receipt,setReceipt] = useState<Record<string,unknown>>();
  const [secret,setSecret] = useState("");
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState(false);

  async function request<T>(path: string, auth?: Session | null, method: Method = "GET", body?: object, key?: string) {
    const headers = new Headers();
    if (auth) {
      headers.set("X-Account-Id",auth.account_id);
      if (method !== "GET") headers.set("X-CSRF-Token",auth.csrf_token);
    }
    if (body) headers.set("Content-Type","application/json");
    if (key) headers.set("Idempotency-Key",key);
    const response = await fetch(path.startsWith("/auth/") ? path : "/gateway/v1" + path,{
      method,headers,cache:"no-store",...(body && { body:JSON.stringify(body) }),
    });
    if (!response.ok) {
      const fault = await response.json().catch(() => null) as { error?: { message?: string } } | null;
      throw new Error(fault?.error?.message ?? "The request failed.");
    }
    return response;
  }

  async function json<T>(path: string, auth?: Session | null, method?: Method, body?: object, key?: string) {
    return await (await request<T>(path,auth,method,body,key)).json() as T;
  }

  async function refresh(auth: Session) {
    const [summary,issued,purchases,page] = await Promise.all([
      json<Account>("/account",auth),json<{ keys: Key[] }>("/keys",auth),
      json<{ orders: OrderSummary[] }>("/orders",auth),json<Usage>("/usage",auth),
    ]);
    if (activeSession.current !== auth) return;
    setAccount(summary); setKeys(issued.keys); setOrders(purchases.orders); setUsage(page);
  }

  useEffect(() => {
    let active = true;
    request("/account/session").then(async response => {
      const value = await response.json() as Session;
      if (active) { activeSession.current = value; setSession(value); await refresh(value); }
    }).catch(() => {}).finally(() => { if (active) setLoaded(true); });
    return () => { active = false; activeSession.current = null; };
  },[]);

  useEffect(() => {
    if (!session || !order || !["pending","created"].includes(order.state) &&
      !order.refunds?.some(refund => ["requested","pending"].includes(refund.state))) return;
    const id = order.order_id;
    let active = true;
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const next = await json<Order>("/orders/" + id,session);
        if (active && activeSession.current === session) {
          setOrder(next);
          if (next.state !== order.state || JSON.stringify(next.refunds) !== JSON.stringify(order.refunds)) await refresh(session);
        }
      } catch { /* The owner can refresh manually. */ }
      finally { polling = false; }
    },5000);
    return () => { active = false; window.clearInterval(timer); };
  },[session,order]);

  useEffect(() => {
    if (!session || !checkoutOrder) return;
    const auth = session;
    const id = checkoutOrder;
    function returned(event: MessageEvent) {
      if (activeSession.current !== auth || event.origin !== "null" || event.source !== checkoutFrame.current?.contentWindow ||
          event.data !== "agent-store:checkout-return") return;
      setCheckoutOrder(undefined);
      act(async () => {
        setOrder(await json<Order>("/orders/" + id,auth));
        await refresh(auth);
      });
    }
    window.addEventListener("message",returned);
    return () => window.removeEventListener("message",returned);
  },[session,checkoutOrder]);

  function act(work: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    void work().catch(failure => setError(failure instanceof Error ? failure.message : "The request failed.")).finally(() => setBusy(false));
  }

  async function idempotent<T>(auth: Session, operation: string, path: string, body: object) {
    const slot = "agent-store:" + auth.account_id + ":" + operation;
    let id = sessionStorage.getItem(slot);
    if (!id) { id = crypto.randomUUID(); sessionStorage.setItem(slot,id); }
    const result = await json<T>(path,auth,"POST",body,id);
    sessionStorage.removeItem(slot);
    return result;
  }

  if (!loaded) return <p role="status">Loading owner session…</p>;
  if (!session) return <section className="panel">
    <h2>Sign in</h2><p>Use your organisation’s owner identity to manage API keys and prepaid credit.</p>
    <a href="/auth/login" className="button primary">Sign in</a>
  </section>;
  const current = session;
  const loadOrder = async (id: string) => setOrder(await json<Order>("/orders/" + id,current));
  const download = () => act(async () => {
    const url = URL.createObjectURL(await (await request("/usage?format=csv",current)).blob());
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = "usage.csv"; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  });
  return <>
    <div className="actions">
      {current.account_ids.length > 1 && <label>Account<select value={current.account_id} disabled={busy} onChange={event => {
        const next = { ...current,account_id:event.target.value };
        activeSession.current = next;
        act(async () => { setSession(next); setAccount(undefined); setOrder(undefined); setCheckoutOrder(undefined); setReceipt(undefined); setSecret(""); setKeys([]); setOrders([]); setUsage(undefined); await refresh(next); });
      }}>{current.account_ids.map(id => <option key={id} value={id}>{id}</option>)}</select></label>}
      <button type="button" disabled={busy} onClick={() => act(async () => refresh(current))}>Refresh dashboard</button>
      <button type="button" disabled={busy} onClick={() => act(async () => {
        await request("/auth/logout",current,"POST"); window.location.assign("/owner");
      })}>Sign out</button>
      <a href="/auth/login">Reauthenticate</a>
    </div>
    {error && <p className="error spaced" role="alert">{error}</p>}
    {notice && <p className="notice spaced" role="status">{notice}</p>}
    {account && <section className="panel">
      <h2>Credit and spending</h2>
      <dl className="stats">
        <div><dt>Available credit</dt><dd>{money(account.available_paise)}</dd></div>
        <div><dt>Reserved</dt><dd>{money(account.reserved_paise)}</dd></div>
        <div><dt>Refund pending</dt><dd>{money(account.refund_pending_paise)}</dd></div>
        <div><dt>Daily budget remaining (IST)</dt><dd>{money(account.account_remaining_today_paise)}</dd></div>
      </dl>
      {account.status !== "active" && <p className="error">Account status: {account.status}</p>}
      <form className="actions spaced" key={account.daily_cap_paise} onSubmit={event => {
        event.preventDefault(); const cap = Number(new FormData(event.currentTarget).get("cap"));
        act(async () => { await json("/account/spend-policy",current,"PATCH",{ daily_cap_paise:cap }); await refresh(current); });
      }}>
        <label>Account daily cap (paise)<input type="number" name="cap" min="0" max="10000" required defaultValue={account.daily_cap_paise} /></label>
        <button disabled={busy}>Save cap</button>
      </form>
    </section>}
    <div className="grid">
      <section className="panel">
        <h2>UPI purchases</h2><p>₹118.00 total includes ₹100.00 credit and ₹18.00 GST.</p>
        <button className="primary" disabled={busy || account?.status !== "active"} onClick={() => act(async () => {
          setOrder(await idempotent<Order>(current,"pack","/orders",{ pack:"usage_100_v1" })); await refresh(current);
        })}>Create UPI order</button>
        {orders.length > 0 && <label className="spaced">Purchase history
          <select value={order?.order_id ?? ""} disabled={busy} onChange={event => {
            const id = event.target.value; if (id) act(() => loadOrder(id)); else setOrder(undefined);
          }}>
            <option value="">Select an order</option>
            {orders.map(item => <option key={item.id} value={item.id}>{item.state} · {item.id}</option>)}
          </select>
        </label>}
        {order && <div className="flow">
          <p>Order status: <strong>{order.state}</strong></p>
          {order.billing_document_id && <p>Billing reference <code>{order.billing_document_id}</code></p>}
          <div className="actions">
            {order.checkout_reference && order.checkout_public_key && <button disabled={busy}
              onClick={() => setCheckoutOrder(order.order_id)}>Pay {money(order.gross_paise)} by UPI</button>}
            <button disabled={busy} onClick={() => act(() => loadOrder(order.order_id))}>Check order status</button>
          </div>
          {checkoutOrder === order.order_id && order.checkout_reference && order.checkout_public_key &&
            <div className="checkout">
              <iframe ref={checkoutFrame} title="Razorpay UPI checkout" sandbox="allow-scripts allow-forms allow-popups"
                referrerPolicy="no-referrer" src={"/checkout#" + new URLSearchParams({
                  key:order.checkout_public_key,order:order.checkout_reference,
                })} />
              <button type="button" onClick={() => setCheckoutOrder(undefined)}>Close checkout</button>
            </div>}
          {order.state === "funded" && <form className="actions" onSubmit={event => {
            event.preventDefault(); const net = Number(new FormData(event.currentTarget).get("net"));
            act(async () => {
              const refund = await idempotent<{ case_id: string }>(current,"refund:" + order.order_id + ":" + net,
                "/orders/" + order.order_id + "/refund-requests",{ net_paise:net,reason:"unused_credit" });
              setNotice("Refund case " + refund.case_id + " requested for the original payment source.");
              await loadOrder(order.order_id); await refresh(current);
            });
          }}>
            <label>Unused credit to refund (paise)<input name="net" type="number" required min="1" max="10000" /></label>
            <button disabled={busy}>Request source refund</button>
          </form>}
          {order.refunds?.map(refund => <p key={refund.id}>Refund {refund.id} · {refund.state} · {money(refund.gross_paise)}</p>)}
        </div>}
      </section>
      <section className="panel">
        <h2>API keys</h2>
        {secret && <div className="notice"><strong>Copy this key now</strong><br /><code>{secret}</code>
          <div className="actions"><button onClick={() => act(async () => { await navigator.clipboard.writeText(secret); setNotice("Key copied."); })}>Copy</button>
            <button onClick={() => setSecret("")}>Dismiss</button></div></div>}
        <details className="spaced"><summary>Issue a key</summary>
          <KeyForm busy={busy} submit={body => act(async () => {
            const created = await json<{ secret: string }>("/keys",current,"POST",body);
            setSecret(created.secret); await refresh(current);
          })} />
        </details>
        {keys.map(key => <details key={key.id} className="spaced">
          <summary><code>{key.public_prefix}</code> · {key.revoked_at ? "Revoked" : key.paused ? "Paused" : "Issued"}</summary>
          {key.expires_at && <p>Expires {new Date(key.expires_at).toLocaleString("en-IN")}</p>}
          {!key.revoked_at && <>
            <KeyForm item={key} busy={busy} submit={body => act(async () => { await json("/keys/" + key.id,current,"PATCH",body); await refresh(current); })} />
            <button className="spaced" disabled={busy} onClick={() => {
              if (window.confirm("Revoke this API key? Open authorisations will be released.")) act(async () => {
                await request("/keys/" + key.id,current,"DELETE"); await refresh(current);
              });
            }}>Revoke key</button>
          </>}
        </details>)}
      </section>
    </div>
    <section className="panel">
      <h2>Usage and receipts</h2>
      <div className="actions">
        <button disabled={busy} onClick={download}>Download latest CSV page</button>
        {usage?.next_cursor && <button disabled={busy} onClick={() => act(async () => {
          const page = await json<Usage>("/usage?cursor=" + usage.next_cursor,current);
          setUsage({ receipts:[...usage.receipts,...page.receipts],next_cursor:page.next_cursor });
        })}>Load older receipts</button>}
      </div>
      {usage?.receipts.length ? <div className="table spaced"><table>
        <thead><tr><th>Run</th><th>Status</th><th>Held</th><th>Charged</th><th>Released</th></tr></thead>
        <tbody>{usage.receipts.map(row => <tr key={row.run_id}>
          <td><button disabled={busy} onClick={() => act(async () => setReceipt(await json("/runs/" + row.run_id,current)))}>{row.run_id}</button></td>
          <td>{row.state}</td><td>{money(row.hold_paise)}</td><td>{money(row.charged_paise)}</td><td>{money(row.released_paise)}</td>
        </tr>)}</tbody>
      </table></div> : <p className="spaced">No receipts yet.</p>}
      {receipt && <div className="flow"><h3>Run receipt</h3><pre>{JSON.stringify(receipt,null,2)}</pre>
        <div className="actions">
          <button onClick={() => setReceipt(undefined)}>Close receipt</button>
          {typeof receipt.run_id === "string" && Number(receipt.charged_paise) > 0 && <button disabled={busy}
            onClick={() => act(async () => {
              const dispute = await json<{ case_id: string }>("/runs/" + receipt.run_id + "/disputes",current,"POST");
              setNotice("Charge dispute " + dispute.case_id + " submitted.");
            })}>Dispute charge</button>}
          {receipt.state === "succeeded" && receipt.result && typeof receipt.run_id === "string" ? <button disabled={busy} onClick={() => {
            if (window.confirm("Delete the extracted invoice result? The billing receipt will remain available.")) act(async () => {
              await request("/runs/" + receipt.run_id,current,"DELETE");
              setReceipt(await json("/runs/" + receipt.run_id,current));
            });
          }}>Delete result</button> : null}
        </div></div>}
    </section>
  </>;
}
