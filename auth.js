import { auth, db } from "./firebase-config.js";
import { PAGES, getRole, cacheRole } from "./guard.js";
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  onAuthStateChanged,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { doc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const ROLES = ["buyer", "seller"];

const messages = {
  "auth/email-already-in-use": "An account with this email already exists. Try logging in.",
  "auth/invalid-email": "Enter a valid email address.",
  "auth/weak-password": "Choose a password with at least 8 characters.",
  "auth/invalid-credential": "Email or password is incorrect.",
  "auth/user-not-found": "Email or password is incorrect.",
  "auth/wrong-password": "Email or password is incorrect.",
  "auth/too-many-requests": "Too many attempts. Wait a few minutes and try again.",
  "auth/network-request-failed": "Network error. Check your connection and try again.",
  "auth/operation-not-allowed": "Email/Password sign-in is not enabled in Firebase Console.",
  "auth/unauthorized-domain": "This domain is not authorized. Add it in Firebase > Authentication > Settings > Authorized domains.",
  "auth-timeout": "Could not reach Firebase Authentication. Check your internet connection and that the API key is not restricted.",
  "firestore-timeout": "Account created, but Firestore did not respond. Create the Firestore database in Firebase Console and publish the rules.",
  "permission-denied": "Account created, but saving your profile was blocked by Firestore rules. Publish the latest firestore.rules."
};

// Firestore/Auth can hang silently. Turn that into an error.
function withTimeout(promise, ms, code) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject({ code, message: "Timed out after " + ms + "ms" }), ms))
  ]);
}

const form = document.getElementById("auth-form");
const errorBox = document.getElementById("form-message");
const submitBtn = document.getElementById("submit-btn");
const isRegister = form.dataset.mode === "register";
const idleLabel = isRegister ? "Create account" : "Log in";

function showMessage(text, type = "error") {
  errorBox.textContent = text;
  errorBox.className = `message ${type}`;
  errorBox.hidden = false;
}

function setLoading(isLoading, label) {
  submitBtn.disabled = isLoading;
  submitBtn.textContent = label;
}

// Opening the login/register page means the person wants to enter credentials,
// so end any leftover session (but never in the middle of submitting the form).
const stopWatching = onAuthStateChanged(auth, (user) => {
  stopWatching();
  if (user && !form.dataset.busy) signOut(auth).catch((err) => console.error("Sign-out failed:", err));
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorBox.hidden = true;

  const email = form.email.value.trim();
  const password = form.password.value;
  let role = isRegister ? form.role.value : null; // "buyer" or "seller"
  const username = isRegister ? form.username.value.trim() : "";

  if (!email) return showMessage(messages["auth/invalid-email"]);
  if (isRegister) {
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return showMessage("Username must be 3 to 20 letters, numbers or underscores.");
    if (!ROLES.includes(role)) return showMessage("Choose whether you want to buy or sell.");
    if (password.length < 8) return showMessage(messages["auth/weak-password"]);
    if (password !== form.confirm.value) return showMessage("Passwords don't match.");
  }

  form.dataset.busy = "1";
  setLoading(true, isRegister ? "Creating account…" : "Logging in…");

  try {
    if (isRegister) {
      // 1. Create the user in Firebase Authentication
      const cred = await withTimeout(createUserWithEmailAndPassword(auth, email, password), 15000, "auth-timeout");

      // 2. Save the profile and role in Firestore
      try {
        await withTimeout(setDoc(doc(db, "users", cred.user.uid), {
          email: cred.user.email,
          username,                   // shown across the app
          role,                       // "buyer" or "seller"
          createdAt: serverTimestamp()
        }), 10000, "firestore-timeout");
      } catch (dbErr) {
        console.error("Firestore write failed:", dbErr.code, dbErr.message);
        showMessage(messages[dbErr.code] || `Profile not saved: ${dbErr.code}`);
        setLoading(false, idleLabel);
        delete form.dataset.busy;
        return; // user exists in Auth; stay here so the error is visible
      }
    } else {
      const cred = await withTimeout(signInWithEmailAndPassword(auth, email, password), 15000, "auth-timeout");

      // Find out the role so we can open the right dashboard
      try {
        role = await getRole(cred.user.uid);
      } catch (roleErr) {
        console.error("Could not read role:", roleErr);
        await signOut(auth).catch(() => {});
        showMessage("Signed in, but your account couldn't be loaded. Check your connection and the Firestore rules, then try again.");
        setLoading(false, idleLabel);
        delete form.dataset.busy;
        return;
      }
    }

    // 3. Success -> the dashboard for this role
    if (isRegister) cacheRole(auth.currentUser.uid, role, username);
    window.location.replace(PAGES[role || "buyer"]);
  } catch (err) {
    console.error("Auth error:", err.code, err.message);
    delete form.dataset.busy;
    showMessage(messages[err.code] || `Error: ${err.code || err.message}`);
    setLoading(false, idleLabel);
  }
});

// Password reset (login page only)
const resetLink = document.getElementById("reset-link");
if (resetLink) {
  resetLink.addEventListener("click", async (e) => {
    e.preventDefault();
    const email = form.email.value.trim();
    if (!email) return showMessage("Enter your email above, then select “Forgot password?”.");
    try {
      await sendPasswordResetEmail(auth, email);
      showMessage("Password reset email sent. Check your inbox.", "success");
    } catch (err) {
      showMessage(messages[err.code] || "Couldn't send the reset email. Try again.");
    }
  });
}