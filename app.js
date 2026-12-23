"use strict";
/* 整合道路監視器（GitHub Pages 靜態版）
   清單：隨站打包的 data/*.json（2026-12-23 整理，來源為政府開放資料與
   twipcam 彙整的政府開放資料）；按「更新清單」會嘗試在瀏覽器端即時抓
   臺南市府開放資料與 twipcam 彙整清單，抓不到（例如 CORS 擋下）就保留
   打包清單。畫面由手機直連政府主機播放（MJPEG img），觀看時每 25 秒
   在底層預載新連線、首幀到達才無縫換上，避開主機連線過久斷開。 */

const SOURCES = [
  { key: "", label: "全部" },
  { key: "tainan", label: "臺南市區" },
  { key: "kaohsiung", label: "高雄市區" },
  { key: "freeway", label: "高速公路" },
  { key: "provincial", label: "省道" },
];
const SOURCE_LABEL = { tainan: "臺南市區", kaohsiung: "高雄市區", freeway: "高速公路", provincial: "省道" };
const PACKAGED_DATE = "2026-12-23";
const BOARDS_KEY = "trafficBoardsV1";
const LIST_CACHE_KEY = "trafficCameraListV1";
const RESEND_MS = 25000;

let cameras = [];
let boards = loadBoards();
let currentBoardId = boards[0].id;
let paused = false;
let editingWall = false;
let findSource = "";
let findMode = "map"; // map | list
let map = null, markerLayer = null, previewStream = null;
let lightboxIndex = -1, lightboxStream = null;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- 看板儲存 ---------- */
function loadBoards() {
  try {
    const raw = JSON.parse(localStorage.getItem(BOARDS_KEY) || "null");
    if (Array.isArray(raw) && raw.length) return raw;
  } catch (e) { /* ignore */ }
  return [{ id: 1, name: "我的監視牆", cols: 2, items: [] }];
}
function saveBoards() { localStorage.setItem(BOARDS_KEY, JSON.stringify(boards)); }
function currentBoard() { return boards.find((b) => b.id === currentBoardId) || boards[0]; }
function nextBoardId() { return Math.max(0, ...boards.map((b) => b.id)) + 1; }

/* ---------- 串流播放：25 秒無縫重送 ---------- */
class StreamView {
  constructor(container, url, name) {
    this.url = url; this.name = name; this.counter = 0; this.timer = null; this.destroyed = false;
    container.innerHTML = "";
    this.box = document.createElement("div"); this.box.className = "streamBox";
    this.overlay = document.createElement("div"); this.overlay.className = "overlay";
    this.overlay.textContent = "連線中…";
    this.box.appendChild(this.overlay);
    container.appendChild(this.box);
    this.current = null;
    this.connect(true);
    this.schedule();
  }
  srcWithCounter() {
    const sep = this.url.includes("?") ? "&" : "?";
    return this.url + sep + "_r=" + this.counter;
  }
  connect(first) {
    if (this.destroyed || paused) return;
    this.counter += 1;
    const img = document.createElement("img");
    img.alt = this.name;
    img.style.visibility = "hidden";
    let settled = false;
    img.onload = () => {
      if (settled || this.destroyed) return; settled = true;
      img.style.visibility = "visible";
      if (this.current && this.current !== img) this.current.remove();
      this.current = img;
      this.overlay.style.display = "none";
    };
    img.onerror = () => {
      if (settled || this.destroyed) return; settled = true;
      img.remove();
      if (!this.current) {
        this.overlay.style.display = "flex";
        this.overlay.textContent = "訊號中斷，每 25 秒自動重試";
      }
    };
    this.box.insertBefore(img, this.overlay);
    img.src = this.srcWithCounter();
    // MJPEG 首幀若遲遲不來，逾時視為失敗（舊畫面保留，下個週期再試）
    setTimeout(() => { if (!settled) img.onerror(); }, first ? 20000 : 15000);
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.connect(false); this.schedule(); }, RESEND_MS);
  }
  setPaused(p) {
    if (p) { clearTimeout(this.timer); }
    else if (!this.destroyed) { this.connect(false); this.schedule(); }
  }
  destroy() {
    this.destroyed = true;
    clearTimeout(this.timer);
    this.box.querySelectorAll("img").forEach((i) => { i.removeAttribute("src"); i.remove(); });
  }
}
const liveStreams = new Set();
function makeStream(container, url, name) {
  const s = new StreamView(container, url, name);
  liveStreams.add(s);
  return s;
}
function destroyStream(s) { if (s) { s.destroy(); liveStreams.delete(s); } }

/* ---------- 清單載入 ---------- */
async function loadPackagedList() {
  const files = ["tainan", "kaohsiung", "freeway", "provincial"];
  const parts = await Promise.all(files.map(async (f) => {
    const res = await fetch("data/" + f + ".json");
    if (!res.ok) throw new Error(f + " 清單載入失敗");
    return res.json();
  }));
  return parts.flat();
}
function countsText(list) {
  const c = { tainan: 0, kaohsiung: 0, freeway: 0, provincial: 0 };
  list.forEach((cam) => { if (c[cam.source] !== undefined) c[cam.source] += 1; });
  return `共 ${list.length} 支（臺南市區 ${c.tainan}、高雄市區 ${c.kaohsiung}、國道 ${c.freeway}、省道 ${c.provincial}）`;
}
async function initList() {
  try {
    const cached = JSON.parse(localStorage.getItem(LIST_CACHE_KEY) || "null");
    if (cached && Array.isArray(cached.cameras) && cached.cameras.length > 100) {
      cameras = cached.cameras;
      $("statusLine").textContent = countsText(cameras) + `，清單更新於 ${cached.date}`;
    } else {
      cameras = await loadPackagedList();
      $("statusLine").textContent = countsText(cameras) + `，清單整理於 ${PACKAGED_DATE}，可按「更新清單」抓最新`;
    }
  } catch (e) {
    $("statusLine").textContent = "監視器清單載入失敗，請確認網路後重新整理。";
  }
  buildDistrictOptions();
  renderFind();
}

/* 即時更新清單（瀏覽器端抓公開來源；CORS 擋下時保留現有清單） */
const STREAM_HOST = /^(https:\/\/trafficvideo[2-5]?\.tainan\.gov\.tw\/[A-Za-z0-9]+|https:\/\/cctvs\.freeway\.gov\.tw\/live-view\/mjpg\/video\.cgi\?camera=[A-Za-z0-9-]+|https:\/\/cctv\d+\.kctmc\.nat\.gov\.tw\/([0-9a-f]{8}\/?|play\/jpg\.php\?devid=\{[0-9a-f-]{36}\}&L=[0-9a-f]+)|https:\/\/c02\.twipcam\.com\/cam\/proxy\.php\?id=khh-\d+|https:\/\/cctv-ss\d{2}\.thb\.gov\.tw(:443)?\/[A-Za-z0-9+._()\-]+)$/;
function cleanCell(raw) {
  const t = document.createElement("textarea");
  t.innerHTML = String(raw).replace(/<[^>]+>/g, "");
  return t.value.trim();
}
async function fetchTainanLive() {
  const res = await fetch("https://data.tainan.gov.tw/Resource/e09691fb-cb0c-4204-b58e-910cb60d7a02?handler=GoJson");
  if (!res.ok) throw new Error("臺南市府開放資料回應 " + res.status);
  const html = await res.text();
  const rows = [], seen = new Set();
  const rowRe = /<tr>\s*<td[^>]*>(.*?)<\/td>\s*<td[^>]*>(.*?)<\/td>\s*<td[^>]*>(.*?)<\/td>\s*<td[^>]*>(.*?)<\/td>/gs;
  for (const m of html.matchAll(rowRe)) {
    const name = cleanCell(m[1]), lon = Number(cleanCell(m[2])), lat = Number(cleanCell(m[3])), url = cleanCell(m[4]);
    if (!name || !STREAM_HOST.test(url) || seen.has(url)) continue;
    if (!(lon > 119.5 && lon < 121.5 && lat > 22 && lat < 24)) continue;
    seen.add(url);
    const dm = /^(\S+區)\s/.exec(name);
    rows.push({ name, district: dm ? dm[1] : "市區", lon, lat, url, source: "tainan", area: "臺南" });
  }
  if (rows.length < 50) throw new Error("臺南清單格式變了");
  return rows;
}
async function fetchSouthLive() {
  const res = await fetch("https://c01.twipcam.com/data/cam-list.json");
  if (!res.ok) throw new Error("彙整清單回應 " + res.status);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error("彙整清單格式變了");
  const out = [], seen = new Set();
  for (const raw of data) {
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const lat = raw.lat, lon = raw.lon;
    const url = typeof raw.video_url === "string" ? raw.video_url.trim() : "";
    const group = typeof raw.group_name === "string" ? raw.group_name.trim() : "";
    if (!name || typeof lat !== "number" || typeof lon !== "number") continue;
    if (!STREAM_HOST.test(url) || seen.has(url)) continue;
    if (!(lat > 22 && lat < 24 && lon > 119.5 && lon < 121.5)) continue;
    const inBox = lat >= 22.45 && lat <= 23.45 && lon >= 120.0 && lon <= 120.95 &&
      !(lat < 22.72 && lon > 120.42) && !(lat > 23.42 && lon < 120.38);
    const area = lat < 22.87 || (lon > 120.45 && lat < 23.05) ? "高雄" : "臺南";
    if (group === "高雄市道路") {
      seen.add(url);
      out.push({ name, district: "高雄市區", lon, lat, url, source: "kaohsiung", area: "高雄" });
    } else if (raw.agency_sn === "1" && inBox) {
      seen.add(url);
      out.push({ name: group ? group + " " + name : name, district: group || "高速公路", lon, lat, url, source: "freeway", area });
    } else if (raw.agency_sn === "2" && group !== "台11線" && inBox && !(lat > 23.35 && lon > 120.4)) {
      seen.add(url);
      out.push({ name: group ? group + " " + name : "省道 " + name, district: group || "省道", lon, lat, url, source: "provincial", area });
    }
  }
  const n = (s) => out.filter((c) => c.source === s).length;
  if (n("kaohsiung") < 100 || n("freeway") < 100 || n("provincial") < 100) throw new Error("抓到的監視器太少");
  return out;
}
async function refreshList() {
  const btn = $("btnRefreshList");
  btn.disabled = true; btn.textContent = "更新中…";
  try {
    const [tainan, south] = await Promise.all([fetchTainanLive(), fetchSouthLive()]);
    cameras = [...tainan, ...south];
    const date = new Date().toLocaleDateString("zh-TW");
    try { localStorage.setItem(LIST_CACHE_KEY, JSON.stringify({ date, cameras })); } catch (e) { /* 容量不足就只用本次 */ }
    $("statusLine").textContent = countsText(cameras) + `，清單更新於 ${date}`;
    buildDistrictOptions(); renderFind();
    alert("清單已更新：" + countsText(cameras));
  } catch (e) {
    alert("即時更新失敗（來源可能擋跨站抓取），先保留現有清單。\n" + e.message);
  } finally {
    btn.disabled = false; btn.textContent = "更新清單";
  }
}

/* ---------- 監視牆 ---------- */
let wallStreams = [];
function renderWall() {
  wallStreams.forEach(destroyStream); wallStreams = [];
  const chips = $("boardChips"); chips.innerHTML = "";
  boards.forEach((b) => {
    const btn = document.createElement("button");
    btn.className = "chip" + (b.id === currentBoardId ? " active" : "");
    btn.textContent = `${b.name}（${b.items.length}）`;
    btn.onclick = () => { currentBoardId = b.id; renderWall(); };
    chips.appendChild(btn);
  });
  const board = currentBoard();
  $("colsSelect").value = String(board.cols || 2);
  $("btnPauseAll").textContent = paused ? "繼續播放" : "暫停全部";
  $("btnEditWall").textContent = editingWall ? "完成編輯" : "編輯畫面";
  const grid = $("wallGrid");
  grid.style.gridTemplateColumns = `repeat(${board.cols || 2}, 1fr)`;
  grid.innerHTML = "";
  $("wallEmpty").hidden = board.items.length > 0;
  board.items.forEach((item, idx) => {
    const card = document.createElement("div"); card.className = "camCard";
    const head = document.createElement("div"); head.className = "camName";
    head.innerHTML = `<span>${esc(item.name)}</span>`;
    if (editingWall) {
      const tools = document.createElement("span");
      tools.innerHTML = `<button data-act="up">↑</button> <button data-act="down">↓</button> <button data-act="del">移除</button>`;
      tools.querySelectorAll("button").forEach((tb) => {
        tb.onclick = (ev) => {
          ev.stopPropagation();
          if (tb.dataset.act === "del") board.items.splice(idx, 1);
          if (tb.dataset.act === "up" && idx > 0) [board.items[idx - 1], board.items[idx]] = [board.items[idx], board.items[idx - 1]];
          if (tb.dataset.act === "down" && idx < board.items.length - 1) [board.items[idx + 1], board.items[idx]] = [board.items[idx], board.items[idx + 1]];
          saveBoards(); renderWall();
        };
      });
      head.appendChild(tools);
    }
    const holder = document.createElement("div");
    card.appendChild(head); card.appendChild(holder);
    card.onclick = () => { if (!editingWall) openLightbox(idx); };
    grid.appendChild(card);
    wallStreams.push(makeStream(holder, item.url, item.name));
  });
}
function addToBoard(cam) {
  const board = currentBoard();
  if (board.items.some((i) => i.url === cam.url)) { alert("這支已經在「" + board.name + "」裡了"); return false; }
  board.items.push({ name: cam.name, url: cam.url });
  saveBoards();
  alert(`已加入「${board.name}」（目前 ${board.items.length} 支）`);
  return true;
}

/* 放大畫面 */
function openLightbox(idx) {
  const board = currentBoard();
  if (!board.items.length) return;
  lightboxIndex = (idx + board.items.length) % board.items.length;
  const item = board.items[lightboxIndex];
  $("lightbox").hidden = false;
  $("lightboxName").textContent = item.name;
  destroyStream(lightboxStream);
  lightboxStream = makeStream($("lightboxStream"), item.url, item.name);
}
function closeLightbox() { $("lightbox").hidden = true; destroyStream(lightboxStream); lightboxStream = null; }

/* 編輯分組 */
function renderGroups() {
  const list = $("groupList"); list.innerHTML = "";
  boards.forEach((b, idx) => {
    const row = document.createElement("div"); row.className = "groupRow";
    row.innerHTML = `<input type="text" value="${esc(b.name)}">
      <button data-act="up">↑</button><button data-act="down">↓</button>
      <button data-act="del">刪除</button>`;
    row.querySelector("input").onchange = (e) => {
      const v = e.target.value.trim(); if (v) { b.name = v; saveBoards(); renderWall(); renderGroups(); }
    };
    row.querySelectorAll("button").forEach((tb) => {
      tb.onclick = () => {
        if (tb.dataset.act === "up" && idx > 0) [boards[idx - 1], boards[idx]] = [boards[idx], boards[idx - 1]];
        if (tb.dataset.act === "down" && idx < boards.length - 1) [boards[idx + 1], boards[idx]] = [boards[idx], boards[idx + 1]];
        if (tb.dataset.act === "del") {
          if (boards.length <= 1) { alert("至少要保留一個分組"); return; }
          if (!confirm(`確定刪除分組「${b.name}」和裡面 ${b.items.length} 支畫面？`)) return;
          boards.splice(idx, 1);
          if (currentBoardId === b.id) currentBoardId = boards[0].id;
        }
        saveBoards(); renderWall(); renderGroups();
      };
    });
    list.appendChild(row);
  });
  const board = currentBoard();
  $("groupItemsTitle").textContent = `「${board.name}」的畫面（移動／複製到其他分組）`;
  const itemsEl = $("groupItems"); itemsEl.innerHTML = "";
  if (boards.length < 2) {
    itemsEl.innerHTML = `<p class="hint">先新增第二個分組，才能移動或複製畫面。</p>`;
    return;
  }
  board.items.forEach((item, idx) => {
    const row = document.createElement("div"); row.className = "groupItemRow";
    const sel = document.createElement("select");
    boards.filter((b) => b.id !== board.id).forEach((b) => {
      const o = document.createElement("option"); o.value = b.id; o.textContent = b.name; sel.appendChild(o);
    });
    row.innerHTML = `<span>${esc(item.name)}</span>`;
    const moveBtn = document.createElement("button"); moveBtn.textContent = "移動";
    const copyBtn = document.createElement("button"); copyBtn.textContent = "複製";
    const act = (isMove) => {
      const target = boards.find((b) => b.id === Number(sel.value));
      if (!target) return;
      if (target.items.some((i) => i.url === item.url)) { alert(`「${target.name}」已經有這支畫面，不重複加入`); return; }
      target.items.push({ name: item.name, url: item.url });
      if (isMove) board.items.splice(idx, 1);
      saveBoards(); renderWall(); renderGroups();
    };
    moveBtn.onclick = () => act(true);
    copyBtn.onclick = () => act(false);
    row.appendChild(sel); row.appendChild(moveBtn); row.appendChild(copyBtn);
    itemsEl.appendChild(row);
  });
}

/* ---------- 找監視器 ---------- */
function filteredCameras() {
  const kw = $("keyword").value.replace(/\s+/g, "").replace(/台/g, "臺");
  const district = $("districtSelect").value;
  return cameras.filter((cam) => {
    if (findSource && cam.source !== findSource) return false;
    if (district && cam.district !== district) return false;
    if (!kw) return true;
    return (cam.name + cam.district + cam.area).replace(/\s+/g, "").replace(/台/g, "臺").includes(kw);
  });
}
function buildDistrictOptions() {
  const sel = $("districtSelect");
  const prev = sel.value;
  const names = [...new Set(cameras.filter((c) => !findSource || c.source === findSource).map((c) => c.district))].sort();
  sel.innerHTML = `<option value="">全部行政區／路線</option>` +
    names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
  if (names.includes(prev)) sel.value = prev;
}
function ensureMap() {
  if (map || typeof L === "undefined") return !!map;
  map = L.map("map").setView([23.05, 120.28], 10);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "© OpenStreetMap", maxZoom: 18,
  }).addTo(map);
  markerLayer = L.layerGroup().addTo(map);
  return true;
}
function renderFind() {
  const list = filteredCameras();
  const chips = $("sourceChips"); chips.innerHTML = "";
  SOURCES.forEach((s) => {
    const n = s.key ? cameras.filter((c) => c.source === s.key).length : cameras.length;
    const btn = document.createElement("button");
    btn.className = "chip" + (findSource === s.key ? " active" : "");
    btn.textContent = `${s.label} ${n}`;
    btn.onclick = () => { findSource = s.key; buildDistrictOptions(); renderFind(); };
    chips.appendChild(btn);
  });
  $("btnToggleMode").textContent = findMode === "map" ? "清單找" : "地圖找";
  $("findHint").textContent = `符合 ${list.length} 支` +
    (findSource ? `（只看${SOURCE_LABEL[findSource]}；其他來源的監視器在這個篩選下不會出現）` : "") +
    (findMode === "map" ? "。點地圖圓點預覽畫面。" : "。點清單預覽畫面。");
  const mapEl = $("map"), listEl = $("resultList");
  if (findMode === "map" && ensureMap()) {
    mapEl.style.display = ""; listEl.hidden = true;
    setTimeout(() => map.invalidateSize(), 50);
    markerLayer.clearLayers();
    list.forEach((cam) => {
      const marker = L.circleMarker([cam.lat, cam.lon], {
        radius: 6, color: "#fff", weight: 1.5, fillColor: "#e53935", fillOpacity: 0.9,
      });
      marker.on("click", () => showPreview(cam));
      marker.addTo(markerLayer);
    });
  } else {
    if (findMode === "map") $("findHint").textContent += "（地圖載入失敗，先用清單找）";
    mapEl.style.display = "none"; listEl.hidden = false;
    listEl.innerHTML = "";
    list.slice(0, 200).forEach((cam) => {
      const btn = document.createElement("button");
      btn.className = "resultRow";
      btn.innerHTML = `<span>${esc(cam.name)}<small>${SOURCE_LABEL[cam.source]}・${esc(cam.district)}</small></span><span>預覽</span>`;
      btn.onclick = () => showPreview(cam);
      listEl.appendChild(btn);
    });
    if (list.length > 200) {
      const p = document.createElement("p"); p.className = "hint";
      p.textContent = `只顯示前 200 支，請用關鍵字或篩選縮小範圍（共 ${list.length} 支）。`;
      listEl.appendChild(p);
    }
  }
}
function nearbyCameras(cam) {
  return cameras.filter((c) => c.url !== cam.url &&
    Math.abs(c.lat - cam.lat) < 0.0009 && Math.abs(c.lon - cam.lon) < 0.0009);
}
function showPreview(cam) {
  const el = $("preview");
  el.hidden = false;
  const board = currentBoard();
  const onWall = board.items.some((i) => i.url === cam.url);
  const nearby = nearbyCameras(cam);
  el.innerHTML = `<div class="camCard">
      <div class="camName"><span>${esc(cam.name)}（${SOURCE_LABEL[cam.source]}・${esc(cam.district)}）</span></div>
      <div id="previewHolder"></div>
      <div class="row wrap" style="padding:8px">
        <button id="btnAddPreview" ${onWall ? "disabled" : ""}>${onWall ? "已在「" + esc(board.name) + "」" : "＋加入「" + esc(board.name) + "」"}</button>
        <button id="btnClosePreview">關閉預覽</button>
      </div>
      ${nearby.length ? `<div class="row wrap" style="padding:0 8px 8px"><span class="hint">同一路口其他方向：</span>${
        nearby.map((c, i) => `<button data-near="${i}">${esc(c.name)}</button>`).join("")}</div>` : ""}
    </div>`;
  destroyStream(previewStream);
  previewStream = makeStream($("previewHolder"), cam.url, cam.name);
  $("btnAddPreview").onclick = () => { if (addToBoard(cam)) showPreview(cam); };
  $("btnClosePreview").onclick = () => { el.hidden = true; destroyStream(previewStream); previewStream = null; };
  el.querySelectorAll("[data-near]").forEach((b) => {
    b.onclick = () => showPreview(nearby[Number(b.dataset.near)]);
  });
  el.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/* ---------- 休息站車位 ---------- */
const REST_STOPS = [
  { slug: "n1-s-284k", name: "新營南下服務區", road: "國道1號 284K", direction: "南下", district: "後壁區", smallTotal: 124, largeTotal: 30, staticTotal: 154 },
  { slug: "n1-n-284k", name: "新營北上服務區", road: "國道1號 284K", direction: "北上", district: "後壁區", smallTotal: 133, largeTotal: 49, staticTotal: 182 },
  { slug: "n1-s-335k", name: "仁德南下服務區", road: "國道1號 335K", direction: "南下", district: "仁德區", smallTotal: 115, largeTotal: 16, staticTotal: 131 },
  { slug: "n1-n-335k", name: "仁德北上服務區", road: "國道1號 335K", direction: "北上", district: "仁德區", smallTotal: 123, largeTotal: 27, staticTotal: 150 },
  { slug: "n3-319k", name: "東山服務區", road: "國道3號 319K", direction: "雙向", district: "東山區", smallTotal: null, largeTotal: null, staticTotal: null },
  { slug: "n3-s-350k", name: "新化南下休息站", road: "國道3號 350K", direction: "南下", district: "新化區", smallTotal: null, largeTotal: null, staticTotal: null },
  { slug: "n3-n-350k", name: "新化北上休息站", road: "國道3號 350K", direction: "北上", district: "新化區", smallTotal: null, largeTotal: null, staticTotal: null },
  { slug: "n3-s-363k", name: "關廟南下服務區", road: "國道3號 363K", direction: "南下", district: "龍崎區", smallTotal: 136, largeTotal: 38, staticTotal: 174 },
  { slug: "n3-n-363k", name: "關廟北上服務區", road: "國道3號 363K", direction: "北上", district: "龍崎區", smallTotal: 146, largeTotal: 30, staticTotal: 176 },
];
function renderParking(live) {
  const el = $("parkingList"); el.innerHTML = "";
  REST_STOPS.forEach((s) => {
    const lv = live && live[s.slug];
    let body = "";
    if (lv && lv.available !== null) {
      body += `<p>即時可用車位：<strong>${lv.available}</strong> / ${lv.total}（資料時間 ${esc(lv.dataTime || "")}）</p>`;
    } else if (s.staticTotal) {
      body += `<p>總車位 ${s.staticTotal}（小型 ${s.smallTotal}、大型 ${s.largeTotal}，非即時）</p>`;
    } else {
      body += `<p>車位數未公開，請點下方連結看即時資訊。</p>`;
    }
    if (lv && lv.evAvailable !== null) body += `<p>即時可用充電槍：${lv.evAvailable} / ${lv.evTotal}</p>`;
    const card = document.createElement("div"); card.className = "parkCard";
    card.innerHTML = `<h3>${esc(s.name)}</h3>
      <p>${esc(s.road)}・${esc(s.direction)}・${esc(s.district)}</p>${body}
      <p><a href="https://www.1968services.tw/service-area/${s.slug}" target="_blank" rel="noopener">1968 服務區即時資訊</a></p>`;
    el.appendChild(card);
  });
}
async function refreshParking() {
  renderParking(null);
  $("parkingHint").textContent = "臺南國道服務區／休息站（高雄段無服務區）。嘗試抓即時車位中…";
  const live = {};
  let ok = 0;
  await Promise.all(REST_STOPS.map(async (s) => {
    try {
      const res = await fetch("https://www.1968services.tw/service-area/" + s.slug);
      if (!res.ok) return;
      const text = (await res.text()).replace(/<script[\s\S]*?<\/script>/g, " ")
        .replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      const park = /即時停車位\s*資料時間\s*([\d/]+ [\d:]+)\s*可用車位\s*(\d+)\s*總車位\s*(\d+)/.exec(text);
      const ev = /充電站即時資訊\s*資料時間\s*([\d/]+ [\d:]+)[\s\S]{0,80}?可用充電槍\s*(\d+)[\s\S]{0,40}?總槍數\s*(\d+)/.exec(text);
      live[s.slug] = {
        available: park ? Number(park[2]) : null,
        total: park ? Number(park[3]) : null,
        evAvailable: ev ? Number(ev[2]) : null,
        evTotal: ev ? Number(ev[3]) : null,
        dataTime: park ? park[1] : (ev ? ev[1] : null),
      };
      ok += 1;
    } catch (e) { /* CORS 或連線失敗就保留靜態總車位 */ }
  }));
  renderParking(live);
  $("parkingHint").textContent = ok
    ? "臺南國道服務區／休息站（高雄段無服務區）。即時數字來自 1968 服務區網站，總車位為高公局公布值（非即時）。"
    : "臺南國道服務區／休息站（高雄段無服務區）。靜態版抓不到即時車位（來源擋跨站抓取），下方為總車位（非即時），即時可用車位請點各站連結看。";
}

/* ---------- 事件綁定 ---------- */
document.querySelectorAll("#tabs button").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + btn.dataset.tab));
    if (btn.dataset.tab === "find") renderFind();
    if (btn.dataset.tab === "parking") refreshParking();
    if (btn.dataset.tab === "wall") renderWall();
  };
});
$("btnNewBoard").onclick = () => {
  const name = prompt("新分組名稱", "新分組");
  if (!name || !name.trim()) return;
  const b = { id: nextBoardId(), name: name.trim(), cols: 2, items: [] };
  boards.push(b); currentBoardId = b.id; saveBoards(); renderWall();
};
$("btnEditGroups").onclick = () => { renderGroups(); $("groupPanel").hidden = false; };
$("btnCloseGroups").onclick = () => { $("groupPanel").hidden = true; };
$("btnPauseAll").onclick = () => {
  paused = !paused;
  liveStreams.forEach((s) => s.setPaused(paused));
  $("btnPauseAll").textContent = paused ? "繼續播放" : "暫停全部";
};
$("colsSelect").onchange = (e) => { currentBoard().cols = Number(e.target.value); saveBoards(); renderWall(); };
$("btnEditWall").onclick = () => { editingWall = !editingWall; renderWall(); };
$("btnExport").onclick = () => {
  const blob = new Blob([JSON.stringify({ boards }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "traffic-boards-backup.json";
  a.click();
  URL.revokeObjectURL(a.href);
};
$("importFile").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const imported = Array.isArray(data) ? data : data.boards;
    if (!Array.isArray(imported) || !imported.length) throw new Error("格式不對");
    if (!confirm("匯入會取代目前所有分組，確定嗎？")) return;
    boards = imported;
    currentBoardId = boards[0].id;
    saveBoards(); renderWall();
    alert("匯入完成，共 " + boards.length + " 個分組。");
  } catch (err) {
    alert("匯入失敗：" + err.message);
  } finally { e.target.value = ""; }
};
$("keyword").addEventListener("input", renderFind);
$("districtSelect").onchange = renderFind;
$("btnToggleMode").onclick = () => { findMode = findMode === "map" ? "list" : "map"; renderFind(); };
$("btnResetMap").onclick = () => { if (ensureMap()) map.setView([23.05, 120.28], 10); };
$("btnLocate").onclick = () => {
  if (!navigator.geolocation) { alert("這支手機不支援定位"); return; }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      findMode = "map"; renderFind();
      if (ensureMap()) map.setView([pos.coords.latitude, pos.coords.longitude], 14);
    },
    () => alert("定位失敗，請確認已允許瀏覽器使用位置"),
    { timeout: 10000 }
  );
};
$("btnRefreshList").onclick = refreshList;
$("btnCloseLightbox").onclick = closeLightbox;
$("btnPrev").onclick = () => openLightbox(lightboxIndex - 1);
$("btnNext").onclick = () => openLightbox(lightboxIndex + 1);

renderWall();
initList();
