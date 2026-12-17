const checkout = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>UPI checkout</title>
<script defer src="https://checkout.razorpay.com/v1/checkout.js"></script>
<script defer src="/checkout/launch.js"></script></head>
<body><button type="button" id="pay">Open secure UPI checkout</button>
<p id="status" role="status"></p></body></html>`;

export function GET() {
  return new Response(checkout,{
    headers: {
      "Content-Type":"text/html; charset=utf-8",
      "Cache-Control":"no-store",
      "Referrer-Policy":"no-referrer",
      "Content-Security-Policy":"sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'; base-uri 'none'; script-src 'self' https://checkout.razorpay.com",
      "X-Content-Type-Options":"nosniff",
    },
  });
}
