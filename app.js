import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getFirestore, collection, query, orderBy, limit, getDocs,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig, workerBaseUrl } from "./config.js";

const $ = (selector) => document.querySelector(selector);
const configured = !JSON.stringify([firebaseConfig, workerBaseUrl]).includes("REPLACE_ME");
if (!configured) $("#setup-warning").hidden = false;

let auth = null;
let db = null;
if (configured) {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
}

async function api(path, options = {}) {
  const response = await fetch(`${workerBaseUrl}${path}`, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
async function approverHeaders() {
  const token = await auth.currentUser.getIdToken();
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}
function showError(element, error) {
  element.textContent = `Gagal: ${error?.message || error}`;
}
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

document.querySelectorAll("[data-tab]").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b === button));
    document.querySelectorAll(".panel").forEach((p) =>
      p.classList.toggle("active", p.id === `tab-${button.dataset.tab}`));
  });
});

$("#request-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const result = $("#request-result");
  const form = new FormData(formElement);
  const file = form.get("file");
  result.textContent = "Mengirim ajuan...";
  try {
    if (file.size > 8 * 1024 * 1024) throw new Error("Berkas maks. 8 MB");
    const session = await api("/api/requests", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: form.get("name"), nim: form.get("nim"), prodi: form.get("prodi"),
        email: form.get("email"), purpose: form.get("purpose"), note: form.get("note"),
        file_name: file.name, content_type: file.type, file_size: file.size,
      }),
    });
    const upload = await fetch(
      `${workerBaseUrl}/api/requests/${session.request_id}/file?token=${encodeURIComponent(session.upload_token)}`,
      { method: "PUT", headers: { "Content-Type": file.type }, body: file });
    if (!upload.ok) {
      const data = await upload.json().catch(() => ({}));
      throw new Error(data.error || `Unggahan ditolak (HTTP ${upload.status})`);
    }
    result.textContent =
      "Berkas sudah terkirim. Mohon tunggu verifikasi dan persetujuan admin. " +
      "Hasil akan dikirim ke email yang Anda isi.";
    formElement.reset();
    $("#success-tracking-code").textContent = session.tracking_code || "";
    const dialog = $("#success-dialog");
    if (dialog && typeof dialog.showModal === "function") dialog.showModal();
  } catch (error) { showError(result, error); }
});

let selected = null;
let placement = null;
let stampPlacement = null;
let allRequests = [];
let checkedIds = new Set();
let visibleIds = [];
let previewObjectUrl = null;

function drawBox() {
  if (!placement) return;
  const box = $("#signature-box");
  box.style.left = `${placement.x * 100}%`;
  box.style.top = `${placement.y * 100}%`;
  box.style.width = `${placement.w * 100}%`;
  box.style.height = `${placement.h * 100}%`;
  $("#placement-page").value = placement.page_index + 1;
  $("#placement-info").textContent =
    `Halaman ${placement.page_index + 1}; keyakinan deteksi ` +
    `${Math.round((placement.confidence || 0) * 100)}%. ` +
    `${(placement.reasons || []).join(" ")} Geser kotak atau tarik sudutnya bila perlu.`;
  drawStampBox();
}

function defaultStampPlacement() {
  if (!placement) return null;
  const size = Number($("#stamp-size").value) / 100;
  return {
    // Default: agak ke kanan dan ke bawah, menimpa pangkal tanda tangan
    // tanpa mengambil porsi nama/jabatan di sekitarnya.
    x: Math.min(Math.max(placement.x - size * 0.16, 0.01), 0.99 - size),
    y: Math.min(Math.max(placement.y - size * 0.08, 0.01), 0.99 - size),
    w: size, h: size,
  };
}
function drawStampBox() {
  const box = $("#stamp-box");
  const enabled = $("#stamp-checkbox").checked && placement;
  box.hidden = !enabled;
  $("#stamp-size-wrap").hidden = !enabled;
  if (!enabled) return;
  if (!stampPlacement) stampPlacement = defaultStampPlacement();
  box.style.left = `${stampPlacement.x * 100}%`;
  box.style.top = `${stampPlacement.y * 100}%`;
  box.style.width = `${stampPlacement.w * 100}%`;
  box.style.aspectRatio = "1";
}

async function loadRequests() {
  const list = $("#request-list");
  list.textContent = "Memuat...";
  try {
    const snapshot = await getDocs(query(
      collection(db, "signature_requests"), orderBy("created_at", "desc"), limit(100)));
    allRequests = [];
    snapshot.forEach((docSnap) => allRequests.push({ id: docSnap.id, ...docSnap.data() }));
    renderQueue();
  } catch (error) { showError(list, error); }
}

function statusGroup(status) {
  if (status === "pending_approval") return "pending_approval";
  if (["signed", "signed_email_failed"].includes(status)) return "signed";
  if (["rejected", "rejected_email_failed", "processing_rejection"].includes(status)) return "rejected";
  if (["detecting", "awaiting_upload", "processing_approval", "processing_email_retry"].includes(status)) return "detecting";
  if (["detect_failed", "sign_failed", "failed"].includes(status)) return "failed";
  return status;
}
function renderQueue() {
  const list = $("#request-list");
  const filter = $("#status-filter").value;
  const sort = $("#sort-order").value;
  let items = allRequests.filter((item) =>
    filter === "all" || statusGroup(item.status) === filter);
  items = [...items].sort((a, b) => sort === "oldest"
    ? String(a.created_at).localeCompare(String(b.created_at))
    : String(b.created_at).localeCompare(String(a.created_at)));
  $("#queue-count").textContent =
    `Menampilkan ${items.length} dari ${allRequests.length} ajuan.`;
  visibleIds = items.map((item) => item.id);
  updateDeleteButton();
  list.innerHTML = "";
  if (!items.length) { list.textContent = "Tidak ada ajuan dengan status ini."; return; }
  items.forEach((item) => {
    const wrap = document.createElement("div");
    wrap.className = "request-row";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "request-check";
    check.checked = checkedIds.has(item.id);
    check.title = "Centang untuk dihapus";
    check.addEventListener("change", () => {
      if (check.checked) checkedIds.add(item.id); else checkedIds.delete(item.id);
      updateDeleteButton();
    });
    const button = document.createElement("button");
    button.className = "request-card" + (selected?.id === item.id ? " selected" : "");
    button.innerHTML =
      `<strong>${esc(item.name)}</strong> (${esc(item.nim)})<br>` +
      `${esc(item.purpose)}<br><span class="status">${esc(item.status)}</span>`;
    button.addEventListener("click", () => selectRequest(item, button));
    wrap.append(check, button);
    list.append(wrap);
  });
}
function updateDeleteButton() {
  const button = $("#delete-selected-btn");
  button.disabled = checkedIds.size === 0;
  button.textContent = `Hapus yang dicentang (${checkedIds.size})`;
}
$("#select-all-btn").addEventListener("click", () => {
  const allChecked = visibleIds.length && visibleIds.every((id) => checkedIds.has(id));
  visibleIds.forEach((id) => allChecked ? checkedIds.delete(id) : checkedIds.add(id));
  renderQueue();
});
$("#delete-selected-btn").addEventListener("click", async () => {
  const ids = [...checkedIds];
  if (!ids.length) return;
  if (!confirm(`Hapus permanen ${ids.length} ajuan yang dicentang? Berkas dan datanya tidak bisa dikembalikan.`)) return;
  const button = $("#delete-selected-btn");
  button.disabled = true;
  let done = 0;
  try {
    const token = await auth.currentUser.getIdToken();
    for (const id of ids) {
      const response = await fetch(`${config.workerBaseUrl}/api/requests/${id}/delete`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) { done += 1; checkedIds.delete(id); }
    }
    $("#delete-result").textContent = `${done} dari ${ids.length} ajuan terhapus.`;
    if (selected && ids.includes(selected.id)) {
      selected = null;
      $("#preview-wrap").hidden = true;
      $("#request-detail").textContent = "Pilih ajuan untuk ditinjau.";
    }
    await loadQueue();
  } catch (error) {
    $("#delete-result").textContent = `Gagal menghapus: ${error.message}`;
  } finally { updateDeleteButton(); }
});
$("#status-filter").addEventListener("change", renderQueue);
$("#sort-order").addEventListener("change", renderQueue);

async function selectRequest(item, button) {
  document.querySelectorAll(".request-card").forEach((b) => b.classList.toggle("selected", b === button));
  selected = item;
  placement = item.placement ? { ...item.placement } : null;
  stampPlacement = null;
  $("#stamp-checkbox").checked = false;
  $("#reject-reason").value = "";
  const detail = $("#request-detail");
  detail.innerHTML =
    `<strong>${esc(item.name)}</strong> — NIM ${esc(item.nim)}<br>` +
    `Prodi: ${esc(item.prodi)}<br>Email: ${esc(item.email)}<br>` +
    `Keperluan: ${esc(item.purpose)}<br>Keterangan: ${esc(item.note || "-")}<br>` +
    `Berkas: ${esc(item.file_name)}<br>Status: <strong>${esc(item.status)}</strong>` +
    (item.last_error ? `<br>Catatan proses: ${esc(item.last_error)}` : "");
  $("#approve-btn").disabled = item.status !== "pending_approval";
  $("#reject-btn").disabled = item.status !== "pending_approval";
  $("#retry-btn").hidden = item.status !== "signed_email_failed";
  $("#preview-wrap").hidden = true;
  if (placement && ["pending_approval", "signed", "signed_email_failed"].includes(item.status)) {
    try {
      const token = await auth.currentUser.getIdToken();
      const response = await fetch(`${workerBaseUrl}/api/requests/${item.id}/preview`,
        { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error("Pratinjau belum tersedia");
      if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
      previewObjectUrl = URL.createObjectURL(await response.blob());
      $("#preview-img").src = previewObjectUrl;
      $("#preview-wrap").hidden = false;
      drawBox();
    } catch (error) { $("#placement-info").textContent = error.message; }
  }
}

(() => {
  const wrap = $("#preview-wrap");
  const box = $("#signature-box");
  let mode = null; let start = null;
  box.addEventListener("pointerdown", (event) => {
    if (!placement) return;
    mode = event.target.id === "resize-handle" ? "resize" : "move";
    start = { px: event.clientX, py: event.clientY, ...placement };
    box.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  box.addEventListener("pointermove", (event) => {
    if (!mode || !start) return;
    const rect = wrap.getBoundingClientRect();
    const dx = (event.clientX - start.px) / rect.width;
    const dy = (event.clientY - start.py) / rect.height;
    if (mode === "move") {
      placement.x = Math.min(Math.max(start.x + dx, 0.01), 0.99 - placement.w);
      placement.y = Math.min(Math.max(start.y + dy, 0.01), 0.99 - placement.h);
    } else {
      placement.w = Math.min(Math.max(start.w + dx, 0.12), 0.55, 0.99 - placement.x);
      placement.h = Math.min(Math.max(start.h + dy, placement.w * 0.28), 0.30, 0.99 - placement.y);
    }
    drawBox();
  });
  box.addEventListener("pointerup", () => { mode = null; start = null; });
})();

async function decision(action, payload, confirmText, successText) {
  if (!selected || (confirmText && !confirm(confirmText))) return;
  const result = $("#approval-result");
  result.textContent = "Mengirim keputusan ke prosesor...";
  try {
    await api(`/api/requests/${selected.id}/${action}`, {
      method: "POST", headers: await approverHeaders(), body: JSON.stringify(payload),
    });
    result.textContent = successText;
    await loadRequests();
  } catch (error) { showError(result, error); }
}

$("#placement-page").addEventListener("change", () => {
  if (!placement) return;
  placement.page_index = Math.max(0, Number($("#placement-page").value || 1) - 1);
});
$("#stamp-checkbox").addEventListener("change", () => {
  stampPlacement = $("#stamp-checkbox").checked ? defaultStampPlacement() : null;
  drawStampBox();
});
$("#stamp-size").addEventListener("input", () => {
  if (!stampPlacement) return;
  const size = Number($("#stamp-size").value) / 100;
  stampPlacement.w = size; stampPlacement.h = size;
  stampPlacement.x = Math.min(stampPlacement.x, 0.99 - size);
  stampPlacement.y = Math.min(stampPlacement.y, 0.99 - size);
  drawStampBox();
});
(() => {
  const wrap = $("#preview-wrap");
  const box = $("#stamp-box");
  let start = null;
  box.addEventListener("pointerdown", (event) => {
    if (!stampPlacement) return;
    start = { px: event.clientX, py: event.clientY, ...stampPlacement };
    box.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  box.addEventListener("pointermove", (event) => {
    if (!start) return;
    const rect = wrap.getBoundingClientRect();
    stampPlacement.x = Math.min(Math.max(start.x + (event.clientX - start.px) / rect.width, 0.01), 0.99 - stampPlacement.w);
    stampPlacement.y = Math.min(Math.max(start.y + (event.clientY - start.py) / rect.height, 0.01), 0.99 - stampPlacement.h);
    drawStampBox();
  });
  box.addEventListener("pointerup", () => { start = null; });
})();

$("#approve-btn").addEventListener("click", () => decision(
  "approve", {
    placement,
    stamp: $("#stamp-checkbox").checked,
    stamp_placement: $("#stamp-checkbox").checked ? stampPlacement : null,
  },
  `Tandatangani berkas ${selected?.name}${$("#stamp-checkbox").checked ? " dengan stempel HES" : ""} dan kirim ke ${selected?.email}?`,
  "Disetujui. Prosesor sedang menandatangani, mengunci PDF, dan mengirim email. " +
  "Muat ulang antrean untuk melihat status selesai/gagal."));
$("#retry-btn").addEventListener("click", () => decision(
  "retry-email", {}, null, "Pengiriman ulang email sedang diproses."));
$("#reject-btn").addEventListener("click", () => {
  const reason = $("#reject-reason").value.trim();
  if (!reason) { $("#approval-result").textContent = "Isi alasan penolakan terlebih dahulu."; return; }
  decision("reject", { reason }, `Tolak ajuan ${selected?.name}?`,
    "Penolakan tercatat; pemberitahuan email sedang diproses.");
});

$("#login-btn").addEventListener("click", async () => {
  try { await signInWithPopup(auth, new GoogleAuthProvider()); }
  catch (error) { showError($("#auth-status"), error); }
});
$("#logout-btn").addEventListener("click", () => signOut(auth));
$("#refresh-btn").addEventListener("click", loadRequests);
if (auth) {
  onAuthStateChanged(auth, (user) => {
    $("#auth-status").textContent = user ? `Login sebagai ${user.email}` : "Belum login";
    $("#login-btn").hidden = Boolean(user);
    $("#logout-btn").hidden = !user;
    $("#refresh-btn").hidden = !user;
    if (user) loadRequests();
  });
}

$("#copy-tracking-code").addEventListener("click", async () => {
  const code = $("#success-tracking-code").textContent.trim();
  if (code) await navigator.clipboard.writeText(code).catch(() => {});
  $("#copy-tracking-code").textContent = "Kode tersalin";
});

const TRACK_LABELS = {
  awaiting_upload: ["Menunggu unggahan", "Berkas belum selesai diunggah."],
  detecting: ["Sedang diproses sistem", "Sistem sedang memindai posisi tanda tangan."],
  detect_failed: ["Perlu pemeriksaan admin", "Pemindaian berkas mengalami kendala. Admin akan memeriksa ajuan Anda."],
  pending_approval: ["Menunggu persetujuan admin", "Ajuan Anda sudah masuk antrean dan menunggu verifikasi serta persetujuan admin."],
  processing_approval: ["Sedang ditandatangani", "Ajuan disetujui dan berkas sedang ditandatangani."],
  signed: ["Selesai, hasil terkirim", "Berkas bertanda tangan sudah dikirim ke email Anda. Periksa juga folder spam/promosi."],
  signed_email_failed: ["Selesai, email bermasalah", "Berkas sudah ditandatangani, tetapi email hasil belum terkirim. Admin akan mengirim ulang."],
  processing_email_retry: ["Mengirim ulang email hasil", "Email hasil sedang dikirim ulang ke alamat Anda."],
  processing_rejection: ["Sedang diproses admin", "Keputusan admin sedang diproses."],
  rejected: ["Belum dapat diproses", "Ajuan Anda belum dapat diproses. Alasan sudah dikirim ke email Anda."],
  rejected_email_failed: ["Belum dapat diproses", "Ajuan Anda belum dapat diproses."],
  sign_failed: ["Perlu pemeriksaan admin", "Penandatanganan mengalami kendala teknis. Admin akan memeriksa ajuan Anda."],
  failed: ["Perlu pemeriksaan admin", "Terjadi kendala teknis. Admin akan memeriksa ajuan Anda."],
};

$("#track-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const result = $("#track-result");
  result.textContent = "Memeriksa progres...";
  try {
    const params = new URLSearchParams({ code: form.get("code"), email: form.get("email") });
    const data = await api(`/api/track?${params}`);
    if (!data.found) {
      result.innerHTML = `<div class="track-status"><h3>Ajuan tidak ditemukan</h3>
        <p>Periksa kembali kode ajuan dan email tujuan hasil yang Anda isi.</p></div>`;
      return;
    }
    const [label, description] = TRACK_LABELS[data.status] ||
      ["Sedang diproses", "Ajuan Anda sedang diproses."];
    const updated = data.updated_at
      ? new Date(data.updated_at).toLocaleString("id-ID") : "-";
    result.innerHTML = `<div class="track-status"><h3>${esc(label)}</h3>
      <p>${esc(description)}</p>
      <p><strong>Kode ajuan:</strong> ${esc(data.tracking_code)}<br>
      <strong>Keperluan:</strong> ${esc(data.purpose || "-")}<br>
      <strong>Terakhir diperbarui:</strong> ${esc(updated)}</p>
      ${data.rejection_reason ? `<p><strong>Alasan:</strong> ${esc(data.rejection_reason)}</p>` : ""}
      </div>`;
  } catch (error) { showError(result, error); }
});

$("#verify-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const result = $("#verify-result");
  try {
    const params = new URLSearchParams({ code: form.get("code"), sha256: form.get("sha256") || "" });
    result.textContent = JSON.stringify(await api(`/api/verify?${params}`), null, 2);
  } catch (error) { showError(result, error); }
});
