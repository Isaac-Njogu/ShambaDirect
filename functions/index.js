const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret, defineString } = require("firebase-functions/params");
const admin = require("firebase-admin");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

admin.initializeApp();
const db = getFirestore("shambadirect"); // your named database

const CONSUMER_KEY = defineSecret("MPESA_CONSUMER_KEY");
const CONSUMER_SECRET = defineSecret("MPESA_CONSUMER_SECRET");
const PASSKEY = defineSecret("MPESA_PASSKEY");
const CALLBACK_TOKEN = defineSecret("MPESA_CALLBACK_TOKEN");
const SHORTCODE = defineString("MPESA_SHORTCODE");
const MPESA_ENV = defineString("MPESA_ENV", { default: "sandbox" }); // sandbox | production
const MPESA_TYPE = defineString("MPESA_TYPE", { default: "paybill" }); // paybill | till

const SECRETS = [CONSUMER_KEY, CONSUMER_SECRET, PASSKEY, CALLBACK_TOKEN];
const baseUrl = () => (MPESA_ENV.value() === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke");

function normalizePhone(input) {
  const d = String(input || "").replace(/\D/g, "");
  if (/^0[17]\d{8}$/.test(d)) return "254" + d.slice(1);
  if (/^254[17]\d{8}$/.test(d)) return d;
  if (/^[17]\d{8}$/.test(d)) return "254" + d;
  return null;
}

async function getToken() {
  const auth = Buffer.from(CONSUMER_KEY.value() + ":" + CONSUMER_SECRET.value()).toString("base64");
  const r = await fetch(baseUrl() + "/oauth/v1/generate?grant_type=client_credentials", { headers: { Authorization: "Basic " + auth } });
  if (!r.ok) throw new Error("M-Pesa auth failed (" + r.status + ")");
  return (await r.json()).access_token;
}

// 1) Buyer taps "Send payment prompt": we price the cart on the SERVER and send the STK push.
exports.startPayment = onCall({ secrets: SECRETS }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Please log in.");
  const uid = req.auth.uid;
  const phone = normalizePhone(req.data && req.data.phone);
  if (!phone) throw new HttpsError("invalid-argument", "Enter a valid Safaricom number, e.g. 0712345678.");

  const cartSnap = await db.doc("carts/" + uid).get();
  const items = (cartSnap.exists && cartSnap.data().items) || {};
  const ids = Object.keys(items);
  if (!ids.length) throw new HttpsError("failed-precondition", "Your cart is empty.");

  const lines = [];
  const stale = [];
  let total = 0;
  for (const id of ids) {
    const s = await db.doc("products/" + id).get();
    if (!s.exists) { stale.push(id); continue; } // product was deleted: skip it
    const qty = Number(items[id]);
    const p = s.data();
    if (!(qty > 0) || p.stock < qty) throw new HttpsError("failed-precondition", `Only ${p.stock} of "${p.name}" left.`);
    lines.push({ productId: id, name: p.name, price: p.price, qty, sellerId: p.sellerId, sellerEmail: p.sellerEmail || "" });
    total += p.price * qty;
  }
  if (stale.length) { // remove deleted products from the cart
    const clean = { ...items };
    stale.forEach((id) => delete clean[id]);
    await db.doc("carts/" + uid).set({ items: clean, updatedAt: FieldValue.serverTimestamp() });
  }
  if (!lines.length) throw new HttpsError("failed-precondition", "Your cart is empty.");
  const amount = Math.ceil(total); // M-Pesa takes whole shillings
  if (amount < 1) throw new HttpsError("failed-precondition", "Nothing to pay.");

  const ts = new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace(/\D/g, "").slice(0, 14); // EAT yyyyMMddHHmmss
  const shortcode = SHORTCODE.value();
  const password = Buffer.from(shortcode + PASSKEY.value() + ts).toString("base64");
  const project = process.env.GCLOUD_PROJECT;
  const callbackUrl = `https://us-central1-${project}.cloudfunctions.net/mpesaCallback?token=${encodeURIComponent(CALLBACK_TOKEN.value())}`;

  const token = await getToken();
  const r = await fetch(baseUrl() + "/mpesa/stkpush/v1/processrequest", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({
      BusinessShortCode: shortcode, Password: password, Timestamp: ts,
      TransactionType: MPESA_TYPE.value() === "till" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
      Amount: amount, PartyA: phone, PartyB: shortcode, PhoneNumber: phone,
      CallBackURL: callbackUrl, AccountReference: "ShambaDirect", TransactionDesc: "Order payment"
    })
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || out.ResponseCode !== "0") {
    console.error("STK push failed", out);
    throw new HttpsError("internal", out.errorMessage || out.ResponseDescription || "Could not send the M-Pesa prompt. Try again.");
  }

  await db.doc("payments/" + out.CheckoutRequestID).set({
    buyerId: uid, buyerEmail: req.auth.token.email || "", phone, amount, lines,
    status: "pending", createdAt: FieldValue.serverTimestamp()
  });
  return { paymentId: out.CheckoutRequestID };
});

// 2) Safaricom calls this when the buyer pays (or cancels). Only HERE are orders created.
exports.mpesaCallback = onRequest({ secrets: [CALLBACK_TOKEN] }, async (req, res) => {
  if (req.query.token !== CALLBACK_TOKEN.value()) return res.status(403).send("forbidden");
  const ack = () => res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  try {
    const cb = req.body && req.body.Body && req.body.Body.stkCallback;
    if (!cb) return ack();
    const pref = db.doc("payments/" + cb.CheckoutRequestID);

    await db.runTransaction(async (tx) => {
      const pSnap = await tx.get(pref);
      if (!pSnap.exists || pSnap.data().status !== "pending") return; // unknown or already handled
      const pay = pSnap.data();

      if (cb.ResultCode !== 0) {
        return tx.update(pref, { status: "failed", resultDesc: cb.ResultDesc || "Payment not completed" });
      }
      const meta = {};
      ((cb.CallbackMetadata && cb.CallbackMetadata.Item) || []).forEach((i) => (meta[i.Name] = i.Value));
      const receipt = String(meta.MpesaReceiptNumber || "");

      // Re-read stock inside the transaction (all reads before writes)
      const pRefs = pay.lines.map((l) => db.doc("products/" + l.productId));
      const pSnaps = await Promise.all(pRefs.map((r) => tx.get(r)));
      const enough = pSnaps.every((s, i) => s.exists && s.data().stock >= pay.lines[i].qty);
      if (Number(meta.Amount) < pay.amount || !enough) {
        // Money was taken but we can't fulfil: flag it so you can refund manually.
        return tx.update(pref, { status: "needs_review", receipt, resultDesc: "Paid, but amount/stock check failed. Refund or fix manually." });
      }

      pSnaps.forEach((s, i) => tx.update(pRefs[i], { stock: s.data().stock - pay.lines[i].qty }));

      const bySeller = {};
      pay.lines.forEach((l) => (bySeller[l.sellerId] ||= []).push(l));
      const orderIds = [];
      for (const [sellerId, ls] of Object.entries(bySeller)) {
        const oref = db.collection("orders").doc();
        orderIds.push(oref.id);
        tx.set(oref, {
          sellerId, sellerEmail: ls[0].sellerEmail,
          buyerId: pay.buyerId, buyerEmail: pay.buyerEmail,
          items: ls.map((l) => ({ productId: l.productId, name: l.name, price: l.price, qty: l.qty })),
          total: ls.reduce((s, l) => s + l.price * l.qty, 0),
          status: "awaiting_delivery", paid: true, payMethod: "mpesa", payRef: receipt, phone: pay.phone,
          paymentId: cb.CheckoutRequestID, createdAt: FieldValue.serverTimestamp(), paidAt: FieldValue.serverTimestamp()
        });
      }
      tx.set(db.doc("carts/" + pay.buyerId), { items: {}, updatedAt: FieldValue.serverTimestamp() });
      tx.update(pref, { status: "success", receipt, orderIds });
    });
  } catch (err) {
    console.error("mpesaCallback error", err);
  }
  ack();
});