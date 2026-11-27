"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const images = [];
  const list = $("image-list");
  const dropZone = $("drop-zone");
  const settingsField = $("pdf-settings");
  const picker = $("image-picker");
  const camera = $("camera-picker");
  const convertButton = $("convert-button");
  const importMessage = $("import-message");
  const previewDialog = $("preview-dialog");
  const qualities = [30, 55, 75, 90, 100];
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const pdf = globalThis.PaperStackPDF;
  const number = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
  let nextId = 1;
  let busy = null;
  let result = null;
  let drag = null;
  let decoder = null;

  const iconMarkup = name => '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"/></svg>';

  function sizeText(bytes) {
    if (bytes < 1024) return number.format(bytes) + " B";
    if (bytes < 1024 ** 2) return number.format(bytes / 1024) + " KB";
    return number.format(bytes / 1024 ** 2) + " MB";
  }

  function settings() {
    return {
      paper: $("paper").value,
      orientation: settingsField.querySelector('input[name="orientation"]:checked').value,
      margin: Number($("margin").value),
      quality: Number($("quality").value)
    };
  }

  function fileName() {
    const name = $("filename").value.trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
      .replace(/(?:\.pdf)+$/i, "").replace(/[. ]+$/, "").trim();
    const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
    return (reserved.test(name) ? "_" + name : name || "まとめた画像") + ".pdf";
  }

  function refreshEstimate() {
    const config = settings();
    const index = qualities.findIndex(quality => quality >= config.quality);
    const low = Math.max(0, index - 1);
    const ratio = low === index ? 0 : (config.quality - qualities[low]) / (qualities[index] - qualities[low]);
    let total = 280;
    for (const image of images) {
      const layout = pdf.pageLayout(image, config);
      const pixels = layout.pixelWidth * layout.pixelHeight;
      const sample = image.samples[low] * (1 - ratio) + image.samples[index] * ratio;
      const areaRatio = pixels / image.samplePixels;
      total += 575 + 540 + Math.max(1, sample - 540) * Math.pow(areaRatio, 0.84);
    }
    $("estimated-size").textContent = images.length ? "約 " + sizeText(total) : "—";
  }

  function updateSettingDisplays() {
    const config = settings();
    $("orientation-field").disabled = config.paper === "original";
    $("orientation-note").hidden = config.paper !== "original";
    for (const id of ["margin", "quality"]) {
      const input = $(id);
      const fill = 100 * (input.value - input.min) / (input.max - input.min);
      input.style.setProperty("--fill", fill + "%");
      $(id + "-value").value = config[id] + (id === "margin" ? " mm" : "%");
    }
    refreshEstimate();
  }

  function canvasFor(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Canvas unavailable");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingQuality = "high";
    return { canvas, context };
  }

  function releaseCanvas(canvas) {
    canvas.width = 1;
    canvas.height = 1;
  }

  function jpeg(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob?.type === "image/jpeg") resolve(blob);
        else reject(new Error("JPEG encoding failed"));
      }, "image/jpeg", quality);
    });
  }

  async function withImage(blob, process) {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    try {
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error("Image decoding failed"));
        image.src = url;
      });
      if (!image.naturalWidth || !image.naturalHeight) throw new Error("Empty image");
      return await process(image, image.naturalWidth, image.naturalHeight);
    } finally {
      image.removeAttribute("src");
      URL.revokeObjectURL(url);
    }
  }

  async function identify(file) {
    const bytes = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    const ascii = new TextDecoder("ascii").decode(bytes);
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "JPEG";
    if (bytes[0] === 137 && ascii.slice(1, 4) === "PNG") return "PNG";
    if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "WebP";
    if (/^(image\/hei[cf])(?:-sequence)?$/i.test(file.type) || /\.hei[cf]s?$/i.test(file.name)) return "HEIC";
    if (ascii.slice(4, 8) === "ftyp" && /^(heic|heix|hevc|hevx|heis|heim|hevm|hevs|mif1|msf1)$/.test(ascii.slice(8, 12))) {
      return "HEIC";
    }
    return null;
  }

  async function inspect(source, width, height, original = false) {
    const [sampleWidth, sampleHeight] = pdf.rasterSize(width, height, 448 ** 2, 448);
    const { canvas, context } = canvasFor(sampleWidth, sampleHeight);
    let thumb;
    const samples = [];
    try {
      context.drawImage(source, 0, 0, sampleWidth, sampleHeight);
      for (const quality of qualities) {
        const sample = await jpeg(canvas, quality / 100);
        samples.push(sample.size);
        if (quality === 90) thumb = sample;
      }
    } finally {
      releaseCanvas(canvas);
    }

    let decoded;
    if (original) {
      const [outWidth, outHeight] = pdf.rasterSize(width, height, 12000000);
      const { canvas: output, context: ctx } = canvasFor(outWidth, outHeight);
      try {
        ctx.drawImage(source, 0, 0, outWidth, outHeight);
        decoded = await jpeg(output, 0.98);
      } finally {
        releaseCanvas(output);
      }
    }

    return { width, height, samples, samplePixels: sampleWidth * sampleHeight, thumb, decoded };
  }

  async function loadFile(file) {
    const format = await identify(file);
    if (!format) throw new Error("JPEG・PNG・WebP・HEICを選択してください。");
    let metadata;
    try {
      metadata = await withImage(file, inspect);
    } catch {
      if (format !== "HEIC") throw new Error("画像を読み込めませんでした。ファイルを確認してください。");
      try {
        decoder ??= import("./vendor/heic-to.js").catch(error => {
          decoder = null;
          throw error;
        });
        const { heicTo } = await decoder;
        const bitmap = await heicTo({ blob: file, type: "bitmap" });
        try {
          metadata = await inspect(bitmap, bitmap.width, bitmap.height, true);
        } finally {
          bitmap.close();
        }
      } catch {
        throw new Error("この端末でHEICを読み込めませんでした。端末の写真アプリなどでJPEGまたはPNGに書き出してから追加してください。");
      }
    }
    const { thumb, decoded, ...properties } = metadata;
    return {
      ...properties,
      id: String(nextId++),
      name: file.name || "撮影した画像",
      source: decoded || file,
      size: file.size,
      rotation: 0,
      preview: URL.createObjectURL(thumb)
    };
  }

  function setBusy(kind) {
    busy = kind;
    $("pick-button").disabled = Boolean(kind);
    $("camera-button").disabled = Boolean(kind);
    $("clear-button").disabled = Boolean(kind);
    settingsField.disabled = Boolean(kind);
    convertButton.disabled = Boolean(kind) || !images.length;
    for (const button of list.querySelectorAll("button")) button.disabled = Boolean(kind);
    list.setAttribute("aria-busy", String(Boolean(kind)));
  }

  function clearResult() {
    if (result) URL.revokeObjectURL(result.url);
    result = null;
    $("result").hidden = true;
    $("save-button").removeAttribute("href");
    $("share-message").hidden = true;
    $("conversion-error").hidden = true;
  }

  function updateResultName() {
    if (!result) return;
    const filename = fileName();
    $("save-button").download = filename;
    $("result-details").textContent = filename + " · " + images.length + "ページ · " + sizeText(result.blob.size);
  }

  function rowButton(name, title, classes = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button icon-button row-button " + classes;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.innerHTML = iconMarkup(name);
    return button;
  }

  function updateRow(row, image, index) {
    const swapped = image.rotation % 180 !== 0;
    row.querySelector(".row-meta").textContent =
      (index + 1) + " ページ目 · " + (swapped ? image.height : image.width) +
      " × " + (swapped ? image.width : image.height);
    row.querySelector("img").style.transform = "rotate(" + image.rotation + "deg)";
  }

  function openPreview(image) {
    if (busy) return;
    $("preview-title").textContent = image.name;
    const preview = $("preview-image");
    preview.src = image.preview;
    preview.alt = image.name;
    preview.style.transform = "rotate(" + image.rotation + "deg)";
    preview.classList.toggle("rotated", image.rotation % 180 !== 0);
    previewDialog.showModal();
  }

  function makeRow(image, index) {
    const row = document.createElement("li");
    row.className = "image-row";
    row.dataset.id = image.id;

    const handle = rowButton("grip", "ドラッグで移動。キーボードでは上下キーで移動", "row-handle");
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "row-thumb";
    thumb.setAttribute("aria-label", image.name + " をプレビュー");
    const preview = new Image();
    preview.src = image.preview;
    preview.alt = "";
    preview.draggable = false;
    thumb.append(preview);
    thumb.addEventListener("click", () => openPreview(image));

    const detail = document.createElement("div");
    const name = document.createElement("p");
    name.className = "row-name";
    name.textContent = image.name;
    name.title = image.name;
    const meta = document.createElement("p");
    meta.className = "row-meta";
    detail.append(name, meta);

    const actions = document.createElement("div");
    actions.className = "row-buttons";
    const rotate = rowButton("rotate", image.name + " を右に90度回転");
    const remove = rowButton("trash", image.name + " を削除", "delete");
    rotate.addEventListener("click", () => {
      if (busy) return;
      image.rotation = (image.rotation + 90) % 360;
      updateRow(row, image, images.indexOf(image));
      clearResult();
      refreshEstimate();
    });
    remove.addEventListener("click", () => {
      if (busy) return;
      const previousIndex = images.indexOf(image);
      images.splice(previousIndex, 1);
      URL.revokeObjectURL(image.preview);
      clearResult();
      renderImages();
      const nextRow = list.children[Math.min(previousIndex, images.length - 1)];
      (nextRow?.querySelector(".delete") ?? $("pick-button")).focus();
    });
    actions.append(rotate, remove);
    row.append(handle, thumb, detail, actions);
    updateRow(row, image, index);

    handle.addEventListener("pointerdown", event => startDrag(event, handle, row));
    handle.addEventListener("pointermove", moveDrag);
    handle.addEventListener("pointerup", event => endDrag(event, true));
    handle.addEventListener("pointercancel", event => endDrag(event, false));
    handle.addEventListener("lostpointercapture", event => endDrag(event, false));
    handle.addEventListener("keydown", event => {
      if (busy || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const index = images.indexOf(image);
      const below = event.key === "ArrowDown";
      const target = images[index + (below ? 1 : -1)];
      if (target) reorder(image.id, target.id, below, true);
    });
    return row;
  }

  function renderImages() {
    const scrollTop = list.scrollTop;
    list.replaceChildren(...images.map(makeRow));
    list.scrollTop = scrollTop;
    const populated = images.length > 0;
    $("page-section").hidden = !populated;
    $("image-count").textContent = images.length + " 枚";
    dropZone.closest(".images-card").classList.toggle("has-images", populated);
    $("reorder-tip").lastChild.textContent = populated
      ? "つまみをドラッグするか、上下キーでページ順を変更できます。"
      : "画像の追加後は、ドラッグしてページ順を変更できます。";
    setBusy(busy);
    refreshEstimate();
  }

  function showImportMessage(message, error = false) {
    importMessage.textContent = message;
    importMessage.hidden = !message;
    importMessage.classList.toggle("has-error", error);
  }

  async function add(files) {
    if (!files.length || busy) return;
    setBusy("import");
    const errors = [];
    let added = 0;
    for (const file of files) {
      showImportMessage("画像を読み込み中… " + (added + errors.length + 1) + " / " + files.length);
      await frame();
      try {
        images.push(await loadFile(file));
        added++;
      } catch (error) {
        errors.push((file.name || "画像") + "　" + error.message);
      }
    }
    if (added) clearResult();
    setBusy(null);
    renderImages();
    const summary = errors.length > 3 ? "\nほか " + (errors.length - 3) + " 件の画像を追加できませんでした。" : "";
    showImportMessage(errors.slice(0, 3).join("\n") + summary, errors.length > 0);
  }

  function reorder(id, targetId, after, focus = false) {
    const index = images.findIndex(image => image.id === id);
    const target = images.findIndex(image => image.id === targetId);
    if (index < 0 || target < 0 || index === target) return;
    const destination = target + Number(after) - Number(index < target);
    if (destination === index) return;
    images.splice(destination, 0, images.splice(index, 1)[0]);
    clearResult();
    renderImages();
    if (focus) list.children[destination].querySelector(".row-handle").focus();
    showImportMessage((destination + 1) + " ページ目に移動しました。");
  }

  function startDrag(event, handle, row) {
    if (busy || drag || images.length < 2 || event.button !== 0) return;
    drag = {
      pointerId: event.pointerId, handle, row, x: event.clientX, y: event.clientY,
      firstY: event.clientY, running: false, target: null, after: false, tick: 0
    };
    handle.setPointerCapture(event.pointerId);
  }

  function moveDrag(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.running && Math.abs(drag.y - drag.firstY) > 5) {
      drag.running = true;
      drag.row.classList.add("is-moving");
      drag.tick = requestAnimationFrame(trackDrag);
    }
  }

  function trackDrag() {
    if (!drag?.running) return;
    const box = list.getBoundingClientRect();
    const edge = 36;
    const top = Math.max(box.top, 0);
    const bottom = Math.min(box.bottom, window.innerHeight);
    if (drag.y < top + edge && drag.y >= top - 50) list.scrollTop -= Math.min(18, (top + edge - drag.y) / 3);
    if (drag.y > bottom - edge && drag.y <= bottom + 50) list.scrollTop += Math.min(18, (drag.y - bottom + edge) / 3);
    if (drag.y < edge) window.scrollBy(0, -10);
    if (drag.y > window.innerHeight - edge) window.scrollBy(0, 10);

    const target = document.elementFromPoint(drag.x, drag.y)?.closest(".image-row");
    const newTarget = target && target !== drag.row ? target : null;
    if (drag.target && drag.target !== newTarget) drag.target.classList.remove("insert-before", "insert-after");
    drag.target = newTarget;
    if (newTarget) {
      const position = newTarget.getBoundingClientRect();
      drag.after = drag.y >= (position.top + position.bottom) / 2;
      newTarget.classList.toggle("insert-before", !drag.after);
      newTarget.classList.toggle("insert-after", drag.after);
    }
    drag.tick = requestAnimationFrame(trackDrag);
  }

  function endDrag(event, commit) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { row, target, after, tick, handle, pointerId } = drag;
    drag = null;
    cancelAnimationFrame(tick);
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    row.classList.remove("is-moving");
    target?.classList.remove("insert-before", "insert-after");
    if (commit && target) reorder(row.dataset.id, target.dataset.id, after);
  }

  async function encodePage(item, layout, quality) {
    return withImage(item.source, async image => {
      const { pixelWidth, pixelHeight, rotated } = layout;
      const { canvas, context } = canvasFor(pixelWidth, pixelHeight);
      try {
        context.translate(pixelWidth / 2, pixelHeight / 2);
        context.rotate(item.rotation * Math.PI / 180);
        const width = rotated ? pixelHeight : pixelWidth;
        const height = rotated ? pixelWidth : pixelHeight;
        context.drawImage(image, -width / 2, -height / 2, width, height);
        return await jpeg(canvas, quality / 100);
      } finally {
        releaseCanvas(canvas);
      }
    });
  }

  async function convert() {
    if (!images.length || busy) return;
    clearResult();
    setBusy("convert");
    const progress = $("conversion-progress");
    const text = $("progress-text");
    const config = settings();
    const document = pdf.writer();
    const total = images.length;
    const progressArea = $("progress-area");
    progressArea.hidden = false;
    progress.max = total;
    progress.value = 0;
    convertButton.lastElementChild.textContent = "変換中…";
    let page = 0;
    try {
      for (const item of images) {
        text.textContent = (page + 1) + " / " + total + " ページを処理中";
        await frame();
        const layout = pdf.pageLayout(item, config);
        document.addPage(await encodePage(item, layout, config.quality), layout);
        progress.value = ++page;
      }
      text.textContent = "PDFをまとめています…";
      await frame();
      const blob = document.finish();
      result = { blob, url: URL.createObjectURL(blob) };
      $("save-button").href = result.url;
      updateResultName();
      $("result").hidden = false;
      $("result").scrollIntoView({ block: "nearest" });
    } catch {
      const error = $("conversion-error");
      const reason = page < total ? (page + 1) + " ページ目の処理" : "PDFの生成";
      error.textContent = reason + "に失敗しました。画像を確認し、画質を下げるか、少ない枚数でお試しください。";
      error.hidden = false;
    } finally {
      progressArea.hidden = true;
      convertButton.lastElementChild.textContent = "PDFに変換";
      setBusy(null);
    }
  }

  async function share() {
    if (!result) return;
    const message = $("share-message");
    message.hidden = true;
    const file = new File([result.blob], fileName(), { type: "application/pdf" });
    const data = { files: [file] };
    try {
      if (!navigator.share || !navigator.canShare?.(data)) {
        message.textContent = "このブラウザーではPDFの直接共有を利用できません。「保存」してから、お使いのアプリで共有できます。";
        message.hidden = false;
        return;
      }
      await navigator.share(data);
    } catch (error) {
      if (error.name === "AbortError") return;
      message.textContent = "共有を開始できませんでした。「保存」してから共有してください。";
      message.hidden = false;
    }
  }

  $("pick-button").addEventListener("click", () => picker.click());
  $("camera-button").addEventListener("click", () => camera.click());
  for (const input of [picker, camera]) {
    input.addEventListener("change", () => {
      const files = Array.from(input.files);
      input.value = "";
      void add(files);
    });
  }

  const isFileDrag = event => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  window.addEventListener("dragover", event => {
    if (isFileDrag(event)) event.preventDefault();
  });
  window.addEventListener("drop", event => {
    if (isFileDrag(event)) event.preventDefault();
  });
  dropZone.addEventListener("dragover", event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy ? "none" : "copy";
    if (!busy) dropZone.classList.add("is-over");
  });
  dropZone.addEventListener("dragleave", event => {
    if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove("is-over");
  });
  dropZone.addEventListener("drop", event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dropZone.classList.remove("is-over");
    void add(Array.from(event.dataTransfer.files));
  });

  $("clear-button").addEventListener("click", () => {
    if (busy) return;
    for (const image of images) URL.revokeObjectURL(image.preview);
    images.length = 0;
    clearResult();
    showImportMessage("");
    renderImages();
    $("pick-button").focus();
  });
  settingsField.addEventListener("input", event => {
    if (event.target === $("filename")) {
      updateResultName();
    } else {
      clearResult();
      updateSettingDisplays();
    }
  });
  convertButton.addEventListener("click", convert);
  $("share-button").addEventListener("click", share);
  previewDialog.addEventListener("close", () => $("preview-image").removeAttribute("src"));

  const themeButton = $("theme-button");
  const darkPreference = matchMedia("(prefers-color-scheme: dark)");
  const standalone = matchMedia("(display-mode: standalone)");
  let themeOverride;
  try { themeOverride = localStorage.getItem("paperstack-theme"); } catch { /* Private storage is optional. */ }

  function syncTheme() {
    const dark = themeOverride ? themeOverride === "dark" : darkPreference.matches;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    themeButton.innerHTML = iconMarkup(dark ? "sun" : "moon");
    themeButton.setAttribute("aria-label", dark ? "ライトモードに切り替え" : "ダークモードに切り替え");
    document.querySelector('meta[name="theme-color"]').content = dark ? "#141522" : "#f7f8fc";
  }
  themeButton.addEventListener("click", () => {
    themeOverride = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem("paperstack-theme", themeOverride); } catch { /* The in-session setting still works. */ }
    syncTheme();
  });
  darkPreference.addEventListener?.("change", syncTheme);
  syncTheme();

  let installPrompt;
  const installButton = $("install-button");
  const installDialog = $("install-dialog");
  function isInstalled() {
    return standalone.matches || navigator.standalone === true;
  }
  function updateInstall() {
    installButton.hidden = isInstalled();
  }

  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    installPrompt = event;
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    installButton.hidden = true;
  });
  standalone.addEventListener?.("change", updateInstall);
  updateInstall();

  installButton.addEventListener("click", async () => {
    if (installPrompt) {
      const prompt = installPrompt;
      installPrompt = null;
      try {
        await prompt.prompt();
        const { outcome } = await prompt.userChoice;
        if (outcome === "accepted") return;
      } catch { /* Fall back to the browser-specific steps. */ }
    }
    $("install-note").textContent = window.isSecureContext && location.protocol !== "file:"
      ? "ブラウザーのメニューからホーム画面に追加できます。"
      : "HTTPSで公開したURLをブラウザーで開くと、ホーム画面に追加できます。";
    installDialog.showModal();
  });

  let offlineReady = false;
  function updateOffline() {
    if (offlineReady) {
      $("offline-status").textContent = navigator.onLine ? "オフライン利用に対応" : "オフラインで利用中";
    }
  }
  window.addEventListener("online", updateOffline);
  window.addEventListener("offline", updateOffline);
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("./sw.js")
      .then(() => navigator.serviceWorker.ready)
      .then(() => { offlineReady = true; updateOffline(); })
      .catch(() => { $("offline-status").textContent = "オフライン利用を準備できませんでした"; });
  } else {
    $("offline-status").textContent = "オフライン利用にはHTTPSが必要です";
  }
  updateSettingDisplays();
})();
