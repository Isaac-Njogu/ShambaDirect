import { requireRole, fillAccount } from "./guard.js";
import {
  collection, doc, addDoc, setDoc, onSnapshot, query, where, orderBy, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const { user, role, db } = await requireRole("buyer");
fillAccount(user, role);

const $ = (id) => document.getElementById(id);
$("year").textContent = new Date().getFullYear();
const money = (n) => "KES " + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const when = (ts) => ts && ts.toDate ? ts.toDate().toLocaleString() : "just now";
function toast(text) {
  const t = $("toast"); t.textContent = text; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3500);
}
const failIn = (name) => (err) => { console.error(name, err); toast(name + ": " + (err.message || "error")); };
const fail = (err) => { console.error(err); toast(err.message || "Something went wrong."); };

let products = [], cart = {}, orders = [], chats = [];

// ---------- Products (live from Firestore; photos are Storage links) ----------
function card(p) {
  const left = p.stock > 0 ? (p.stock <= 5 ? "Only " + p.stock + " left" : p.stock + " in stock") : "Out of stock";
  return `<article class="product" data-id="${p.id}">
    ${p.image ? `<img class="pimg" src="${esc(p.image)}" alt="" loading="lazy">` : `<div class="pimg">${esc((p.name || "?").charAt(0))}</div>`}
    <div class="body">
      <h3>${esc(p.name)}</h3>
      <p class="desc">${esc(p.desc)}</p>
      <span class="price">${money(p.price)}</span>
      <small class="${p.stock <= 5 ? "low" : ""}">${left}</small>
      <div class="acts">
        <button class="add" data-act="add" type="button" ${p.stock < 1 ? "disabled" : ""}>Add to cart</button>
        <button class="chatb" data-act="chat" type="button">Chat</button>
      </div>
    </div></article>`;
}

function renderProducts() {
  const q = $("q").value.trim().toLowerCase(), sort = $("sort").value;
  let list = products.filter((p) => !q || (p.name + " " + p.desc).toLowerCase().includes(q));
  list.sort((a, b) => sort === "low" ? a.price - b.price : sort === "high" ? b.price - a.price
    : (b.createdAt?.seconds || 9e9) - (a.createdAt?.seconds || 9e9));
  $("products").innerHTML = list.length ? list.map(card).join("") : '<p class="empty">No products found.</p>';
}
$("q").addEventListener("input", renderProducts);
$("sort").addEventListener("change", renderProducts);

$("products").addEventListener("click", (e) => {
  const act = e.target.dataset.act; if (!act) return;
  const p = products.find((x) => x.id === e.target.closest(".product").dataset.id); if (!p) return;
  if (act === "add") changeQty(p.id, 1);
  else startChat(p.sellerId, p.sellerEmail);
});

onSnapshot(collection(db, "products"), (snap) => {
  products = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  renderProducts(); renderCart();
}, failIn("products"));

// ---------- Cart (saved in Firestore: carts/{buyerId}) ----------
async function saveCart() {
  renderCart();
  try { await setDoc(doc(db, "carts", user.uid), { items: cart, updatedAt: serverTimestamp() }); }
  catch (err) { fail(err); }
}

function changeQty(id, delta) {
  const p = products.find((x) => x.id === id); if (!p) return;
  const next = Math.min(p.stock, (cart[id] || 0) + delta);
  if (next <= 0) delete cart[id]; else cart[id] = next;
  if (delta > 0 && next === p.stock && (cart[id] || 0) === p.stock) toast("That's all the stock available.");
  saveCart();
}

function cartLines() {
  return Object.entries(cart).map(([id, q]) => ({ p: products.find((x) => x.id === id), q })).filter((l) => l.p);
}

function renderCart() {
  const lines = cartLines();
  $("cart-badge").textContent = lines.reduce((s, l) => s + l.q, 0);
  $("checkout").hidden = !lines.length;
  if (!lines.length) { $("cart-box").innerHTML = '<p class="empty">Your cart is empty.</p>'; return; }
  const total = lines.reduce((s, l) => s + l.p.price * l.q, 0);
  $("cart-box").innerHTML = lines.map((l) => `
    <div class="item" data-id="${l.p.id}">
      ${l.p.image ? `<img src="${esc(l.p.image)}" alt="">` : `<div class="ph">${esc(l.p.name.charAt(0))}</div>`}
      <div class="info"><b>${esc(l.p.name)}</b><br><small>${money(l.p.price)}</small></div>
      <div class="qty"><button data-act="dec" aria-label="Less">−</button><span>${l.q}</span><button data-act="inc" aria-label="More">+</button></div>
    </div>`).join("") + `<div class="total"><span>Total</span><span>${money(total)}</span></div>`;
}

$("cart-box").addEventListener("click", (e) => {
  const act = e.target.dataset.act; if (!act) return;
  changeQty(e.target.closest(".item").dataset.id, act === "inc" ? 1 : -1);
});

onSnapshot(doc(db, "carts", user.uid), (snap) => {
  cart = snap.exists() ? (snap.data().items || {}) : {};
  renderCart();
}, failIn("carts"));

// ---------- Checkout: orders are created ONLY after M-Pesa payment (see pay.html / Cloud Functions) ----------
$("pay-now").addEventListener("click", () => {
  const lines = cartLines();
  if (!lines.length) return toast("Your cart is empty.");
  for (const l of lines) if (l.q > l.p.stock) return toast(`Only ${l.p.stock} of "${l.p.name}" left.`);
  location.href = "pay.html";
});

// ---------- Orders ----------
function renderOrders() {
  const box = $("order-list");
  if (!orders.length) { box.innerHTML = '<p class="empty">You haven\'t placed an order yet.</p>'; return; }
  box.innerHTML = orders.map((o) => `
    <div class="order" data-id="${o.id}">
      <div class="top"><b>#${esc(o.id.slice(0, 8).toUpperCase())}</b>
        <span><span class="tag ${o.status === "awaiting_delivery" ? "warn" : o.status === "declined" ? "bad" : ""}">${esc(String(o.status).replace("_", " "))}</span>
        <span class="tag ${o.paid ? "" : "warn"}">${o.paid ? "Paid" : "Unpaid"}</span></span></div>
      <small class="empty">${esc(when(o.createdAt))} · ${"M-Pesa" + (o.payRef ? " · " + esc(o.payRef) : "")}</small>
      <div>${o.items.map((i) => `${i.qty} × ${esc(i.name)}`).join(", ")} — <b>${money(o.total)}</b></div>
      <button class="btn ghost sm" data-act="chat" type="button" style="margin-top:.4rem">Chat with seller</button>
    </div>`).join("");
}
$("order-list").addEventListener("click", (e) => {
  if (e.target.dataset.act !== "chat") return;
  const o = orders.find((x) => x.id === e.target.closest(".order").dataset.id);
  if (o) startChat(o.sellerId, o.sellerEmail);
});
onSnapshot(query(collection(db, "orders"), where("buyerId", "==", user.uid)), (snap) => {
  orders = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds || 9e9) - (a.createdAt?.seconds || 9e9));
  renderOrders();
}, failIn("orders"));

// ---------- Chat: chats/{buyerId_sellerId}/messages ----------
let activeChat = null, stopMsgs = null;

function renderThreads() {
  const box = $("threads");
  if (!chats.length) { box.innerHTML = '<p class="empty">No chats yet. Tap Chat on a product.</p>'; return; }
  box.innerHTML = chats.map((c) => `<button class="thread ${c.id === activeChat ? "on" : ""}" data-id="${c.id}" type="button">
    <b>${esc(c.sellerEmail || "Seller")}</b><small>${esc(c.lastMessage || "")}</small></button>`).join("");
}
$("threads").addEventListener("click", (e) => { const b = e.target.closest(".thread"); if (b) openChat(b.dataset.id); });

async function startChat(sellerId, sellerEmail) {
  if (!sellerId) return toast("This product has no seller linked.");
  const id = user.uid + "_" + sellerId;
  try {
    await setDoc(doc(db, "chats", id), {
      buyerId: user.uid, sellerId, buyerEmail: user.email, sellerEmail: sellerEmail || "", updatedAt: serverTimestamp()
    }, { merge: true });
    openChat(id, true);
  } catch (err) { fail(err); }
}

function openChat(id, scroll) {
  activeChat = id; renderThreads();
  if (stopMsgs) stopMsgs();
  $("msg-form").hidden = false;
  stopMsgs = onSnapshot(query(collection(db, "chats", id, "messages"), orderBy("createdAt")), (snap) => {
    const box = $("msgs");
    box.innerHTML = snap.empty ? '<p class="empty">No messages yet. Say hello.</p>' :
      snap.docs.map((d) => { const m = d.data(); return `<div class="m ${m.from === user.uid ? "me" : ""}">${esc(m.text)}</div>`; }).join("");
    box.scrollTop = box.scrollHeight;
  }, failIn("chat messages"));
  if (scroll) $("chats").scrollIntoView({ behavior: "smooth" });
}

$("msg-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("msg-input").value.trim(); if (!text || !activeChat) return;
  $("msg-input").value = "";
  try {
    await addDoc(collection(db, "chats", activeChat, "messages"), { from: user.uid, text, createdAt: serverTimestamp() });
    await setDoc(doc(db, "chats", activeChat), { lastMessage: text, updatedAt: serverTimestamp() }, { merge: true });
  } catch (err) { fail(err); }
});

onSnapshot(query(collection(db, "chats"), where("buyerId", "==", user.uid)), (snap) => {
  chats = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.updatedAt?.seconds || 0) - (a.updatedAt?.seconds || 0));
  renderThreads();
}, failIn("chats"));