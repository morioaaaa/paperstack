"use strict";

globalThis.PaperStackPDF = (() => {
  const POINTS_PER_MM = 72 / 25.4;
  const PAPER_MM = { a4: [210, 297], a3: [297, 420], b5: [182, 257] };

  function rasterSize(width, height, maxPixels, maxEdge = 8192) {
    const scale = Math.min(1, maxEdge / Math.max(width, height), Math.sqrt(maxPixels / (width * height)));
    return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
  }

  function pageLayout(image, settings) {
    const rotated = image.rotation % 180 !== 0;
    const width = rotated ? image.height : image.width;
    const height = rotated ? image.width : image.height;
    const margin = settings.margin * POINTS_PER_MM;
    const original = settings.paper === "original";
    let pageWidth;
    let pageHeight;

    if (original) {
      const pointsPerPixel = Math.min(72 / 96, (14400 - 2 * margin) / Math.max(width, height));
      pageWidth = width * pointsPerPixel + 2 * margin;
      pageHeight = height * pointsPerPixel + 2 * margin;
    } else {
      [pageWidth, pageHeight] = PAPER_MM[settings.paper].map(mm => mm * POINTS_PER_MM);
      const landscape = settings.orientation === "landscape" ||
        (settings.orientation === "auto" && width > height);
      if (landscape) [pageWidth, pageHeight] = [pageHeight, pageWidth];
    }

    const scale = Math.min((pageWidth - 2 * margin) / width, (pageHeight - 2 * margin) / height);
    const drawWidth = width * scale;
    const drawHeight = height * scale;
    const dpi = 135 + settings.quality * 1.05;
    const pixelScale = original ? 1 : Math.min(1, drawWidth * dpi / (72 * width));
    const [pixelWidth, pixelHeight] = rasterSize(width * pixelScale, height * pixelScale, 12000000);

    return {
      pageWidth, pageHeight, drawWidth, drawHeight, pixelWidth, pixelHeight, rotated,
      x: (pageWidth - drawWidth) / 2,
      y: (pageHeight - drawHeight) / 2
    };
  }

  function writer() {
    // Keep JPEG blobs as separate parts so the entire PDF never has to be
    // assembled into a second large ArrayBuffer.
    const parts = [];
    const offsets = [0, 0, 0];
    const pageIds = [];
    let size = 0;

    function append(part) {
      parts.push(part);
      size += typeof part === "string" ? part.length : (part.size ?? part.byteLength);
    }
    function object(id, ...body) {
      offsets[id] = size;
      append(id + " 0 obj\n");
      for (const part of body) append(part);
      append("\nendobj\n");
    }
    const fixed = number => number.toFixed(4);

    append("%PDF-1.4\n%");
    append(Uint8Array.of(226, 227, 207, 211, 10));

    return {
      addPage(jpeg, layout) {
        const page = 3 + pageIds.length * 3;
        const image = page + 1;
        const contents = page + 2;
        pageIds.push(page);
        object(image, "<< /Type /XObject /Subtype /Image /Width " + layout.pixelWidth +
          " /Height " + layout.pixelHeight + " /ColorSpace /DeviceRGB /BitsPerComponent 8" +
          " /Filter /DCTDecode /Length " + jpeg.size + " >>\nstream\n", jpeg, "\nendstream");
        const drawing = "q\n" + [layout.drawWidth, 0, 0, layout.drawHeight, layout.x, layout.y].map(fixed).join(" ") +
          " cm\n/I Do\nQ\n";
        object(contents, "<< /Length " + drawing.length + " >>\nstream\n" + drawing + "endstream");
        object(page, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + fixed(layout.pageWidth) +
          " " + fixed(layout.pageHeight) + "] /Resources << /XObject << /I " + image +
          " 0 R >> >> /Contents " + contents + " 0 R >>");
      },
      finish() {
        object(1, "<< /Type /Catalog /Pages 2 0 R >>");
        object(2, "<< /Type /Pages /Count " + pageIds.length + " /Kids [" +
          pageIds.map(id => id + " 0 R").join(" ") + "] >>");
        const tableStart = size;
        append("xref\n0 " + offsets.length + "\n0000000000 65535 f \n");
        append(offsets.slice(1).map(offset => String(offset).padStart(10, "0") + " 00000 n \n").join(""));
        append("trailer\n<< /Size " + offsets.length + " /Root 1 0 R >>\nstartxref\n" + tableStart + "\n%%EOF\n");
        return new Blob(parts, { type: "application/pdf" });
      }
    };
  }

  return { rasterSize, pageLayout, writer };
})();
