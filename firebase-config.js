import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { getFunctions } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";

const firebaseConfig = {
  apiKey: "AIzaSyDfomxi-3ViRyIlJrWm__vA1LdozD9tF0o",
  authDomain: "melodic-lantern-457611-d2.firebaseapp.com",
  projectId: "melodic-lantern-457611-d2",
  storageBucket: "melodic-lantern-457611-d2.firebasestorage.app",
  messagingSenderId: "36473756896",
  appId: "1:36473756896:web:49ce789d2d200206de4485"
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app, "shambadirect");
export const storage = getStorage(app);
export const functions = getFunctions(app, "us-central1");