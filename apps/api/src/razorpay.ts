export type ProviderEntity = Record<string, unknown>;

export interface Razorpay {
  readonly merchant: string;
  readonly environment: "test" | "live";
  readonly keyId: string;
  readonly webhookSecrets: readonly string[];
  createOrder(receipt: string, binding: string): Promise<ProviderEntity>;
  findOrders(receipt: string): Promise<ProviderEntity[]>;
  order(id: string): Promise<ProviderEntity>;
  payment(id: string): Promise<ProviderEntity>;
  payments(order: string): Promise<ProviderEntity[]>;
  dispute(id: string): Promise<ProviderEntity>;
  refund(payment: string, operation: string, amount: number): Promise<ProviderEntity>;
  refundStatus(payment: string, refund: string): Promise<ProviderEntity>;
  refunds(payment: string): Promise<ProviderEntity[]>;
  findRefund(payment: string, operation: string): Promise<ProviderEntity | undefined>;
}

const alreadyRefunded = "The payment has been fully refunded already";
const rejectedRefunds = new Set([
  "The refund amount provided is greater than amount captured",
  "The amount must be at least INR 1.00",
  alreadyRefunded,
  "The payment status should be captured for action to be taken",
  "Your account does not have enough balance to carry out the refund operation",
  "Refund is currently not supported for this payment method",
  "Partial refund is currently not supported for this payment method",
  "Refunds cannot be created on your account",
]);

export class RazorpayError extends Error {
  readonly status: number;
  readonly refundRejected: boolean;
  readonly paymentAlreadyRefunded: boolean;

  constructor(status: number, refundRejected: boolean, paymentAlreadyRefunded = false) {
    super("Razorpay request failed: " + status);
    this.status = status;
    this.refundRejected = refundRejected;
    this.paymentAlreadyRefunded = paymentAlreadyRefunded;
  }
}

export function providerId(value: unknown, prefix: string): value is string {
  return typeof value === "string" && value.startsWith(prefix) && /^[a-zA-Z0-9_]{5,80}$/.test(value);
}

export function razorpayClient(config: Pick<Razorpay, "merchant" | "environment" | "keyId" | "webhookSecrets">,
  secret: string, transport: typeof fetch = fetch): Razorpay {
  if (!config.keyId.startsWith("rzp_" + config.environment + "_") || !config.webhookSecrets.length) {
    throw new Error("Invalid Razorpay environment or webhook configuration");
  }
  const authorization = "Basic " + Buffer.from(config.keyId + ":" + secret).toString("base64");
  async function request(path: string, body?: object, operation?: string): Promise<ProviderEntity> {
    const headers: Record<string, string> = { Authorization: authorization };
    if (body) headers["Content-Type"] = "application/json";
    if (operation) headers["X-Refund-Idempotency"] = operation;
    const response = await transport("https://api.razorpay.com/v1" + path, {
      method: body ? "POST" : "GET", headers, ...(body && { body: JSON.stringify(body) }),
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      let rejection = "";
      if (operation && response.status === 400) {
        const fault = await response.json().catch(() => null) as { error?: { code?: string; description?: string } } | null;
        const detail = fault?.error?.description;
        const description = typeof detail === "string" ? detail.trim().replace(/\.$/,"") : "";
        if (fault?.error?.code === "BAD_REQUEST_ERROR" && rejectedRefunds.has(description)) rejection = description;
      }
      throw new RazorpayError(response.status,Boolean(rejection),rejection === alreadyRefunded);
    }
    return await response.json() as ProviderEntity;
  }
  async function collection(path: string): Promise<ProviderEntity[]> {
    const items = (await request(path)).items;
    if (!Array.isArray(items)) throw new Error("Invalid Razorpay collection");
    return items as ProviderEntity[];
  }
  async function* refundPages(payment: string) {
    for (let skip = 0; skip < 200; skip += 100) {
      const items = await collection("/payments/" + encodeURIComponent(payment) + "/refunds?count=100&skip=" + skip);
      yield items;
      if (items.length < 100) return;
    }
    throw new Error("Razorpay refund history exceeds the pilot pack limit");
  }
  return {
    ...config,
    createOrder: (receipt, binding) => request("/orders", {
      receipt, amount: 11800, currency: "INR", partial_payment: false, notes: { agent_store: binding },
    }),
    findOrders: receipt => collection("/orders?count=100&receipt=" + encodeURIComponent(receipt)),
    order: id => request("/orders/" + encodeURIComponent(id)),
    payment: id => request("/payments/" + encodeURIComponent(id)),
    payments: order => collection("/orders/" + encodeURIComponent(order) + "/payments?count=100"),
    dispute: id => request("/disputes/" + encodeURIComponent(id)),
    refund: (payment, operation, amount) => request("/payments/" + encodeURIComponent(payment) + "/refund",
      { amount, speed: "normal", receipt: operation }, operation),
    refundStatus: (payment, refund) => request("/payments/" + encodeURIComponent(payment)
      + "/refunds/" + encodeURIComponent(refund)),
    async refunds(payment) {
      const refunds: ProviderEntity[] = [];
      for await (const page of refundPages(payment)) refunds.push(...page);
      return refunds;
    },
    async findRefund(payment,operation) {
      for await (const page of refundPages(payment)) {
        const match = page.find(item => item.receipt === operation);
        if (match) return match;
      }
      return undefined;
    },
  };
}
