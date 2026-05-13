// Shared IndexedDB connection + reform cache (existing) + zones store.
// Version 2 adds the `zones` object store; older databases get migrated.

const DB_NAME = "commonground";
const REFORMS = "reforms";
export const ZONES = "zones";
export const PAINT_LAYERS = "paint-layers";
const VERSION = 3;

export interface CachedReform {
  key: string;
  panoId: string;
  presetId: string;
  promptHash: string;
  prompt: string;
  model: string;
  createdAt: number;
  afterPng: Blob;
  lat?: number;
  lng?: number;
  address?: string;
  captureDate?: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;
export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const oldVersion = event.oldVersion;
      if (oldVersion < 1 || !db.objectStoreNames.contains(REFORMS)) {
        const store = db.createObjectStore(REFORMS, { keyPath: "key" });
        store.createIndex("panoId", "panoId", { unique: false });
      }
      if (oldVersion < 2 || !db.objectStoreNames.contains(ZONES)) {
        db.createObjectStore(ZONES, { keyPath: "id" });
      }
      if (oldVersion < 3 || !db.objectStoreNames.contains(PAINT_LAYERS)) {
        const store = db.createObjectStore(PAINT_LAYERS, { keyPath: "id" });
        store.createIndex("panoId", "panoId", { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // If a different context (SW vs page) bumps the schema later, close
      // this connection so the upgrade isn't blocked. Reopens lazily.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("IDB upgrade blocked — close other tabs and reload"));
  });
  return dbPromise;
}

export async function hashPrompt(prompt: string): Promise<string> {
  const buf = new TextEncoder().encode(prompt);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function makeKey(panoId: string, presetId: string, promptHash: string) {
  return `${panoId}|${presetId}|${promptHash}`;
}

export async function getReform(key: string): Promise<CachedReform | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REFORMS, "readonly");
    const req = tx.objectStore(REFORMS).get(key);
    req.onsuccess = () => resolve((req.result as CachedReform) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function putReform(entry: CachedReform): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REFORMS, "readwrite");
    tx.objectStore(REFORMS).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listReformsForPano(panoId: string): Promise<CachedReform[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REFORMS, "readonly");
    const idx = tx.objectStore(REFORMS).index("panoId");
    const req = idx.getAll(panoId);
    req.onsuccess = () => resolve(req.result as CachedReform[]);
    req.onerror = () => reject(req.error);
  });
}

export async function listAllReforms(): Promise<CachedReform[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REFORMS, "readonly");
    const req = tx.objectStore(REFORMS).getAll();
    req.onsuccess = () => resolve(req.result as CachedReform[]);
    req.onerror = () => reject(req.error);
  });
}
