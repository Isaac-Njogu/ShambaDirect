import { requireRole } from "./guard.js";
import { functions } from "./firebase-config.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import { doc, getDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const { user, db } = await requireRole("buyer");

const $ = (id) => document.getElementById(id);
const money = (n) => "KES " + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const msg = (text, type = "error") => { const b = $("form-message"); b.textContent = text; b.className = "message " + type; b.hidden = false; };
const btn = $("pay-btn");
let stopWatching = null, waitTimer = null;

// ----- Order summary (display only; the server re-prices the cart) -----
const cartSnap = await getDoc(doc(db, "carts", user.uid));
const items = (cartSnap.exists() && cartSnap.data().items) || {};
const lines = [];
for (const [id, qty] of Object.entries(items)) {
  const p = await getDoc(doc(db, "products", id));
  if (p.exists()) lines.push({ ...p.data(), qty });
}
if (!lines.length) {
  $("summary").innerHTML = '<li>Your cart is empty.</li>';
  $("pay-form").hidden = true;
} else {
  const total = lines.reduce((s, l) => s + l.price * l.qty, 0);
  $("summary").innerHTML = lines.map((l) => `<li><span>${l.qty} × ${esc(l.name)}</span><span>${money(l.price * l.qty)}</span></li>`).join("")
    + `<li class="total"><span>Total</span><span>${money(total)}</span></li>`;
}

function setBusy(on, label) { btn.disabled = on; btn.innerHTML = on ? '<span class="spinner"></span>' + label : "Send payment prompt"; }

function watch(paymentId) {
  waitTimer = setTimeout(() => {
    msg("Still waiting. If you paid, your order will appear in Your orders shortly. If not, try again.", "error");
    setBusy(false);
  }, 120000);

  stopWatching = onSnapshot(doc(db, "payments", paymentId), (snap) => {
    const p = snap.data(); if (!p || p.status === "pending") return;
    clearTimeout(waitTimer); stopWatching();
    if (p.status === "success") {
      msg("Payment received! Order sent to the seller. Awaiting delivery.", "success");
      $("pay-form").hidden = true; $("back").hidden = true;
      setTimeout(() => location.replace("buyer.html#orders"), 1800);
    } else if (p.status === "needs_review") {
      msg("We received your payment but couldn't finish the order (stock changed). Contact support with code " + (p.receipt || "") + ".");
      setBusy(false);
    } else {
      msg(p.resultDesc || "Payment was cancelled or failed. You can try again.");
      setBusy(false);
    }
  });
}

$("pay-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("form-message").hidden = true;
  const phone = $("phone").value.trim();
  if (!phone) return msg("Enter your M-Pesa phone number.");
  setBusy(true, "Sending prompt…");
  try {
    const { data } = await httpsCallable(functions, "startPayment")({ phone });
    setBusy(true, "Check your phone and enter your PIN…");
    watch(data.paymentId);
  } catch (err) {
    console.error(err);
    msg(err.message || "Could not start the payment.");
    setBusy(false);
  }
});