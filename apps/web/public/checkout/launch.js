const parameters = new URLSearchParams(location.hash.slice(1));
const key = parameters.get("key");
const orderId = parameters.get("order");
const button = document.getElementById("pay");
const status = document.getElementById("status");

function returnToStatus() {
  parent.postMessage("agent-store:checkout-return",new URL(location.href).origin);
}

button.addEventListener("click",() => {
  if (parent === window || !/^rzp_(test|live)_[a-zA-Z0-9_]+$/.test(key ?? "") ||
      !/^order_[a-zA-Z0-9_]{1,74}$/.test(orderId ?? "") || typeof window.Razorpay !== "function") {
    status.textContent = "UPI checkout is unavailable.";
    return;
  }
  try {
    new window.Razorpay({
      key,order_id:orderId,amount:11800,currency:"INR",
      name:"Agent Store",description:"GST invoice extraction credit",handler:returnToStatus,
      modal:{ ondismiss:returnToStatus },config:{ display:{
        blocks:{ upi:{ name:"Pay by UPI",instruments:[{ method:"upi" }] } },
        sequence:["block.upi"],preferences:{ show_default_blocks:false },
      } },
    }).open();
  } catch {
    status.textContent = "UPI checkout could not be opened.";
  }
});
