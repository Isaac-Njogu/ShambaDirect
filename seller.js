import { requireRole, fillAccount } from "./guard.js";
import { storage } from "./firebase-config.js";
import { ref, uploadBytes, getDownloadURL, deleteObject } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
    import {
      collection, addDoc, doc, updateDoc, deleteDoc, onSnapshot, query, where,
      orderBy, runTransaction, serverTimestamp
    } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

    const { user, role, db } = await requireRole("seller");
    fillAccount(user, role);
    document.getElementById("year").textContent = new Date().getFullYear();

    const CURRENCY = "KES ";
    const LOW_STOCK = 5;
    const $ = (id) => document.getElementById(id);
    const money = (n) => CURRENCY + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const when = (ts) => ts && ts.toDate ? ts.toDate().toLocaleString() : "just now";

    function toast(text) {
      const t = $("toast"); t.textContent = text; t.hidden = false;
      clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3500);
    }
    const fail = (err) => { console.error(err); toast(err.message || "Something went wrong."); };

    let products = [], orders = [], chats = [], editingId = null, editingImage = "";

    // ---------- Products (saved in Firestore: collection "products") ----------
    // Photos are shrunk, uploaded to Firebase Storage, and the product keeps the download link.
    function shrinkImage(file) {
      return new Promise((resolve, reject) => {
        const img = new Image(), url = URL.createObjectURL(file);
        img.onload = () => {
          const k = Math.min(1, 900 / Math.max(img.width, img.height));
          const c = document.createElement("canvas");
          c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(url);
          c.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Could not process that image.")), "image/jpeg", 0.8);
        };
        img.onerror = () => reject(new Error("Could not read that image."));
        img.src = url;
      });
    }

    async function uploadImage(file) {
      const blob = await shrinkImage(file);
      const r = ref(storage, `products/${user.uid}/${Date.now()}.jpg`);
      await uploadBytes(r, blob, { contentType: "image/jpeg" });
      return getDownloadURL(r);
    }

    function removeImage(url) {
      if (url && url.startsWith("https://")) deleteObject(ref(storage, url)).catch(() => {});
    }

    function resetForm() {
      editingId = null; editingImage = "";
      $("product-form").reset();
      $("form-title").textContent = "Add a product";
      $("p-cancel").hidden = true;
    }
    $("p-cancel").addEventListener("click", resetForm);

    $("product-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("p-save"); btn.disabled = true;
      try {
        const file = $("p-image").files[0];
        const image = file ? await uploadImage(file) : editingImage;
        if (file && editingImage) removeImage(editingImage);
        const data = {
          name: $("p-name").value.trim(),
          desc: $("p-desc").value.trim(),
          price: Number($("p-price").value),
          stock: Math.max(0, Math.floor(Number($("p-stock").value))),
          image
        };
        if (editingId) await updateDoc(doc(db, "products", editingId), data);
        else await addDoc(collection(db, "products"), { ...data, sellerId: user.uid, sellerEmail: user.email, createdAt: serverTimestamp() });
        toast(editingId ? "Product updated." : "Product added.");
        resetForm();
      } catch (err) { fail(err); }
      btn.disabled = false;
    });

    function renderProducts() {
      $("s-products").textContent = products.length;
      $("s-low").textContent = products.filter((p) => p.stock <= LOW_STOCK).length;
      const box = $("product-list");
      if (!products.length) { box.innerHTML = '<p class="empty">You haven\'t listed anything yet.</p>'; return; }
      box.innerHTML = products.map((p) => `
        <div class="item" data-id="${p.id}">
          ${p.image ? `<img src="${p.image}" alt="">` : `<div class="ph">${esc(p.name.charAt(0))}</div>`}
          <div class="info"><b>${esc(p.name)}</b><small>${money(p.price)}</small>
            <span class="tag ${p.stock === 0 ? "bad" : p.stock <= LOW_STOCK ? "warn" : ""}">${p.stock === 0 ? "Sold out" : p.stock + " in stock"}</span></div>
          <div class="actions">
            <button class="btn ghost sm" data-act="edit">Edit</button>
            <button class="btn danger sm" data-act="del">Delete</button>
          </div>
        </div>`).join("");
    }

    $("product-list").addEventListener("click", async (e) => {
      const act = e.target.dataset.act; if (!act) return;
      const p = products.find((x) => x.id === e.target.closest(".item").dataset.id); if (!p) return;
      if (act === "edit") {
        editingId = p.id; editingImage = p.image || "";
        $("p-name").value = p.name; $("p-desc").value = p.desc || "";
        $("p-price").value = p.price; $("p-stock").value = p.stock;
        $("form-title").textContent = "Edit product"; $("p-cancel").hidden = false;
        $("listings").scrollIntoView({ behavior: "smooth" });
      } else if (confirm(`Delete "${p.name}"? Buyers will no longer see it.`)) {
        deleteDoc(doc(db, "products", p.id)).then(() => { removeImage(p.image); toast("Product deleted."); }).catch(fail);
      }
    });

    onSnapshot(query(collection(db, "products"), where("sellerId", "==", user.uid)), (snap) => {
      products = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.name.localeCompare(b.name));
      renderProducts();
    }, fail);

    // ---------- Orders (collection "orders", created by buyers) ----------
    // Accepting an order reduces the stock of every product in it, all-or-nothing.
    async function acceptOrder(o) {
      await runTransaction(db, async (tx) => {
        const oref = doc(db, "orders", o.id);
        if ((await tx.get(oref)).data().status !== "pending") throw new Error("This order was already handled.");
        const refs = o.items.map((i) => doc(db, "products", i.productId));
        const snaps = await Promise.all(refs.map((r) => tx.get(r)));
        snaps.forEach((s, i) => {
          if (!s.exists()) throw new Error(`"${o.items[i].name}" no longer exists.`);
          if (s.data().stock < o.items[i].qty) throw new Error(`Not enough stock for "${o.items[i].name}" (only ${s.data().stock} left).`);
        });
        snaps.forEach((s, i) => tx.update(refs[i], { stock: s.data().stock - o.items[i].qty }));
        tx.update(oref, { status: "accepted" });
      });
    }

    function receipt(o) {
      const rows = o.items.map((i) => "<tr><td>" + esc(i.name) + "</td><td>" + i.qty + "</td><td>" + money(i.price) + "</td><td>" + money(i.price * i.qty) + "</td></tr>").join("");
      const w = window.open("", "_blank");
      if (!w) return toast("Allow pop-ups to view the receipt.");
      w.document.title = "Receipt " + o.id;
      w.document.body.style.cssText = "font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto";
      w.document.body.innerHTML =
        "<h2>Receipt</h2><p>Order #" + esc(o.id.slice(0, 8).toUpperCase()) + "<br>" + esc(when(o.createdAt)) +
        "<br>Seller: " + esc(user.email) + "<br>Buyer: " + esc(o.buyerEmail) + "</p>" +
        '<table width="100%" cellpadding="6" border="1" style="border-collapse:collapse"><tr><th align="left">Item</th><th>Qty</th><th>Price</th><th>Total</th></tr>' + rows + "</table>" +
        "<h3>Total: " + money(o.total) + "</h3><p>Payment: " + (o.paid ? "PAID" + (o.payRef ? " (ref " + esc(o.payRef) + ")" : "") : "NOT YET PAID") + "</p>";
      setTimeout(() => w.print(), 400);
    }

    function renderOrders() {
      $("s-pending").textContent = orders.filter((o) => o.status === "pending").length;
      $("s-revenue").textContent = money(orders.filter((o) => o.paid).reduce((s, o) => s + o.total, 0));
      const box = $("order-list");
      if (!orders.length) { box.innerHTML = '<p class="empty">No orders yet. When a buyer orders from you, it will show up here.</p>'; return; }
      box.innerHTML = orders.map((o) => `
        <div class="order" data-id="${o.id}">
          <div class="top"><b>#${esc(o.id.slice(0, 8).toUpperCase())} · ${esc(o.buyerEmail)}</b>
            <span><span class="tag ${o.status === "pending" ? "warn" : o.status === "declined" ? "bad" : ""}">${esc(o.status)}</span>
            <span class="tag ${o.paid ? "" : "warn"}">${o.paid ? "Paid" : "Unpaid"}</span></span></div>
          <small class="empty">${esc(when(o.createdAt))}</small>
          <div>${o.items.map((i) => `${i.qty} × ${esc(i.name)}`).join(", ")} — <b>${money(o.total)}</b></div>
          <div class="actions" style="margin-top:.5rem">
            ${o.status === "pending" ? `<button class="btn sm" data-act="accept">Accept</button><button class="btn danger sm" data-act="decline">Decline</button>` : ""}
            ${o.status === "accepted" && !o.paid ? `<button class="btn sm" data-act="paid">Record payment</button>` : ""}
            ${o.status === "accepted" && o.paid ? `<button class="btn sm" data-act="done">Mark completed</button>` : ""}
            ${o.status !== "declined" ? `<button class="btn ghost sm" data-act="receipt">Receipt</button>` : ""}
            <button class="btn ghost sm" data-act="chat">Chat with buyer</button>
          </div>
        </div>`).join("");
    }

    $("order-list").addEventListener("click", async (e) => {
      const act = e.target.dataset.act; if (!act) return;
      const o = orders.find((x) => x.id === e.target.closest(".order").dataset.id); if (!o) return;
      const ref = doc(db, "orders", o.id);
      try {
        if (act === "accept") { await acceptOrder(o); toast("Order accepted. Stock updated."); }
        else if (act === "decline") { if (confirm("Decline this order?")) await updateDoc(ref, { status: "declined" }); }
        else if (act === "paid") {
          const ref_ = prompt("Payment reference (e.g. M-Pesa code). Leave blank for cash:");
          if (ref_ === null) return;
          await updateDoc(ref, { paid: true, payRef: ref_.trim(), paidAt: serverTimestamp() }); toast("Payment recorded.");
        }
        else if (act === "done") await updateDoc(ref, { status: "completed" });
        else if (act === "receipt") receipt(o);
        else if (act === "chat") openChat(o.buyerId + "_" + user.uid, true);
      } catch (err) { fail(err); }
    });

    onSnapshot(query(collection(db, "orders"), where("sellerId", "==", user.uid)), (snap) => {
      orders = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt?.seconds || 9e9) - (a.createdAt?.seconds || 9e9));
      renderOrders();
    }, fail);

    // ---------- Chat (collection "chats/{buyerId_sellerId}/messages") ----------
    let activeChat = null, stopMsgs = null;

    function renderThreads() {
      const box = $("threads");
      if (!chats.length) { box.innerHTML = '<p class="empty">No chats yet. Buyers can start one from your products.</p>'; return; }
      box.innerHTML = chats.map((c) => `<button class="thread ${c.id === activeChat ? "on" : ""}" data-id="${c.id}">
        <b>${esc(c.buyerEmail)}</b><small>${esc(c.lastMessage || "")}</small></button>`).join("");
    }
    $("threads").addEventListener("click", (e) => { const b = e.target.closest(".thread"); if (b) openChat(b.dataset.id); });

    function openChat(id, scroll) {
      activeChat = id; renderThreads();
      if (stopMsgs) stopMsgs();
      $("msg-form").hidden = false;
      stopMsgs = onSnapshot(query(collection(db, "chats", id, "messages"), orderBy("createdAt")), (snap) => {
        const box = $("msgs");
        box.innerHTML = snap.empty ? '<p class="empty">No messages yet. Say hello.</p>' :
          snap.docs.map((d) => { const m = d.data(); return `<div class="m ${m.from === user.uid ? "me" : ""}">${esc(m.text)}</div>`; }).join("");
        box.scrollTop = box.scrollHeight;
      }, fail);
      if (scroll) $("chats").scrollIntoView({ behavior: "smooth" });
    }

    $("msg-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = $("msg-input").value.trim(); if (!text || !activeChat) return;
      $("msg-input").value = "";
      try {
        await addDoc(collection(db, "chats", activeChat, "messages"), { from: user.uid, text, createdAt: serverTimestamp() });
        await updateDoc(doc(db, "chats", activeChat), { lastMessage: text, updatedAt: serverTimestamp() });
      } catch (err) { fail(err); }
    });

    onSnapshot(query(collection(db, "chats"), where("sellerId", "==", user.uid)), (snap) => {
      chats = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.updatedAt?.seconds || 0) - (a.updatedAt?.seconds || 0));
      renderThreads();
    }, fail);