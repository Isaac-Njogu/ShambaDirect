// Shared by buyer.html and seller.html (and auth.js).
// Checks the user is signed in, reads their role from Firestore, and wires up Log out.
import { auth, db } from "./firebase-config.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { doc, getDoc } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

export { auth, db };
export const PAGES = { buyer: "buyer.html", seller: "seller.html" };
const LOGIN_PAGE = "login.html";

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))
  ]);
}

const cacheKey = (uid) => "profile:" + uid;
let currentUsername = "";

// Remember role + username for this browser session so the dashboard opens instantly.
// (Only affects what the page shows. Firestore rules still protect the data.)
export function cacheRole(uid, role, username) {
  try { sessionStorage.setItem(cacheKey(uid), JSON.stringify({ role, username: username || "" })); } catch (e) { /* storage unavailable */ }
}

function clearRoleCache() {
  try {
    Object.keys(sessionStorage).filter((k) => k.startsWith("profile:")).forEach((k) => sessionStorage.removeItem(k));
  } catch (e) { /* ignore */ }
}

// { role: "seller" | "buyer", username }. A missing profile or an old role counts as buyer.
export async function getProfile(uid) {
  try {
    const c = JSON.parse(sessionStorage.getItem(cacheKey(uid)) || "null");
    if (c && (c.role === "seller" || c.role === "buyer")) { currentUsername = c.username || ""; return c; }
  } catch (e) { /* ignore */ }

  const snap = await withTimeout(getDoc(doc(db, "users", uid)), 8000);
  const d = snap.exists() ? snap.data() : {};
  const profile = { role: d.role === "seller" ? "seller" : "buyer", username: d.username || "" };
  currentUsername = profile.username;
  cacheRole(uid, profile.role, profile.username);
  return profile;
}

export async function getRole(uid) { return (await getProfile(uid)).role; }

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function showFatal(message) {
  const box = document.getElementById("page-error");
  if (box) { box.textContent = message; box.hidden = false; }
  const loading = document.getElementById("loading");
  if (loading) loading.hidden = true;
}

// Fills the top bar: email, avatar letter, role badge, greeting
export function fillAccount(user, role) {
  const name = currentUsername || (user.email || "").split("@")[0];
  setText("who", name);
  setText("avatar", (name.charAt(0) || "?").toUpperCase());
  setText("greeting", "Welcome back, " + name + ".");
  const badge = document.getElementById("role-badge");
  if (badge) {
    badge.textContent = role === "seller" ? "Seller" : "Buyer";
    badge.className = "badge " + role;
  }
}

function wireLogout() {
  document.querySelectorAll("[data-logout]").forEach((el) => {
    el.addEventListener("click", async (e) => {
      e.preventDefault();
      clearRoleCache();
      try { await signOut(auth); } catch (err) { console.error("Sign-out failed:", err); }
      window.location.replace(LOGIN_PAGE);
    });
  });
}

// expectedRole: "buyer", "seller", or null (just find out the role).
// Wrong role -> sent to their own dashboard. Signed out -> login page.
// Resolves with { user, role, auth, db } when the page may continue.
export function requireRole(expectedRole) {
  return new Promise((resolve) => {
    onAuthStateChanged(auth, async (user) => {
      if (!user) return window.location.replace(LOGIN_PAGE);
      try {
        const { role, username } = await getProfile(user.uid);
        if (expectedRole && role !== expectedRole) return window.location.replace(PAGES[role]);
        wireLogout();
        document.body.dataset.ready = "1";
        const loading = document.getElementById("loading");
        if (loading) loading.hidden = true;
        resolve({ user, role, username: username || (user.email || "").split("@")[0], auth, db });
      } catch (err) {
        console.error("Could not load your account:", err);
        showFatal("Couldn't load your account. Check your connection and that the Firestore rules are published, then refresh.");
      }
    });
  });
}